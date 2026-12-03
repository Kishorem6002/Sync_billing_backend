import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../../src/infrastructure/database/prisma";
import { isTestPurgeEnvironment, purgeTestInvoice, testPurgeAvailability } from "../../src/modules/invoices/test-purge.service";
import { DeleteObjectCommand, ListObjectVersionsCommand, type S3Client } from "@aws-sdk/client-s3";
import { objectKey } from "../../src/modules/pdf/pdf.service";
import { FilesystemDocumentStorage } from "../../src/modules/storage/filesystem-storage.service";
import { S3DocumentStorage } from "../../src/modules/storage/s3.service";
import { StorageDeleteError, type DocumentStorage } from "../../src/modules/storage/storage.types";
import { AppError } from "../../src/shared/errors/app.error";
import { buildApp, dbSkipReason, hasDb, ORIGIN, seedAccount, signIn } from "../admin/helpers";
import { insertInvoice } from "../numbering/helpers";
import { disposableDb, dropDisposableDbs, fixture, issue, rejection, storePdf, type Fixture } from "./helpers";

const DEV = "development";

async function appError(p: Promise<unknown>): Promise<AppError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(AppError);
  return e as AppError;
}

describe.skipIf(!hasDb)(`test-invoice purge (disposable DBs)${hasDb ? "" : ` [NOT EXECUTED: ${dbSkipReason}]`}`, () => {
  let dev: Db;
  let prod: Db;
  let missing: Db;
  let legacyInvoiceId: string;
  let f: Fixture;
  let storageDir: string;
  let storage: FilesystemDocumentStorage;
  let adminId: string;
  const actor = () => ({ adminId });
  const deps = (over: Partial<{ storage: DocumentStorage; appEnv: string }> = {}) => ({ db: dev, storage, appEnv: DEV, ...over });

  beforeAll(async () => {
    // A record created BEFORE the deployment row exists (= before the migration in a real
    // database): it must stay non-test forever (no backfill).
    dev = await disposableDb(DEV, async (db) => {
      const lf = await fixture(db);
      legacyInvoiceId = (await issue(db, lf)).id;
    });
    prod = await disposableDb("production");
    missing = await disposableDb(null);
    f = await fixture(dev);
    storageDir = mkdtempSync(join(tmpdir(), "sb-purge-"));
    storage = new FilesystemDocumentStorage(storageDir);
    adminId = (await seedAccount(dev, "ADMIN")).id;
  });
  afterAll(async () => {
    await dropDisposableDbs();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  describe("database-controlled marker", () => {
    it("marks new invoices and their credit notes as test data in development", async () => {
      const inv = await issue(dev, f, 1);
      const row = await dev.invoice.findUniqueOrThrow({ where: { id: inv.id }, select: { isTest: true } });
      const cn = await dev.creditNote.findUniqueOrThrow({ where: { id: inv.creditNotes[0]!.id }, select: { isTest: true } });
      expect(row.isTest).toBe(true);
      expect(cn.isTest).toBe(true);
    });

    it("ignores an application-supplied value and never lets is_test change", async () => {
      const seq = f.nextSeq++;
      const number = `${f.invoicePrefix}${String(seq).padStart(5, "0")}`;
      await dev.$executeRawUnsafe(
        `INSERT INTO "invoice" ("id","series_id","seq","number","supplier_id","event_id","invoice_date","payment_status","supply_type","place_of_supply",
          "taxable_value","cgst_amount","sgst_amount","igst_amount","total_amount","customer","supplier_snapshot","branding_snapshot","is_test")
         VALUES ($1::uuid,$2::uuid,$3,$4,$5::uuid,$6::uuid,'2026-12-02','PAID','INTRA_STATE','33',10000,900,900,0,11800,'{}','{}','{}',FALSE)`,
        randomUUID(),
        f.invoiceSeriesId,
        seq,
        number,
        f.supplierId,
        randomUUID(),
      );
      const row = await dev.invoice.findUniqueOrThrow({ where: { number }, select: { id: true, isTest: true } });
      expect(row.isTest).toBe(true);
      expect(await rejection(dev.invoice.update({ where: { id: row.id }, data: { isTest: false } }))).toContain("SB_IMMUTABLE");

      const pf = await fixture(prod);
      const p = await issue(prod, pf, 1);
      await expect(prod.invoice.findUniqueOrThrow({ where: { id: p.id }, select: { isTest: true } })).resolves.toEqual({ isTest: false });
      expect(await rejection(prod.invoice.update({ where: { id: p.id }, data: { isTest: true } }))).toContain("SB_IMMUTABLE");
      await expect(prod.creditNote.findUniqueOrThrow({ where: { id: p.creditNotes[0]!.id }, select: { isTest: true } })).resolves.toEqual({ isTest: false });
    });

    it("never marks EFIQ-prefixed invoices, pre-existing invoices, or invoices without a deployment record", async () => {
      const ef = await fixture(dev, "EFIQ/2627/");
      const e = await issue(dev, ef);
      expect((await dev.invoice.findUniqueOrThrow({ where: { id: e.id } })).isTest).toBe(false);
      expect((await dev.invoice.findUniqueOrThrow({ where: { id: legacyInvoiceId } })).isTest).toBe(false);
      const m = await issue(missing, await fixture(missing));
      expect((await missing.invoice.findUniqueOrThrow({ where: { id: m.id } })).isTest).toBe(false);
    });

    it("the deployment record is single, valid and immutable", async () => {
      expect(await rejection(dev.$executeRaw`INSERT INTO "deployment_environment" ("kind") VALUES ('staging')`)).toMatch(/duplicate|unique/i);
      expect(await rejection(missing.$executeRaw`INSERT INTO "deployment_environment" ("kind") VALUES ('qa')`)).toMatch(/check/i);
      expect(await rejection(dev.$executeRaw`UPDATE "deployment_environment" SET "kind" = 'production'`)).toContain("SB_IMMUTABLE");
      expect(await rejection(dev.$executeRaw`DELETE FROM "deployment_environment"`)).toContain("SB_IMMUTABLE");
      expect(await rejection(dev.$executeRawUnsafe(`TRUNCATE "deployment_environment"`))).toContain("SB_IMMUTABLE");
    });
  });

  describe("eligible purge", () => {
    it("deletes invoice, lines, credit notes and every PDF; audits; keeps counters; numbers cannot be reused", async () => {
      const inv = await issue(dev, f, 2);
      const keys = [
        await storePdf(dev, storage, DEV, "invoice", inv.id, inv.number),
        await storePdf(dev, storage, DEV, "credit_note", inv.creditNotes[0]!.id, inv.creditNotes[0]!.number),
        await storePdf(dev, storage, DEV, "credit_note", inv.creditNotes[1]!.id, inv.creditNotes[1]!.number),
      ];
      const counterBefore = await dev.invoiceSeries.findMany({ select: { id: true, nextNumber: true }, orderBy: { id: "asc" } });
      expect(await testPurgeAvailability(deps(), inv.id)).toEqual({ available: true, pending: false });

      const r = await purgeTestInvoice(deps(), actor(), inv.id);
      expect(r).toEqual({ status: "PURGED", invoiceNumber: inv.number, creditNotes: 2, objectsDeleted: 3, objectsAlreadyAbsent: 0 });

      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(0);
      expect(await dev.invoiceLine.count({ where: { invoiceId: inv.id } })).toBe(0);
      expect(await dev.creditNote.count({ where: { invoiceId: inv.id } })).toBe(0);
      expect(await dev.creditNoteLine.count({ where: { creditNoteId: { in: inv.creditNotes.map((c) => c.id) } } })).toBe(0);
      for (const k of keys) {
        expect(existsSync(join(storageDir, k))).toBe(false);
        expect(existsSync(join(storageDir, `${k}.meta.json`))).toBe(false);
      }
      const purge = await dev.testInvoicePurge.findUniqueOrThrow({ where: { invoiceId: inv.id } });
      expect(purge).toMatchObject({ status: "COMPLETED", invoiceNumber: inv.number, requestedById: adminId });
      expect(purge.storageConfirmedAt).not.toBeNull();
      expect(purge.documentNumbers).toEqual([inv.number, ...inv.creditNotes.map((c) => c.number)]);

      const audits = await dev.auditLog.findMany({ where: { entityId: inv.id }, orderBy: { id: "asc" }, select: { action: true, actorId: true } });
      expect(audits.map((a) => a.action)).toEqual(["TEST_INVOICE_PURGE_REQUESTED", "TEST_INVOICE_PURGED"]);
      expect(audits.every((a) => a.actorId === adminId)).toBe(true);
      expect(await rejection(dev.$executeRaw`DELETE FROM "audit_log" WHERE "entity_id" = ${inv.id}`)).toContain("SB_IMMUTABLE");

      expect(await dev.invoiceSeries.findMany({ select: { id: true, nextNumber: true }, orderBy: { id: "asc" } })).toEqual(counterBefore);
      const reuse = await rejection(insertInvoice(dev, f.supplierId, { seriesId: f.invoiceSeriesId, seq: Number(inv.number.slice(-5)), number: inv.number }));
      expect(reuse).toContain("SB_NUMBERING");
      expect(await rejection(dev.testInvoicePurge.update({ where: { id: purge.id }, data: { lastError: "x" } }))).toContain("SB_IMMUTABLE");
      expect(await rejection(dev.$executeRaw`DELETE FROM "test_invoice_purge" WHERE "id" = ${purge.id}::uuid`)).toContain("SB_IMMUTABLE");
    });

    it("treats missing objects as already deleted", async () => {
      const inv = await issue(dev, f, 1);
      const r = await purgeTestInvoice(deps(), actor(), inv.id);
      expect(r).toMatchObject({ status: "PURGED", objectsDeleted: 0, objectsAlreadyAbsent: 2 });
    });

    it("a repeated request reports ALREADY_PURGED; an unknown id is 404", async () => {
      const inv = await issue(dev, f);
      await purgeTestInvoice(deps(), actor(), inv.id);
      expect(await purgeTestInvoice(deps(), actor(), inv.id)).toEqual({ status: "ALREADY_PURGED", invoiceNumber: inv.number });
      expect((await appError(purgeTestInvoice(deps(), actor(), randomUUID()))).code).toBe("NOT_FOUND");
      expect(await dev.auditLog.count({ where: { entityId: inv.id, action: "TEST_INVOICE_PURGED" } })).toBe(1);
    });

    it("concurrent requests purge once", async () => {
      const inv = await issue(dev, f, 1);
      await storePdf(dev, storage, DEV, "invoice", inv.id, inv.number);
      const rs = await Promise.all([
        purgeTestInvoice(deps(), actor(), inv.id),
        purgeTestInvoice(deps(), actor(), inv.id),
        purgeTestInvoice(deps(), actor(), inv.id),
      ]);
      expect(rs.every((r) => r.status === "PURGED" || r.status === "ALREADY_PURGED")).toBe(true);
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(0);
      expect(await dev.auditLog.count({ where: { entityId: inv.id, action: "TEST_INVOICE_PURGED" } })).toBe(1);
    });
  });

  describe("storage failures keep every database row", () => {
    it("S3-style failure: nothing deleted, state recorded, documents frozen; a retry completes", async () => {
      const inv = await issue(dev, f, 1);
      const key = await storePdf(dev, storage, DEV, "invoice", inv.id, inv.number);
      const failing: DocumentStorage = {
        putPdfOnce: storage.putPdfOnce.bind(storage),
        presignedGetUrl: storage.presignedGetUrl.bind(storage),
        deleteTestObject: async (k) => {
          const aws = Object.assign(new Error("not authorized to perform: s3:ListBucketVersions"), {
            name: "AccessDenied",
            $metadata: { httpStatusCode: 403, requestId: "REQ1" },
          });
          throw new StorageDeleteError("ListObjectVersions", k, aws);
        },
      };
      const e = await appError(purgeTestInvoice(deps({ storage: failing }), actor(), inv.id));
      expect(e.code).toBe("DEPENDENCY_UNAVAILABLE");
      expect(e.message).toContain("S3 AccessDenied on ListObjectVersions");
      expect(e.details).toEqual({ operation: "ListObjectVersions", code: "AccessDenied", httpStatus: 403, requestId: "REQ1", key });
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(1);
      expect(await dev.creditNote.count({ where: { invoiceId: inv.id } })).toBe(1);
      expect(existsSync(join(storageDir, key))).toBe(true);
      const pending = await dev.testInvoicePurge.findUniqueOrThrow({ where: { invoiceId: inv.id } });
      expect(pending).toMatchObject({ status: "PENDING", storageConfirmedAt: null, attempts: 1 });
      expect(pending.lastError).toBe(`AccessDenied (HTTP 403) on ListObjectVersions ${key} [requestId REQ1]: not authorized to perform: s3:ListBucketVersions`);
      const failedAudit = await dev.auditLog.findMany({ where: { entityId: inv.id, action: "TEST_INVOICE_PURGE_STORAGE_FAILED" } });
      expect(failedAudit).toHaveLength(1);
      expect(failedAudit[0]!.details).toMatchObject({ error: "AccessDenied", operation: "ListObjectVersions", httpStatus: 403, requestId: "REQ1" });
      expect(await testPurgeAvailability(deps(), inv.id)).toEqual({ available: true, pending: true });

      // Frozen while pending: no new credit note, no PDF state change (nothing new can reach storage).
      const cseq = f.nextSeq++;
      expect(
        await rejection(
          dev.creditNote.create({
            data: {
              seriesId: f.creditSeriesId,
              seq: cseq,
              number: `${f.creditPrefix}${String(cseq).padStart(5, "0")}`,
              invoiceId: inv.id,
              eventId: randomUUID(),
              kind: "PARTIAL",
              reason: "x",
              noteDate: new Date("2026-12-02"),
              taxableValue: 1n,
              cgstAmount: 0n,
              sgstAmount: 0n,
              igstAmount: 0n,
              totalAmount: 1n,
            },
          }),
        ),
      ).toContain("SB_PURGE_PENDING");
      expect(await rejection(dev.creditNote.update({ where: { id: inv.creditNotes[0]!.id }, data: { documentStatus: "PENDING" } }))).toContain(
        "SB_PURGE_PENDING",
      );

      // Rows cannot be deleted before storage is confirmed, even with the purge context set.
      const early = await rejection(
        dev.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('sb.test_purge_invoice', ${inv.id}, true)`;
          await tx.invoiceLine.deleteMany({ where: { invoiceId: inv.id } });
        }),
      );
      expect(early).toContain("SB_IMMUTABLE");

      const r = await purgeTestInvoice(deps(), actor(), inv.id);
      expect(r).toMatchObject({ status: "PURGED", objectsDeleted: 1, objectsAlreadyAbsent: 1 });
      expect(existsSync(join(storageDir, key))).toBe(false);
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(0);
    });

    it("partial storage failure: rows kept; the retry finishes the remaining objects", async () => {
      const inv = await issue(dev, f, 1);
      const k1 = await storePdf(dev, storage, DEV, "invoice", inv.id, inv.number);
      const k2 = await storePdf(dev, storage, DEV, "credit_note", inv.creditNotes[0]!.id, inv.creditNotes[0]!.number);
      let calls = 0;
      const flaky: DocumentStorage = {
        putPdfOnce: storage.putPdfOnce.bind(storage),
        presignedGetUrl: storage.presignedGetUrl.bind(storage),
        deleteTestObject: async (k) => {
          if (++calls === 2) throw new Error("network");
          return storage.deleteTestObject(k);
        },
      };
      expect((await appError(purgeTestInvoice(deps({ storage: flaky }), actor(), inv.id))).code).toBe("DEPENDENCY_UNAVAILABLE");
      expect(existsSync(join(storageDir, k1))).toBe(false);
      expect(existsSync(join(storageDir, k2))).toBe(true);
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(1);
      expect(await purgeTestInvoice(deps(), actor(), inv.id)).toMatchObject({ status: "PURGED", objectsDeleted: 1, objectsAlreadyAbsent: 1 });
    });

    it("storage without a delete operation never reports success", async () => {
      const inv = await issue(dev, f);
      const noDelete: DocumentStorage = { putPdfOnce: storage.putPdfOnce.bind(storage), presignedGetUrl: storage.presignedGetUrl.bind(storage) };
      expect((await appError(purgeTestInvoice(deps({ storage: noDelete }), actor(), inv.id))).code).toBe("DEPENDENCY_UNAVAILABLE");
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(1);
    });

    it("S3 adapter (fake client, not real S3): server-derived keys, configured bucket, multiple PDFs, partial failure, retry", async () => {
      const inv = await issue(dev, f, 2);
      const k1 = await storePdf(dev, storage, DEV, "invoice", inv.id, inv.number);
      const k2 = await storePdf(dev, storage, DEV, "credit_note", inv.creditNotes[0]!.id, inv.creditNotes[0]!.number);
      // creditNotes[1] never got a PDF: its derived key is simply absent.
      const objects = new Map<string, string[]>([
        [k1, ["v1"]],
        [k2, ["v1", "v2"]],
      ]);
      const sent: Record<string, unknown>[] = [];
      let denyCreditNote = true;
      const client = {
        send: async (cmd: unknown) => {
          const input = (cmd as { input: Record<string, unknown> }).input;
          sent.push({ cmd: (cmd as object).constructor.name, ...input });
          if (cmd instanceof ListObjectVersionsCommand) {
            const p = String(input["Prefix"]);
            return { Versions: (objects.get(p) ?? []).map((v) => ({ Key: p, VersionId: v })), IsTruncated: false };
          }
          if (cmd instanceof DeleteObjectCommand) {
            const k = String(input["Key"]);
            if (k === k2 && denyCreditNote) throw Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
            objects.set(
              k,
              (objects.get(k) ?? []).filter((v) => v !== input["VersionId"]),
            );
            return {};
          }
          throw new Error("unexpected command");
        },
      };
      const s3 = new S3DocumentStorage(client as unknown as S3Client, { bucket: "dev-bucket", sse: "AES256" });
      const e = await appError(purgeTestInvoice(deps({ storage: s3 }), actor(), inv.id));
      expect(e.code).toBe("DEPENDENCY_UNAVAILABLE");
      expect(e.details).toMatchObject({ operation: "DeleteObject", code: "AccessDenied", key: k2 });
      expect(objects.get(k1)).toEqual([]);
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(1);
      expect(await dev.creditNote.count({ where: { invoiceId: inv.id } })).toBe(2);

      denyCreditNote = false;
      const r = await purgeTestInvoice(deps({ storage: s3 }), actor(), inv.id);
      expect(r).toMatchObject({ status: "PURGED", objectsDeleted: 1, objectsAlreadyAbsent: 2 });
      expect(objects.get(k2)).toEqual([]);
      expect(sent.every((c) => c["Bucket"] === "dev-bucket")).toBe(true);
      const touched = new Set(sent.map((c) => String(c["Key"] ?? c["Prefix"])));
      const k3 = objectKey(DEV, "credit-notes", "2627", inv.creditNotes[1]!.number);
      expect([...touched].sort()).toEqual([k1, k2, k3].sort());
      expect(sent.some((c) => "BypassGovernanceRetention" in c)).toBe(false);
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(0);
    });
  });

  describe("refusals", () => {
    it("rejects real (non-test) invoices, including records that pre-date the marker", async () => {
      const ef = await dev.invoice.findFirstOrThrow({ where: { number: { startsWith: "EFIQ/" } }, select: { id: true } });
      for (const id of [legacyInvoiceId, ef.id]) {
        expect(await appError(purgeTestInvoice(deps(), actor(), id))).toMatchObject({ code: "CONFLICT" });
        expect(await testPurgeAvailability(deps(), id)).toEqual({ available: false, reason: "NOT_TEST_DATA" });
      }
      expect(await dev.testInvoicePurge.count({ where: { invoiceId: { in: [legacyInvoiceId, ef.id] } } })).toBe(0);
    });

    it("rejects invoices with a PDF still pending", async () => {
      const inv = await issue(dev, f);
      await dev.invoice.update({ where: { id: inv.id }, data: { documentStatus: "PENDING" } });
      expect(await testPurgeAvailability(deps(), inv.id)).toEqual({ available: false, reason: "DOCUMENT_PENDING" });
      expect((await appError(purgeTestInvoice(deps(), actor(), inv.id))).code).toBe("CONFLICT");
    });

    it("rejects invoices issued from a reserved number (reserved_number keeps its reference)", async () => {
      const res = await dev.invoiceReservation.create({
        data: { seriesId: f.invoiceSeriesId, startNo: 500, endNo: 500, purpose: "test", createdById: adminId },
      });
      const rn = await dev.reservedNumber.create({ data: { reservationId: res.id, seriesId: f.invoiceSeriesId, seq: 500 } });
      const inv = await insertInvoice(dev, f.supplierId, { seriesId: f.invoiceSeriesId, seq: 500, number: `${f.invoicePrefix}00500` }, null);
      await dev.reservedNumber.update({ where: { id: rn.id }, data: { state: "USED", invoiceId: inv.id, closedById: adminId, closedAt: new Date() } });
      await dev.invoice.update({ where: { id: inv.id }, data: { documentStatus: "GENERATED" } });
      expect(await testPurgeAvailability(deps(), inv.id)).toEqual({ available: false, reason: "RESERVED_NUMBER" });
      expect((await appError(purgeTestInvoice(deps(), actor(), inv.id))).code).toBe("CONFLICT");
    });

    it("rejects a production APP_ENV, and an APP_ENV that disagrees with the database record", async () => {
      const inv = await issue(dev, f);
      expect((await appError(purgeTestInvoice(deps({ appEnv: "production" }), actor(), inv.id))).code).toBe("FORBIDDEN");
      expect((await appError(purgeTestInvoice(deps({ appEnv: "staging" }), actor(), inv.id))).code).toBe("FORBIDDEN");
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(1);
    });

    it("production and record-less databases refuse at the database boundary too", async () => {
      for (const db of [prod, missing]) {
        const inv = await issue(db, await fixture(db));
        // API boundary: the database record does not say development.
        expect((await appError(purgeTestInvoice({ db, storage, appEnv: DEV }, actor(), inv.id))).code).toBe("FORBIDDEN");
        // Database boundary: no purge row can be opened, and nothing can be deleted.
        expect(
          await rejection(
            db.testInvoicePurge.create({
              data: { invoiceId: inv.id, invoiceNumber: inv.number, documentNumbers: [inv.number], objectKeys: [], requestedById: adminId },
            }),
          ),
        ).toContain("SB_IMMUTABLE");
        const del = await rejection(
          db.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT set_config('sb.test_purge_invoice', ${inv.id}, true)`;
            await tx.invoiceLine.deleteMany({ where: { invoiceId: inv.id } });
            await tx.invoice.delete({ where: { id: inv.id } });
          }),
        );
        expect(del).toContain("SB_IMMUTABLE");
        expect(await db.invoice.count({ where: { id: inv.id } })).toBe(1);
      }
    });

    it("existing WORM protections stay active", async () => {
      const inv = await issue(dev, f);
      expect(await rejection(dev.invoiceLine.deleteMany({ where: { invoiceId: inv.id } }))).toContain("SB_IMMUTABLE");
      expect(await rejection(dev.invoice.delete({ where: { id: inv.id } }))).toContain("SB_IMMUTABLE");
      expect(await rejection(dev.$executeRawUnsafe(`TRUNCATE "invoice" CASCADE`))).toContain("SB_IMMUTABLE");
      expect(await rejection(dev.invoice.update({ where: { id: inv.id }, data: { totalAmount: 1n } }))).toContain("SB_IMMUTABLE");
      expect(await rejection(dev.$executeRaw`UPDATE "invoice_series" SET "next_number" = 1 WHERE "id" = ${f.invoiceSeriesId}::uuid`)).toContain("SB_IMMUTABLE");
      const triggers = await dev.$queryRaw<{ tgname: string }[]>`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname IN
        ('invoice_no_delete','invoice_line_no_delete','credit_note_no_delete','credit_note_line_no_delete','audit_log_no_update','invoice_guard','reserved_number_no_delete','invoice_series_no_delete')`;
      expect(triggers).toHaveLength(8);
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(1);
    });
  });

  describe("HTTP", () => {
    it("requires an authenticated ADMIN with CSRF; repeated deletes are predictable", async () => {
      const inv = await issue(dev, f, 1);
      await storePdf(dev, storage, DEV, "invoice", inv.id, inv.number);
      const fin = await seedAccount(dev, "FINANCE");
      const admin = await seedAccount(dev, "ADMIN");
      const { app } = buildApp(dev, { env: { APP_ENV: DEV }, storage });
      const del = (s?: { cookie: string; csrf: string }, csrf = true) => {
        let r = request(app).delete(`/api/admin/invoices/${inv.id}`).set("Origin", ORIGIN);
        if (s) r = r.set("Cookie", s.cookie);
        if (s && csrf) r = r.set("X-CSRF-Token", s.csrf);
        return r;
      };
      expect((await del()).status).toBe(401);
      const fs = await signIn(app, fin.email);
      expect((await del(fs)).status).toBe(403);
      expect((await request(app).get(`/api/admin/invoices/${inv.id}/test-purge`).set("Cookie", fs.cookie)).status).toBe(403);
      const as = await signIn(app, admin.email);
      expect((await del(as, false)).status).toBe(403);
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(1);

      const status = await request(app).get(`/api/admin/invoices/${inv.id}/test-purge`).set("Cookie", as.cookie);
      expect(status.body).toEqual({ available: true, pending: false });
      const first = await del(as);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ status: "PURGED", invoiceNumber: inv.number, creditNotes: 1 });
      const again = await del(as);
      expect(again.status).toBe(200);
      expect(again.body).toEqual({ status: "ALREADY_PURGED", invoiceNumber: inv.number });
    });

    it("is not mounted outside development/staging (production included)", async () => {
      expect(isTestPurgeEnvironment("production")).toBe(false);
      expect(isTestPurgeEnvironment("test")).toBe(false);
      const inv = await issue(dev, f);
      const admin = await seedAccount(dev, "ADMIN");
      // A production APP_ENV cannot be built here (it requires https, S3 and an IAM role); "test"
      // goes through the same gate (isTestPurgeEnvironment) in admin.routes.ts.
      const { app } = buildApp(dev, { env: { APP_ENV: "test" }, storage });
      const s = await signIn(app, admin.email);
      const r = await request(app).delete(`/api/admin/invoices/${inv.id}`).set("Origin", ORIGIN).set("Cookie", s.cookie).set("X-CSRF-Token", s.csrf);
      expect(r.status).toBe(404);
      expect((await request(app).get(`/api/admin/invoices/${inv.id}/test-purge`).set("Cookie", s.cookie)).status).toBe(404);
      expect(await dev.invoice.count({ where: { id: inv.id } })).toBe(1);
    });
  });
});
