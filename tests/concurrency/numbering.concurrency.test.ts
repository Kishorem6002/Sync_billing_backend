import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPrisma } from "../../src/infrastructure/database/prisma";
import { withTransaction } from "../../src/infrastructure/database/transaction";
import { lockSeries } from "../../src/modules/invoice-series/series.repository";
import { financialYearStarting } from "../../src/shared/utils/time";
import { acceptEvent } from "../../src/modules/events/event.service";
import { createReservation } from "../../src/modules/invoice-series/reservation.service";
import { issueAdminCreditNote } from "../../src/modules/invoices/credit-note.service";
import { issueInvoiceForEvent, type IssuanceDeps } from "../../src/modules/invoices/invoice.service";
import { hasDb, invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier, systemActor, testDb } from "../helpers/db";

/**
 * Real PostgreSQL row-lock contention: several connection pools issue in parallel, as
 * multiple worker replicas would. Numbering must stay gapless, unique and consecutive.
 */
describe.skipIf(!hasDb)("numbering under concurrency (PostgreSQL)", () => {
  const db = hasDb ? testDb(5) : (undefined as never);
  const pools = hasDb ? Array.from({ length: 4 }, () => createPrisma(process.env["TEST_DATABASE_URL"]!, 8)) : [];
  const depsFor = (i: number): IssuanceDeps => ({ db: pools[i % pools.length]!, invoicePrefix: "TEST", creditNotePrefix: "TCN" });
  const now = new Date("2026-12-01T06:00:00Z");
  let integrationIds: string[];

  beforeEach(async () => {
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    integrationIds = [(await seedIntegration(db, "EFIQ_ATS")).id, (await seedIntegration(db, "REWARDS")).id, (await seedIntegration(db, "EFIQ_ONE")).id];
  });
  afterAll(async () => {
    if (hasDb) await Promise.all([db.$disconnect(), ...pools.map((p) => p.$disconnect())]);
  });

  async function acceptMany(n: number) {
    return Promise.all(
      Array.from({ length: n }, (_, i) => {
        const p = invoiceRequest();
        return acceptEvent(db, {
          integrationId: integrationIds[i % integrationIds.length]!,
          type: "INVOICE_REQUEST",
          idempotencyKey: `C-${p.source_transaction_id}`,
          sourceTransactionId: p.source_transaction_id,
          payload: p,
        }).then((r) => r.eventId);
      }),
    );
  }

  it("80 parallel issuances from 3 integrations produce 1..80 with no gaps or duplicates", async () => {
    const ids = await acceptMany(80);
    const results = await Promise.all(ids.map((id, i) => issueInvoiceForEvent(depsFor(i), id, now)));
    expect(results.every((r) => r.kind === "ISSUED")).toBe(true);
    const seqs = (await db.invoice.findMany({ select: { seq: true }, orderBy: { seq: "asc" } })).map((r) => r.seq);
    expect(seqs).toEqual(Array.from({ length: 80 }, (_, i) => i + 1));
    expect((await db.invoiceSeries.findFirstOrThrow()).nextNumber).toBe(81);
  });

  it("parallel issuance skips a reserved range exactly", async () => {
    await createReservation(db, systemActor, "TEST", { fyCode: "2627", startNo: 10, endNo: 14, purpose: "Website project invoices" }, now);
    const ids = await acceptMany(30);
    await Promise.all(ids.map((id, i) => issueInvoiceForEvent(depsFor(i), id, now)));
    const seqs = (await db.invoice.findMany({ select: { seq: true }, orderBy: { seq: "asc" } })).map((r) => r.seq);
    const expected = Array.from({ length: 35 }, (_, i) => i + 1).filter((s) => s < 10 || s > 14);
    expect(seqs).toEqual(expected);
  });

  it("the same event processed by 10 workers at once yields exactly one invoice", async () => {
    const [id] = await acceptMany(1);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => issueInvoiceForEvent(depsFor(i), id!, now)));
    expect(results.filter((r) => r.kind === "ISSUED")).toHaveLength(1);
    expect(await db.invoice.count()).toBe(1);
    expect((await db.invoiceSeries.findFirstOrThrow()).nextNumber).toBe(2);
  });

  it("first use of a new series by many transactions at once (FY rollover) creates ONE series and fails none", async () => {
    // A false SERIES_CONFLICT here would fail real invoices on 1 April. The race window is the
    // gap between ON CONFLICT's arbiter pre-check and the index insertions, so a barrier releases
    // all INSERTs together, repeated over fresh financial years (each round is a new series).
    const supplierId = (await db.supplier.findFirstOrThrow()).id;
    const PER_ROUND = 16;
    const ROUNDS = 25;
    const failures: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const fy = financialYearStarting(2030 + round);
      let release!: () => void;
      const barrier = new Promise<void>((r) => (release = r));
      let ready = 0;
      const allReady = new Promise<void>((resolve) => {
        const results = Array.from({ length: PER_ROUND }, (_, i) =>
          withTransaction(pools[i % pools.length]!, async (tx) => {
            if (++ready === PER_ROUND) resolve();
            await barrier;
            return (await lockSeries(tx, supplierId, "INVOICE", fy, `TEST/${fy.code}/`)).id;
          }),
        );
        void Promise.allSettled(results).then((settled) => {
          for (const s of settled) if (s.status === "rejected") failures.push(`${fy.code}: ${String(s.reason?.code ?? s.reason)}`);
          roundDone(new Set(settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []))).size);
        });
      });
      let roundDone!: (distinct: number) => void;
      const done = new Promise<number>((r) => (roundDone = r));
      await allReady;
      release();
      expect(await done).toBeLessThanOrEqual(1);
    }
    expect(failures).toEqual([]);
    expect(await db.invoiceSeries.count({ where: { documentType: "INVOICE" } })).toBe(ROUNDS);
  });

  it("racing overlapping reservations: exactly one wins", async () => {
    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        createReservation(pools[i % pools.length]!, systemActor, "TEST", { fyCode: "2627", startNo: 100 + i, endNo: 110 + i, purpose: `Race ${i}` }, now),
      ),
    );
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    for (const a of attempts) if (a.status === "rejected") expect(a.reason).toMatchObject({ code: "RESERVATION_OVERLAP" });
  });

  it("racing reservations and issuance never hand a reserved number to an app", async () => {
    const ids = await acceptMany(40);
    const work: Promise<unknown>[] = ids.map((id, i) => issueInvoiceForEvent(depsFor(i), id, now));
    // Reservations attempted while issuance is in flight; some may be rejected as no longer future.
    for (let k = 0; k < 5; k++) {
      work.push(
        createReservation(
          pools[k % pools.length]!,
          systemActor,
          "TEST",
          { fyCode: "2627", startNo: 20 + k * 6, endNo: 22 + k * 6, purpose: `R${k}` },
          now,
        ).catch((e) => e),
      );
    }
    await Promise.all(work);
    const reserved = await db.reservedNumber.findMany({ select: { seq: true } });
    const invoiceSeqs = new Set((await db.invoice.findMany({ select: { seq: true } })).map((r) => r.seq));
    for (const r of reserved) expect(invoiceSeqs.has(r.seq)).toBe(false);
    // Every number below the counter is either an invoice or reserved: no gaps.
    const next = (await db.invoiceSeries.findFirstOrThrow()).nextNumber;
    const reservedSet = new Set(reserved.map((r) => r.seq));
    for (let s = 1; s < next; s++) expect(invoiceSeqs.has(s) || reservedSet.has(s)).toBe(true);
  });

  it("concurrent full cancellations of one invoice issue exactly one credit note", async () => {
    const [id] = await acceptMany(1);
    const out = (await issueInvoiceForEvent(depsFor(0), id!, now)) as { documentId: string };
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        issueAdminCreditNote(depsFor(i), systemActor, out.documentId, `CANCEL-RACE-${i}xxxx`, { kind: "FULL", reason: "race" }, now),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.creditNote.count()).toBe(1);
  });
});
