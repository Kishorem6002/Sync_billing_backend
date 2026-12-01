import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnrecoverableError, type Job } from "bullmq";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptEvent } from "../../src/modules/events/event.service";
import { issueInvoiceForEvent } from "../../src/modules/invoices/invoice.service";
import { pdfDate } from "../../src/modules/pdf/pdf-normalize";
import type { PdfRenderer } from "../../src/modules/pdf/pdf-renderer.service";
import { generateDocument } from "../../src/modules/pdf/pdf.service";
import { FilesystemDocumentStorage } from "../../src/modules/storage/filesystem-storage.service";
import { DocumentConsistencyError, type DocumentStorage } from "../../src/modules/storage/storage.types";
import { pdfProcessor } from "../../src/worker/processors/pdf.processor";
import { regenerateDocument } from "../../src/modules/admin/admin.service";
import { hasDb, invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier, systemActor, testDb } from "../helpers/db";

const logger = pino({ level: "silent" });

/**
 * Mimics Chrome's real behaviour: output is a function of the HTML plus a wall-clock
 * /CreationDate and /ModDate (verified against real Chrome in pdf-renderer.chrome.test.ts).
 */
class ClockStampedRenderer implements PdfRenderer {
  calls = 0;
  constructor(private readonly variant = "") {}
  async render(html: string): Promise<Buffer> {
    this.calls++;
    const t = pdfDate(new Date(Date.now() + this.calls * 1000)); // a different second every call
    return Buffer.from(`%PDF-1.4\n5 0 obj\n<</Producer (Skia/PDF m158)\n/CreationDate (${t})\n/ModDate (${t})>>\nendobj\n% ${html.length}${this.variant}\n%%EOF\n`, "latin1");
  }
  async close() {}
}

const fakeJob = (documentId: string, attemptsMade = 0, attempts = 6) => ({ data: { documentId }, attemptsMade, opts: { attempts } }) as unknown as Job<{ documentId: string }>;

/**
 * REAL PostgreSQL + REAL write-once storage (filesystem driver, same contract as S3: create-only,
 * existing object verified by content hash). S3 itself is not exercised here (no AWS credentials;
 * the S3 adapter's 412 logic is covered with a mocked client in tests/unit/s3-storage.test.ts).
 */
