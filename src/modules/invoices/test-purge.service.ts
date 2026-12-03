import { z } from "zod";
import type { Db } from "../../infrastructure/database/prisma";
import { pgErrorCode, withTransaction, type Tx } from "../../infrastructure/database/transaction";
import { AppError } from "../../shared/errors/app.error";
import { adminAudit, type AdminActor } from "../audit/audit.service";
import { objectKey } from "../pdf/pdf.service";
import { StorageDeleteError, type DocumentStorage } from "../storage/storage.types";

/**
 * Test-invoice purge (docs/architecture/TEST_INVOICE_PURGE.md). Development and staging only.
 *
 * 1. prepare (one transaction): eligibility under the invoice row lock, then a PENDING
 *    test_invoice_purge row with the frozen document numbers and storage keys. The database
 *    refuses that row outside development/staging or for a non-test invoice, and from then on
 *    freezes the invoice's documents (no new credit notes, no PDF state changes).
 * 2. storage: every key is deleted (all versions); only when all succeed is
 *    storage_confirmed_at set. A failure leaves every database row in place and is recorded.
 * 3. finalize (one transaction): the narrowed no-delete triggers allow the four deletes only for
 *    this invoice, only after storage confirmation; the purge row becomes COMPLETED.
 * Repeating the request resumes a PENDING purge or reports ALREADY_PURGED.
 */
export const TEST_PURGE_ENVIRONMENTS: ReadonlySet<string> = new Set(["development", "staging"]);
export const isTestPurgeEnvironment = (appEnv: string) => TEST_PURGE_ENVIRONMENTS.has(appEnv);

export interface TestPurgeDeps {
  db: Db;
  storage: DocumentStorage;
  appEnv: string;
}

export type TestPurgeResult =
  | { status: "PURGED"; invoiceNumber: string; creditNotes: number; objectsDeleted: number; objectsAlreadyAbsent: number }
  | { status: "ALREADY_PURGED"; invoiceNumber: string };

export type TestPurgeAvailability = { available: true; pending: boolean } | { available: false; reason: string };

const notAvailable = () => new AppError("FORBIDDEN", "Test-invoice purge is not available in this environment");

/** API boundary: APP_ENV must allow it AND the database's own deployment record must agree. */
async function assertTestDeployment(deps: TestPurgeDeps): Promise<void> {
  if (!isTestPurgeEnvironment(deps.appEnv)) throw notAvailable();
  const rows = await deps.db.$queryRaw<{ kind: string | null }[]>`SELECT sb_test_deployment() AS kind`;
  if (rows[0]?.kind !== deps.appEnv) throw notAvailable();
}

interface DocumentRef {
  id: string;
  number: string;
  isTest: boolean;
  documentStatus: string;
  pdfS3Key: string | null;
  series: { fyCode: string };
}

const DOC_SELECT = { id: true, number: true, isTest: true, documentStatus: true, pdfS3Key: true, series: { select: { fyCode: true } } } as const;

async function loadForPurge(tx: Tx, invoiceId: string) {
  await tx.$queryRaw`SELECT "id" FROM "invoice" WHERE "id" = ${invoiceId}::uuid FOR UPDATE`;
  return tx.invoice.findUnique({ where: { id: invoiceId }, select: { ...DOC_SELECT, creditNotes: { select: DOC_SELECT, orderBy: { seq: "asc" } } } });
}

/** Eligibility, deny-by-default. Returns a reason code, or null when the invoice may be purged. */
async function ineligibility(tx: Tx, inv: DocumentRef & { creditNotes: DocumentRef[] }): Promise<string | null> {
  const docs = [inv, ...inv.creditNotes];
  if (!inv.isTest) return "NOT_TEST_DATA";
  if (inv.creditNotes.some((c) => !c.isTest)) return "NOT_TEST_DATA";
  if (await tx.reservedNumber.findUnique({ where: { invoiceId: inv.id }, select: { id: true } })) return "RESERVED_NUMBER";
  if (docs.some((d) => d.documentStatus === "PENDING")) return "DOCUMENT_PENDING";
  const renders = await tx.outbox.count({ where: { kind: "RENDER_PDF", status: "PENDING", aggregateId: { in: docs.map((d) => d.id) } } });
  if (renders > 0) return "DOCUMENT_PENDING";
  return null;
}

const REASON_MESSAGES: Record<string, string> = {
  NOT_TEST_DATA: "Only invoices the database marked as test data can be purged",
  RESERVED_NUMBER: "Invoices issued from a reserved number cannot be purged",
  DOCUMENT_PENDING: "A PDF is still being generated for this invoice; try again shortly",
  UNEXPECTED_STORAGE_KEY: "A stored PDF key does not match the document key rules; purge refused",
};

