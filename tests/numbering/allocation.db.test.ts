import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { withTransaction } from "../../src/infrastructure/database/transaction";
import { allocateNumber } from "../../src/modules/invoice-series/number-allocator.service";
import { parseFyCode } from "../../src/shared/utils/time";
import { client, closeClients, createSeries, dbSkipReason, hasDb, insertCreditNote, insertInvoice, rejection, seedSupplier, uniqueBrand } from "./helpers";

const FY = parseFyCode("2627");
const FY_NEXT = parseFyCode("2728");

/** Allocates and inserts an app invoice in one transaction, as issueInvoiceForEvent does. */
async function issue(db: ReturnType<typeof client>, supplierId: string, brand: string, opts: { multiSeries?: boolean; fy?: typeof FY } = {}) {
  return withTransaction(
    db,
    async (tx) => {
      const alloc = await allocateNumber(tx, supplierId, "INVOICE", opts.fy ?? FY, brand, { multiSeries: opts.multiSeries });
      await insertInvoice(tx, supplierId, alloc);
      return alloc;
    },
    { name: "issue_invoice", timeoutMs: 30_000 },
  );
}

/**
 * Each simulated instance issues `perInstance` documents through `lanes` concurrent lanes (its
 * pool size), as a worker with bounded job concurrency does; all instances run at once.
 */
async function burst<T>(instances: ReturnType<typeof client>[], perInstance: number, lanes: number, fn: (c: ReturnType<typeof client>) => Promise<T>) {
  const out: T[] = [];
  await Promise.all(
    instances.flatMap((c) =>
      Array.from({ length: lanes }, async (_, lane) => {
        for (let i = lane; i < perInstance; i += lanes) out.push(await fn(c));
      }),
    ),
  );
  return out;
}

