import type { Job } from "bullmq";
import pg from "pg";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { classifyDbError, withTransaction } from "../../src/infrastructure/database/transaction";
import { metrics } from "../../src/infrastructure/monitoring/metrics";
import { replayEvent } from "../../src/modules/admin/admin.service";
import { acceptEvent } from "../../src/modules/events/event.service";
import { allocateNumber } from "../../src/modules/invoice-series/number-allocator.service";
import { createReservation } from "../../src/modules/invoice-series/reservation.service";
import { issueAdminCreditNote } from "../../src/modules/invoices/credit-note.service";
import { issueInvoiceForEvent } from "../../src/modules/invoices/invoice.service";
import { financialYearOf } from "../../src/shared/utils/time";
import { invoiceProcessor } from "../../src/worker/processors/invoice.processor";
import { hasDb, invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier, systemActor, testDb } from "../helpers/db";

const logger = pino({ level: "silent" });
const url = process.env["TEST_DATABASE_URL"];
const fakeJob = (eventId: string, attemptsMade: number, attempts = 8) => ({ data: { eventId }, attemptsMade, opts: { attempts } }) as unknown as Job<{ eventId: string }>;

/** REAL PostgreSQL: row locks, lock_timeout, backend termination and triggers are the real thing. */
describe.skipIf(!hasDb)("financial integrity under failure and contention (PostgreSQL)", () => {
  const db = hasDb ? testDb(20) : (undefined as never);
  const deps = { db, invoicePrefix: "TEST", creditNotePrefix: "TCN" };
  let integrationId: string;
  let supplierId: string;

  afterAll(async () => {
    if (!hasDb) return;
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS sb_test_slow_insert ON "invoice"`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS sb_test_slow_insert_fn()`);
    await db.$disconnect();
  });
  beforeEach(async () => {
    await resetDb(db);
    supplierId = (await seedSupplier(db)).id;
    await seedProduct(db);
    integrationId = (await seedIntegration(db)).id;
  });

  const submit = async () => {
    const p = invoiceRequest();
    return (await acceptEvent(db, { integrationId, type: "INVOICE_REQUEST", idempotencyKey: `K-${p.source_transaction_id}`, sourceTransactionId: p.source_transaction_id, payload: p }))
      .eventId;
  };
  const numbers = async () => (await db.invoice.findMany({ select: { seq: true }, orderBy: { seq: "asc" } })).map((i) => i.seq);

  it("a transaction that fails after taking a number rolls the number back (no gap, no reuse of a committed number)", async () => {
    await issueInvoiceForEvent(deps, await submit());
    await expect(
      withTransaction(db, async (tx) => {
        const a = await allocateNumber(tx, supplierId, "INVOICE", financialYearOf(new Date()), "TEST");
        expect(a.seq).toBe(2);
        throw new Error("crash after allocation, before insert");
      }),
    ).rejects.toThrow("crash after allocation");
    await issueInvoiceForEvent(deps, await submit());
    expect(await numbers()).toEqual([1, 2]);
    expect((await db.invoiceSeries.findFirstOrThrow()).nextNumber).toBe(3);
  });

  it("series lock timeout is classified transient, consumes no number, exhausts to FAILED, and a replay issues exactly once", async () => {
    await issueInvoiceForEvent(deps, await submit()); // creates the series, number 1
    const blocked = await submit();
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM "invoice_series" FOR UPDATE`); // another issuer holds the series

      metrics.reset();
      const processor = invoiceProcessor({ db, logger, issuance: deps });
      const transient = await processor(fakeJob(blocked, 0)).catch((e) => e);
      expect(classifyDbError(transient)).toBe("lock_timeout");
      expect(metrics.counter("invoice_processing_errors_total", { class: "lock_timeout" })).toBe(1);
      expect((await db.integrationEvent.findUniqueOrThrow({ where: { id: blocked } })).status).toBe("PROCESSING");

      // Final attempt: the event is failed (with invoice.failed) instead of being retried forever.
      expect(await processor(fakeJob(blocked, 7))).toEqual({ kind: "FAILED", code: "PROCESSING_ERROR" });
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
    expect(await numbers()).toEqual([1]);
    expect((await db.invoiceSeries.findFirstOrThrow()).nextNumber).toBe(2);
    expect(await db.callback.count({ where: { eventName: "invoice.failed" } })).toBe(1);

    // Operator replay after the contention clears: exactly one invoice, next consecutive number.
    await replayEvent(db, systemActor, blocked, "lock contention resolved");
    const processor = invoiceProcessor({ db, logger, issuance: deps });
    expect(await processor(fakeJob(blocked, 0))).toMatchObject({ kind: "ISSUED", number: "TEST/2627/00002" });
    expect(await processor(fakeJob(blocked, 0))).toEqual({ kind: "ALREADY_DONE" });
    expect(await numbers()).toEqual([1, 2]);
  }, 30_000);

  it("a worker killed mid-transaction (backend terminated while holding the series lock) leaves no invoice and no gap; the retry issues once", async () => {
    await issueInvoiceForEvent(deps, await submit());
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION sb_test_slow_insert_fn() RETURNS trigger AS $$
      BEGIN PERFORM pg_sleep(10); RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER sb_test_slow_insert BEFORE INSERT ON "invoice" FOR EACH ROW EXECUTE FUNCTION sb_test_slow_insert_fn()`);
    const victim = await submit();
    const inflight = issueInvoiceForEvent(deps, victim).then(
      () => "completed",
      (e: unknown) => e,
    );
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    try {
      let killed = 0;
      for (let i = 0; i < 50 && !killed; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const r = await admin.query(`SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND pid <> pg_backend_pid()`);
        killed = r.rowCount ?? 0;
      }
      expect(killed).toBe(1);
    } finally {
      await admin.end();
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS sb_test_slow_insert ON "invoice"`);
    }
    const err = await inflight;
    expect(err).not.toBe("completed");
    expect(["connection", "other"]).toContain(classifyDbError(err));
    expect(await numbers()).toEqual([1]); // rolled back: lock released, counter unchanged
    expect((await db.integrationEvent.findUniqueOrThrow({ where: { id: victim } })).status).toBe("ACCEPTED");

    expect(await issueInvoiceForEvent(deps, victim)).toMatchObject({ kind: "ISSUED", number: "TEST/2627/00002" });
    expect(await issueInvoiceForEvent(deps, victim)).toEqual({ kind: "ALREADY_DONE" });
    expect(await numbers()).toEqual([1, 2]);
  }, 40_000);

  it("mixed concurrent issuance, cancellations and reservations: no deadlock, both series gapless, reserved numbers never issued", async () => {
    const first = await Promise.all(Array.from({ length: 10 }, async () => (await issueInvoiceForEvent(deps, await submit())) as { documentId: string }));
    const events = await Promise.all(Array.from({ length: 40 }, () => submit()));
    const results = await Promise.allSettled([
      ...events.map((e) => issueInvoiceForEvent(deps, e)),
      ...first.map((f, i) => issueAdminCreditNote(deps, systemActor, f.documentId, `CN-KEY-${i}-xxxxxxxx`, { kind: "FULL", reason: "customer refund" })),
      createReservation(db, systemActor, "TEST", { startNo: 200, endNo: 204, purpose: "manual invoices" }),
      createReservation(db, systemActor, "TEST", { startNo: 300, endNo: 302, purpose: "manual invoices" }),
    ]);
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected.map((r) => classifyDbError(r.reason))).not.toContain("deadlock");
    expect(rejected).toHaveLength(0);
    expect(await numbers()).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    const cns = (await db.creditNote.findMany({ select: { seq: true }, orderBy: { seq: "asc" } })).map((c) => c.seq);
    expect(cns).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
    expect(await db.invoice.count({ where: { status: "CANCELLED" } })).toBe(10);
  }, 60_000);

  it("series exhaustion fails the event safely: no number beyond max, invoice.failed sent, nothing retried forever", async () => {
    await issueInvoiceForEvent(deps, await submit());
    await db.invoiceSeries.updateMany({ data: { maxNumber: 2 } }); // stands in for 99,999
    const processor = invoiceProcessor({ db, logger, issuance: deps });
    expect(await processor(fakeJob(await submit(), 0))).toMatchObject({ kind: "ISSUED", number: "TEST/2627/00002" });
    const third = await submit();
    expect(await processor(fakeJob(third, 0))).toEqual({ kind: "FAILED", code: "SERIES_EXHAUSTED" });
    expect((await db.integrationEvent.findUniqueOrThrow({ where: { id: third } })).status).toBe("FAILED");
    expect(await numbers()).toEqual([1, 2]);
    expect((await db.invoiceSeries.findFirstOrThrow()).nextNumber).toBe(3);
    expect(await db.callback.count({ where: { eventName: "invoice.failed" } })).toBe(1);
  });

  it("the issuance audit row is atomic with the invoice: a rolled-back issuance leaves no audit and no invoice", async () => {
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION sb_test_fail_audit_fn() RETURNS trigger AS $$
      BEGIN IF NEW."action" = 'INVOICE_ISSUED' THEN RAISE EXCEPTION 'audit write failed'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER sb_test_fail_audit BEFORE INSERT ON "audit_log" FOR EACH ROW EXECUTE FUNCTION sb_test_fail_audit_fn()`);
    try {
      const e = await submit();
      await expect(issueInvoiceForEvent(deps, e)).rejects.toThrow("audit write failed");
      expect(await db.invoice.count()).toBe(0);
      expect(await db.callback.count()).toBe(0);
      expect(await db.outbox.count({ where: { kind: "RENDER_PDF" } })).toBe(0);
      expect(await db.invoiceSeries.count({ where: { nextNumber: { gt: 1 } } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS sb_test_fail_audit ON "audit_log"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS sb_test_fail_audit_fn()`);
    }
  });
});