/** Keys derived from the documents with the PDF key rule; any recorded key must equal it. */
function storageKeys(appEnv: string, inv: DocumentRef & { creditNotes: DocumentRef[] }): string[] | null {
  const keys: string[] = [];
  for (const [doc, folder] of [[inv, "invoices"] as const, ...inv.creditNotes.map((c) => [c, "credit-notes"] as const)]) {
    const expected = objectKey(appEnv, folder, doc.series.fyCode, doc.number);
    if (doc.pdfS3Key !== null && doc.pdfS3Key !== expected) return null;
    keys.push(expected);
  }
  return keys;
}

/** Defence in depth before any storage call: the key must belong to this environment's document folders. */
function assertPurgeKey(appEnv: string, key: string) {
  const ok = isTestPurgeEnvironment(appEnv) && /^[a-z]+\/(invoices|credit-notes)\/\d{4}\/[A-Za-z0-9-]+\.pdf$/.test(key) && key.startsWith(`${appEnv}/`);
  if (!ok) throw new AppError("CONFLICT", REASON_MESSAGES["UNEXPECTED_STORAGE_KEY"]!);
}

const refusedByDatabase = (e: unknown) => (pgErrorCode(e) === "23514" ? new AppError("CONFLICT", "The database refused the test-invoice purge") : e);

/** For the admin UI: whether the purge action applies to this invoice. Never throws for ineligibility. */
export async function testPurgeAvailability(deps: TestPurgeDeps, invoiceId: string): Promise<TestPurgeAvailability> {
  await assertTestDeployment(deps);
  return withTransaction(deps.db, async (tx) => {
    const purge = await tx.testInvoicePurge.findUnique({ where: { invoiceId }, select: { status: true } });
    const inv = await tx.invoice.findUnique({ where: { id: invoiceId }, select: { ...DOC_SELECT, creditNotes: { select: DOC_SELECT } } });
    if (!inv) throw new AppError("NOT_FOUND", "Invoice not found");
    if (purge?.status === "PENDING") return { available: true, pending: true };
    const reason = (await ineligibility(tx, inv)) ?? (storageKeys(deps.appEnv, inv) ? null : "UNEXPECTED_STORAGE_KEY");
    return reason ? { available: false, reason } : { available: true, pending: false };
  });
}