describe.skipIf(!hasDb)("PDF + storage failure recovery (PostgreSQL, write-once storage)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  let dir: string;
  let invoiceId: string;

  beforeAll(async () => {
    // Fault injection inside PostgreSQL: while a flag row exists, marking an invoice document
    // GENERATED fails exactly as a lost connection / failed commit would.
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "sb_test_fault" ("name" text PRIMARY KEY)`);
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION sb_test_fault_fn() RETURNS trigger AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM "sb_test_fault" WHERE "name" = 'invoice_document') THEN
          RAISE EXCEPTION 'injected fault: document status update failed';
        END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS sb_test_fault_trg ON "invoice"`);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER sb_test_fault_trg BEFORE UPDATE ON "invoice" FOR EACH ROW WHEN (NEW."document_status" = 'GENERATED') EXECUTE FUNCTION sb_test_fault_fn()`,
    );
  });
  afterAll(async () => {
    if (!hasDb) return;
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS sb_test_fault_trg ON "invoice"`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS sb_test_fault_fn()`);
    await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "sb_test_fault"`);
    await db.$disconnect();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const fault = {
    on: () => db.$executeRawUnsafe(`INSERT INTO "sb_test_fault" VALUES ('invoice_document') ON CONFLICT DO NOTHING`),
    off: () => db.$executeRawUnsafe(`DELETE FROM "sb_test_fault"`),
  };

  beforeEach(async () => {
    await fault.off();
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    const integration = await seedIntegration(db);
    const p = invoiceRequest();
    const { eventId } = await acceptEvent(db, {
      integrationId: integration.id,
      type: "INVOICE_REQUEST",
      idempotencyKey: `K-${p.source_transaction_id}`,
      sourceTransactionId: p.source_transaction_id,
      payload: p,
    });
    invoiceId = ((await issueInvoiceForEvent({ db, invoicePrefix: "TEST", creditNotePrefix: "TCN" }, eventId)) as { documentId: string }).documentId;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = await mkdtemp(join(tmpdir(), "sb-pdf-"));
  });

  const docCallbacks = () => db.callback.count({ where: { eventName: "invoice.document.generated" } });

  it("S3 upload succeeds, DB update fails, retry finds the object, verifies the hash and reconciles once", async () => {
    const storage = new FilesystemDocumentStorage(dir);
    const put = vi.spyOn(storage, "putPdfOnce");
    const renderer = new ClockStampedRenderer();
    const deps = { db, renderer, storage, appEnv: "test" };

    await fault.on();
    await expect(generateDocument(deps, invoiceId)).rejects.toThrow("injected fault");
    let inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect([inv.documentStatus, inv.pdfSha256]).toEqual(["PENDING", null]);
    expect(await docCallbacks()).toBe(0);
    const firstStored = await put.mock.results[0]!.value;
    expect(firstStored.created).toBe(true);

    // Reconciliation itself fails once more (PostgreSQL still unavailable): nothing changes.
    await expect(generateDocument(deps, invoiceId)).rejects.toThrow("injected fault");
    expect((await put.mock.results[1]!.value).verification).toBe("EXISTING_HASH_MATCH");

    await fault.off();
    expect(await generateDocument(deps, invoiceId)).toBe("GENERATED");
    inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(inv.documentStatus).toBe("GENERATED");
    expect(inv.pdfSha256).toBe(firstStored.sha256); // hash of the bytes actually stored
    expect(renderer.calls).toBe(3); // re-renders differed in raw bytes; pinning made them identical
    expect(await docCallbacks()).toBe(1);

    // Further duplicates (late jobs) change nothing and add no callback.
    expect(await generateDocument(deps, invoiceId)).toBe("ALREADY_DONE");
    expect(await docCallbacks()).toBe(1);
  });

  it("a retry that would store different content raises a consistency error; the document is FAILED, audited, never GENERATED", async () => {
    const storage = new FilesystemDocumentStorage(dir);
    await fault.on();
    await expect(generateDocument({ db, renderer: new ClockStampedRenderer(), storage, appEnv: "test" }, invoiceId)).rejects.toThrow("injected fault");
    await fault.off();

    const processor = pdfProcessor({ db, renderer: new ClockStampedRenderer(" changed template"), storage, appEnv: "test", logger });
    const err = await processor(fakeJob(invoiceId)).catch((e) => e);
    expect(err).toBeInstanceOf(UnrecoverableError); // not retried by BullMQ
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect([inv.status, inv.documentStatus, inv.pdfSha256, inv.number]).toEqual(["ISSUED", "FAILED", null, "TEST/2627/00001"]);
    expect(await docCallbacks()).toBe(0);
    const auditRow = await db.auditLog.findFirstOrThrow({ where: { action: "DOCUMENT_FAILED", entityId: invoiceId } });
    expect(auditRow.details).toMatchObject({ error: "DocumentConsistencyError", kind: "HASH_MISMATCH" });
  });

  it("duplicate concurrent PDF jobs store one object and create exactly one document callback", async () => {
    const storage = new FilesystemDocumentStorage(dir);
    const deps = { db, renderer: new ClockStampedRenderer(), storage, appEnv: "test" };
    const results = await Promise.all(Array.from({ length: 5 }, () => generateDocument(deps, invoiceId).catch((e) => e)));
    expect(results.filter((r) => r === "GENERATED" || r === "ALREADY_DONE")).toHaveLength(5);
    expect(await docCallbacks()).toBe(1);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).documentStatus).toBe("GENERATED");
  });

  it("an oversized PDF fails permanently before upload, without retries or truncation", async () => {
    const put = vi.fn();
    const storage: DocumentStorage = { putPdfOnce: put, presignedGetUrl: vi.fn() };
    const renderer = { render: vi.fn(async () => Buffer.alloc(200_000, 0x41)), close: vi.fn() };
    const processor = pdfProcessor({ db, renderer, storage, appEnv: "test", logger, maxPdfBytes: 100_000 });
    await expect(processor(fakeJob(invoiceId))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(put).not.toHaveBeenCalled();
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect([inv.status, inv.documentStatus]).toEqual(["ISSUED", "FAILED"]);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: "DOCUMENT_FAILED" } })).details).toMatchObject({ error: "DocumentTooLargeError", limit: "100000" });
  });

  it("S3 503 / timeout / browser crash are transient: the document stays PENDING until a retry succeeds", async () => {
    const real = new FilesystemDocumentStorage(dir);
    let failures = 2;
    const storage: DocumentStorage = {
      putPdfOnce: async (...args) => {
        if (failures-- > 0) throw Object.assign(new Error("Service Unavailable"), { name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } });
        return real.putPdfOnce(...args);
      },
      presignedGetUrl: vi.fn(),
    };
    const crashOnce = new ClockStampedRenderer();
    let crashed = false;
    const renderer: PdfRenderer = {
      render: async (html) => {
        if (!crashed) {
          crashed = true;
          throw Object.assign(new Error("Protocol error (Target.createTarget): Target closed"), { name: "TargetCloseError" });
        }
        return crashOnce.render(html);
      },
      close: async () => undefined,
    };
    const processor = pdfProcessor({ db, renderer, storage, appEnv: "test", logger });
    for (let attempt = 0; attempt < 3; attempt++) {
      const e = await processor(fakeJob(invoiceId, attempt)).catch((x) => x);
      expect(e).not.toBeInstanceOf(UnrecoverableError);
      expect((await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).documentStatus).toBe("PENDING");
    }
    expect(await processor(fakeJob(invoiceId, 3))).toBe("GENERATED");
    expect(await docCallbacks()).toBe(1);
  });

  it("the final transient failure marks the document FAILED (invoice untouched) and it can be regenerated later", async () => {
    const storage: DocumentStorage = { putPdfOnce: vi.fn(async () => Promise.reject(new Error("S3 timeout"))), presignedGetUrl: vi.fn() };
    const processor = pdfProcessor({ db, renderer: new ClockStampedRenderer(), storage, appEnv: "test", logger });
    await expect(processor(fakeJob(invoiceId, 5, 6))).rejects.toThrow("S3 timeout");
    expect((await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).documentStatus).toBe("FAILED");
    // Operator path: POST /api/admin/documents/:id/regenerate (FAILED -> PENDING + RENDER_PDF outbox).
    await regenerateDocument(db, systemActor, invoiceId);
    const ok = pdfProcessor({ db, renderer: new ClockStampedRenderer(), storage: new FilesystemDocumentStorage(dir), appEnv: "test", logger });
    expect(await ok(fakeJob(invoiceId))).toBe("GENERATED");
    expect(await docCallbacks()).toBe(1);
  });

  it("DocumentConsistencyError details never include the PDF bytes", () => {
    const e = new DocumentConsistencyError("HASH_MISMATCH", "x", { key: "k", expectedSha256: "a".repeat(64) });
    expect(JSON.stringify(e.details)).not.toMatch(/PDF/);
  });
});