const seqsOf = (rows: { seq: number }[]) => rows.map((r) => r.seq).sort((a, b) => a - b);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe.skipIf(!hasDb)(`allocation against a disposable database${hasDb ? "" : ` (NOT EXECUTED: ${dbSkipReason})`}`, () => {
  const db = hasDb ? client() : (undefined as never);
  afterAll(closeClients);

  it("first use creates the default stream (pad 5, range 1..999999) and issues EFIQ-style 00001", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    const a = await issue(db, supplierId, brand);
    expect(a.number).toBe(`${brand}/2627/00001`);
    const s = await db.invoiceSeries.findUniqueOrThrow({ where: { id: a.seriesId } });
    expect({ pad: s.padWidth, start: s.startNumber, next: s.nextNumber, max: s.maxNumber, stream: s.stream }).toEqual({
      pad: 5,
      start: 1,
      next: 2,
      max: 999_999,
      stream: 0,
    });
  });

  it("3. transition 99998 -> 99999 -> 100000 -> 100001", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    await createSeries(db, { supplierId, prefix: `${brand}/2627/`, fyCode: "2627", nextNumber: 99_998 });
    const numbers: string[] = [];
    for (let i = 0; i < 4; i++) numbers.push((await issue(db, supplierId, brand)).number);
    expect(numbers).toEqual([`${brand}/2627/99998`, `${brand}/2627/99999`, `${brand}/2627/100000`, `${brand}/2627/100001`]);
    expect(Math.max(...numbers.map((n) => n.length))).toBe(16);
  });

  it("4/5. exhaustion at 999999: last number issues, then SERIES_EXHAUSTED and the counter stays at max+1", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    const s = await createSeries(db, { supplierId, prefix: `${brand}/2627/`, fyCode: "2627", nextNumber: 999_998 });
    expect((await issue(db, supplierId, brand)).number).toBe(`${brand}/2627/999998`);
    expect((await issue(db, supplierId, brand)).number).toBe(`${brand}/2627/999999`);
    await expect(issue(db, supplierId, brand)).rejects.toMatchObject({ code: "SERIES_EXHAUSTED" });
    await expect(issue(db, supplierId, brand)).rejects.toMatchObject({ code: "SERIES_EXHAUSTED" });
    const after = await db.invoiceSeries.findUniqueOrThrow({ where: { id: s.id } });
    expect(after.nextNumber).toBe(1_000_000); // max + 1: exhausted, never wrapped
    expect(await db.invoice.count({ where: { seriesId: s.id } })).toBe(2);
    // Nothing (not even a crafted row) can carry 1000000: range check and 6-digit check both reject.
    const msg = await rejection(insertInvoice(db, supplierId, { seriesId: s.id, seq: 1_000_000, number: `${brand}/2627/1000000` }));
    expect(msg).toMatch(/invoice_seq_range_chk|outside the series range|invoice_number_length_chk/);
  });

  it("6. concurrent issuance from 4 independent clients (separate pools) is unique and gapless across 99999 -> 100000", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    const s = await createSeries(db, { supplierId, prefix: `${brand}/2627/`, fyCode: "2627", nextNumber: 99_901 });
    const instances = [client(), client(), client(), client()];
    // 4 instances x 10 concurrent lanes = 40 transactions contending for one series row at a time.
    const results = await burst(instances, 50, 10, (c) => issue(c, supplierId, brand));
    const seqs = results.map((r) => r.seq).sort((a, b) => a - b);
    expect(new Set(results.map((r) => r.number)).size).toBe(200);
    expect(seqs).toEqual(range(99_901, 100_100));
    const rows = await db.invoice.findMany({ where: { seriesId: s.id }, select: { seq: true, number: true } });
    expect(seqsOf(rows)).toEqual(range(99_901, 100_100));
    for (const r of rows) expect(r.number).toBe(`${brand}/2627/${String(r.seq).padStart(5, "0")}`);
    expect((await db.invoiceSeries.findUniqueOrThrow({ where: { id: s.id } })).nextNumber).toBe(100_101);
  });

  it("7. rollback releases the number: no gap, the next issue reuses it", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    const first = await issue(db, supplierId, brand);
    await expect(
      withTransaction(db, async (tx) => {
        const a = await allocateNumber(tx, supplierId, "INVOICE", FY, brand);
        expect(a.seq).toBe(2);
        await insertInvoice(tx, supplierId, a);
        throw new Error("simulated failure after insert");
      }),
    ).rejects.toThrow("simulated failure");
    const next = await issue(db, supplierId, brand);
    expect([first.seq, next.seq]).toEqual([1, 2]);
    expect((await db.invoiceSeries.findUniqueOrThrow({ where: { id: first.seriesId } })).nextNumber).toBe(3);
  });

  it("8. financial-year rollover: new FY gets its own series from 00001; the old counter is untouched; a pre-configured row wins", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    await createSeries(db, { supplierId, prefix: `${brand}/2627/`, fyCode: "2627", nextNumber: 500 });
    // Pre-configured FY 2027-28 series with a smaller operator-chosen maximum.
    const pre = await createSeries(db, { supplierId, prefix: `${brand}/2728/`, fyCode: "2728", maxNumber: 900_000 });
    const old = await issue(db, supplierId, brand);
    const n1 = await issue(db, supplierId, brand, { fy: FY_NEXT });
    const n2 = await issue(db, supplierId, brand, { fy: FY_NEXT });
    expect(old.number).toBe(`${brand}/2627/00500`);
    expect([n1.number, n2.number]).toEqual([`${brand}/2728/00001`, `${brand}/2728/00002`]);
    expect(n1.seriesId).toBe(pre.id);
    expect((await db.invoiceSeries.findMany({ where: { supplierId } })).length).toBe(2);
    // FY 2026-27 continues where it was.
    expect((await issue(db, supplierId, brand)).number).toBe(`${brand}/2627/00501`);
  });

  it("10a. credit notes number independently in their own series", async () => {
    const brand = uniqueBrand();
    const cnBrand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    const inv = await issue(db, supplierId, brand);
    const invoice = await db.invoice.findFirstOrThrow({ where: { seriesId: inv.seriesId } });
    const notes = await withTransaction(db, async (tx) => {
      const a = await allocateNumber(tx, supplierId, "CREDIT_NOTE", FY, cnBrand, { multiSeries: true });
      await insertCreditNote(tx, invoice.id, a);
      const b = await allocateNumber(tx, supplierId, "CREDIT_NOTE", FY, cnBrand, { multiSeries: true });
      await insertCreditNote(tx, invoice.id, b);
      return [a, b];
    });
    expect(notes.map((n) => n.number)).toEqual([`${cnBrand}/2627/00001`, `${cnBrand}/2627/00002`]);
    expect(notes[0]!.seriesId).not.toBe(inv.seriesId);
    expect((await issue(db, supplierId, brand)).number).toBe(`${brand}/2627/00002`);
  });

  it("10b. reserved numbers are skipped by app issuance, also across the 99999 -> 100000 boundary", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    const s = await createSeries(db, { supplierId, prefix: `${brand}/2627/`, fyCode: "2627", nextNumber: 99_998 });
    // Two adjacent reservations: 99999..100000 and 100001..100002.
    for (const [startNo, endNo] of [
      [99_999, 100_000],
      [100_001, 100_002],
    ] as const) {
      const r = await db.invoiceReservation.create({ data: { seriesId: s.id, startNo, endNo, purpose: "test", createdById: randomUUID() } });
      await db.reservedNumber.createMany({ data: range(startNo, endNo).map((seq) => ({ reservationId: r.id, seriesId: s.id, seq })) });
    }
    const a = await issue(db, supplierId, brand);
    const b = await issue(db, supplierId, brand);
    expect([a.number, b.number]).toEqual([`${brand}/2627/99998`, `${brand}/2627/100003`]);
    // An admin-issued invoice may use a reserved 6-digit number (event_id NULL), formatted in full.
    const adminInv = await insertInvoice(db, supplierId, { seriesId: s.id, seq: 100_000, number: `${brand}/2627/100000` }, null);
    expect(adminInv.number).toBe(`${brand}/2627/100000`);
    // ...and an app-issued invoice may not take a reserved number.
    expect(await rejection(insertInvoice(db, supplierId, { seriesId: s.id, seq: 99_999, number: `${brand}/2627/99999` }))).toMatch(/reserved number/);
  });

  it("10c. a reservation at the end of the range makes issuance exhaust instead of passing 999999", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    const s = await createSeries(db, { supplierId, prefix: `${brand}/2627/`, fyCode: "2627", nextNumber: 999_997 });
    const r = await db.invoiceReservation.create({
      data: { seriesId: s.id, startNo: 999_998, endNo: 999_999, purpose: "year end", createdById: randomUUID() },
    });
    await db.reservedNumber.createMany({ data: [999_998, 999_999].map((seq) => ({ reservationId: r.id, seriesId: s.id, seq })) });
    expect((await issue(db, supplierId, brand)).seq).toBe(999_997);
    await expect(issue(db, supplierId, brand)).rejects.toMatchObject({ code: "SERIES_EXHAUSTED" });
    expect((await db.invoiceSeries.findUniqueOrThrow({ where: { id: s.id } })).nextNumber).toBe(999_998); // rolled back
  });

  describe("multiple streams (INVOICE_MULTI_SERIES_ENABLED)", () => {
    async function twoStreams() {
      const brand = uniqueBrand();
      const supplierId = await seedSupplier(db);
      const prefix = `${brand}/2627/`;
      const s0 = await createSeries(db, { supplierId, prefix, fyCode: "2627", stream: 0, startNumber: 1, maxNumber: 499_999 });
      const s1 = await createSeries(db, { supplierId, prefix, fyCode: "2627", stream: 1, startNumber: 500_000, maxNumber: 999_999 });
      return { brand, supplierId, s0, s1 };
    }

    it("flag off: only the default stream is used even when other streams exist", async () => {
      const { brand, supplierId, s0, s1 } = await twoStreams();
      const results = await Promise.all(range(1, 20).map(() => issue(client(), supplierId, brand)));
      expect(new Set(results.map((r) => r.seriesId))).toEqual(new Set([s0.id]));
      expect((await db.invoiceSeries.findUniqueOrThrow({ where: { id: s1.id } })).nextNumber).toBe(500_000);
    });

    it("flag on: concurrent issuance spreads over streams; numbers unique, each stream gapless inside its own range", async () => {
      const { brand, supplierId, s0, s1 } = await twoStreams();
      const instances = [client(), client(), client(), client()];
      const results = await burst(instances, 40, 10, (c) => issue(c, supplierId, brand, { multiSeries: true }));
      expect(new Set(results.map((r) => r.number)).size).toBe(160);
      const rows0 = await db.invoice.findMany({ where: { seriesId: s0.id }, select: { seq: true } });
      const rows1 = await db.invoice.findMany({ where: { seriesId: s1.id }, select: { seq: true } });
      expect(rows0.length + rows1.length).toBe(160);
      expect(rows1.length).toBeGreaterThan(0); // the second stream really took load
      expect(seqsOf(rows0)).toEqual(range(1, rows0.length));
      expect(seqsOf(rows1)).toEqual(range(500_000, 500_000 + rows1.length - 1));
      for (const r of results) expect(r.number.length).toBeLessThanOrEqual(16);
    });

    it("flag on: an exhausted stream is skipped; when all are exhausted -> SERIES_EXHAUSTED", async () => {
      const brand = uniqueBrand();
      const supplierId = await seedSupplier(db);
      const prefix = `${brand}/2627/`;
      await createSeries(db, { supplierId, prefix, fyCode: "2627", stream: 0, startNumber: 1, nextNumber: 11, maxNumber: 10 });
      await createSeries(db, { supplierId, prefix, fyCode: "2627", stream: 1, startNumber: 11, maxNumber: 12 });
      const got = [await issue(db, supplierId, brand, { multiSeries: true }), await issue(db, supplierId, brand, { multiSeries: true })];
      expect(got.map((g) => g.number)).toEqual([`${prefix}00011`, `${prefix}00012`]);
      await expect(issue(db, supplierId, brand, { multiSeries: true })).rejects.toMatchObject({ code: "SERIES_EXHAUSTED" });
    });

    it("streams are never created automatically when any series exists for the FY", async () => {
      const brand = uniqueBrand();
      const supplierId = await seedSupplier(db);
      await createSeries(db, { supplierId, prefix: `${brand}/2627/`, fyCode: "2627", stream: 3, startNumber: 1, maxNumber: 5, nextNumber: 6 });
      await expect(issue(db, supplierId, brand, { multiSeries: true })).rejects.toMatchObject({ code: "SERIES_EXHAUSTED" });
      expect(await db.invoiceSeries.count({ where: { supplierId } })).toBe(1);
    });
  });

  it("a second supplier cannot open a counter on a prefix another supplier owns", async () => {
    const brand = uniqueBrand();
    const a = await seedSupplier(db);
    const b = await seedSupplier(db);
    await issue(db, a, brand);
    await expect(issue(db, b, brand)).rejects.toMatchObject({ code: "SERIES_CONFLICT" });
  });

  it("first-use race: concurrent first issues create exactly one default series and number 1..N", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    const results = await Promise.all(range(1, 20).map(() => issue(client(), supplierId, brand)));
    expect(seqsOf(results)).toEqual(range(1, 20));
    expect(await db.invoiceSeries.count({ where: { supplierId } })).toBe(1);
  });
});