export async function purgeTestInvoice(deps: TestPurgeDeps, actor: AdminActor, invoiceId: string): Promise<TestPurgeResult> {
  await assertTestDeployment(deps);

  // 1. prepare
  const prepared = await withTransaction(
    deps.db,
    async (tx) => {
      const existing = await tx.testInvoicePurge.findUnique({ where: { invoiceId } });
      if (existing?.status === "COMPLETED") return { done: true as const, purge: existing };
      const inv = await loadForPurge(tx, invoiceId);
      if (!inv) throw new AppError("NOT_FOUND", "Invoice not found");
      if (existing) return { done: false as const, purge: existing };
      const reason = await ineligibility(tx, inv);
      if (reason) throw new AppError("CONFLICT", REASON_MESSAGES[reason]!);
      const keys = storageKeys(deps.appEnv, inv);
      if (!keys) throw new AppError("CONFLICT", REASON_MESSAGES["UNEXPECTED_STORAGE_KEY"]!);
      const purge = await tx.testInvoicePurge.create({
        data: {
          invoiceId,
          invoiceNumber: inv.number,
          documentNumbers: [inv.number, ...inv.creditNotes.map((c) => c.number)],
          objectKeys: keys,
          requestedById: actor.adminId,
        },
      });
      await adminAudit(tx, actor, "TEST_INVOICE_PURGE_REQUESTED", "invoice", invoiceId, {
        number: inv.number,
        creditNotes: inv.creditNotes.map((c) => c.number),
        objectKeys: keys.length,
      });
      return { done: false as const, purge };
    },
    { name: "test_purge_prepare" },
  ).catch((e: unknown) => {
    throw refusedByDatabase(e);
  });
  if (prepared.done) return { status: "ALREADY_PURGED", invoiceNumber: prepared.purge.invoiceNumber };
  const purge = prepared.purge;

  // 2. storage first; the database keeps every row until this has fully succeeded
  let objectsDeleted = 0;
  let objectsAlreadyAbsent = 0;
  if (!purge.storageConfirmedAt) {
    try {
      if (!deps.storage.deleteTestObject) throw new Error("The configured document storage cannot delete objects");
      for (const key of purge.objectKeys) {
        assertPurgeKey(deps.appEnv, key);
        if ((await deps.storage.deleteTestObject(key)) === "DELETED") objectsDeleted++;
        else objectsAlreadyAbsent++;
      }
    } catch (e) {
      // Keep the storage provider's own error (code, HTTP status, request id, operation, key) so the
      // failing permission or protection can be identified; keys are server-derived, never from the request.
      const s3 = e instanceof StorageDeleteError ? e : null;
      const code = e instanceof AppError ? e.code : s3 ? s3.code : ((e as Error)?.name ?? "Error");
      const lastError = (s3 ? s3.summary() : e instanceof AppError ? e.code : `${code}: ${(e as Error)?.message ?? String(e)}`).slice(0, 1000);
      const diag = s3
        ? {
            operation: s3.operation,
            code: s3.code,
            httpStatus: s3.httpStatus,
            requestId: s3.requestId,
            key: s3.key,
            ...(s3.versionId && { versionId: s3.versionId }),
          }
        : undefined;
      await deps.db.testInvoicePurge.update({ where: { id: purge.id }, data: { attempts: { increment: 1 }, lastError, updatedAt: new Date() } });
      await adminAudit(deps.db, actor, "TEST_INVOICE_PURGE_STORAGE_FAILED", "invoice", invoiceId, {
        number: purge.invoiceNumber,
        error: code,
        ...(diag && { operation: diag.operation, httpStatus: diag.httpStatus, requestId: diag.requestId, key: diag.key }),
      }).catch(() => undefined);
      if (e instanceof AppError) throw e;
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        `Deleting the stored PDFs failed${s3 ? ` (S3 ${s3.code} on ${s3.operation})` : ""}. Nothing was removed from the database; retry the purge.`,
        diag,
      );
    }
    await deps.db.testInvoicePurge.updateMany({
      where: { id: purge.id, storageConfirmedAt: null },
      data: { storageConfirmedAt: new Date(), attempts: { increment: 1 }, lastError: null, updatedAt: new Date() },
    });
  }

  // 3. finalize
  const outcome = await withTransaction(
    deps.db,
    async (tx) => {
      const inv = await loadForPurge(tx, invoiceId);
      if (!inv) return "ALREADY_PURGED" as const; // a concurrent request finished it
      const numbers = [inv.number, ...inv.creditNotes.map((c) => c.number)];
      if (numbers.length !== purge.documentNumbers.length || numbers.some((n) => !purge.documentNumbers.includes(n))) {
        throw new AppError("INTERNAL", "Purge scope changed unexpectedly; nothing was deleted");
      }
      const creditNoteIds = inv.creditNotes.map((c) => c.id);
      await tx.$queryRaw`SELECT set_config('sb.test_purge_invoice', ${invoiceId}, true)`;
      await tx.creditNoteLine.deleteMany({ where: { creditNoteId: { in: creditNoteIds } } });
      await tx.creditNote.deleteMany({ where: { invoiceId } });
      await tx.invoiceLine.deleteMany({ where: { invoiceId } });
      await tx.invoice.delete({ where: { id: invoiceId } });
      await tx.testInvoicePurge.update({ where: { id: purge.id }, data: { status: "COMPLETED", completedAt: new Date(), updatedAt: new Date() } });
      await adminAudit(tx, actor, "TEST_INVOICE_PURGED", "invoice", invoiceId, {
        number: purge.invoiceNumber,
        documentNumbers: purge.documentNumbers,
        objectKeys: purge.objectKeys.length,
      });
      return { creditNotes: creditNoteIds.length };
    },
    { name: "test_purge_finalize" },
  ).catch((e: unknown) => {
    throw refusedByDatabase(e);
  });
  if (outcome === "ALREADY_PURGED") return { status: "ALREADY_PURGED", invoiceNumber: purge.invoiceNumber };
  return { status: "PURGED", invoiceNumber: purge.invoiceNumber, creditNotes: outcome.creditNotes, objectsDeleted, objectsAlreadyAbsent };
}

export const bulkPurgeSchema = z.strictObject({
  ids: z.array(z.string().uuid()).min(1).max(100),
});

export interface BulkPurgeFailure {
  id: string;
  reason: string;
}

export interface BulkPurgeResult {
  purged: number;
  alreadyPurged: number;
  objectsDeleted: number;
  failed: BulkPurgeFailure[];
}

/** Whether test-invoice purge is active in both the app environment and the database deployment row. */
export async function isTestPurgeActive(deps: { db: Db; appEnv: string }): Promise<{ enabled: boolean }> {
  if (!isTestPurgeEnvironment(deps.appEnv)) return { enabled: false };
  const rows = await deps.db.$queryRaw<{ kind: string | null }[]>`SELECT sb_test_deployment() AS kind`;
  return { enabled: rows[0]?.kind === deps.appEnv };
}

/**
 * Deletes multiple eligible test invoices sequentially through purgeTestInvoice so each item keeps
 * full storage-first transactional guarantees and per-item audit entries.
 */
export async function purgeTestInvoicesBulk(deps: TestPurgeDeps, actor: AdminActor, ids: string[]): Promise<BulkPurgeResult> {
  await assertTestDeployment(deps);
  const uniqueIds = [...new Set(ids)];
  let purged = 0;
  let alreadyPurged = 0;
  let objectsDeleted = 0;
  const failed: BulkPurgeFailure[] = [];

  for (const id of uniqueIds) {
    try {
      const r = await purgeTestInvoice(deps, actor, id);
      if (r.status === "PURGED") {
        purged++;
        objectsDeleted += r.objectsDeleted;
      } else {
        alreadyPurged++;
      }
    } catch (e) {
      failed.push({ id, reason: e instanceof AppError ? e.message : "Failed to delete invoice" });
    }
  }
  return { purged, alreadyPurged, objectsDeleted, failed };
}
