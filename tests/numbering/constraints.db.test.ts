import { afterAll, describe, expect, it } from "vitest";
import { client, closeClients, createSeries, dbSkipReason, hasDb, insertCreditNote, insertInvoice, rejection, seedSupplier, uniqueBrand } from "./helpers";

/** 11. Database-level enforcement: what the application promises, PostgreSQL also refuses. */
describe.skipIf(!hasDb)(`database uniqueness and numbering constraints${hasDb ? "" : ` (NOT EXECUTED: ${dbSkipReason})`}`, () => {
  const db = hasDb ? client() : (undefined as never);
  afterAll(closeClients);

  async function series(opts: { nextNumber?: number } = {}) {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    const s = await createSeries(db, { supplierId, prefix: `${brand}/2627/`, fyCode: "2627", ...opts });
    return { brand, supplierId, s, prefix: `${brand}/2627/` };
  }

  it("duplicate number and duplicate (series, seq) are rejected", async () => {
    const { supplierId, s, prefix } = await series();
    await insertInvoice(db, supplierId, { seriesId: s.id, seq: 1, number: `${prefix}00001` });
    expect(await rejection(insertInvoice(db, supplierId, { seriesId: s.id, seq: 1, number: `${prefix}00001` }))).toMatch(/Unique constraint|unique/i);
  });

  it("a number that does not match its series and sequence is rejected (no truncation, no short form)", async () => {
    const { supplierId, s, prefix } = await series();
    // lpad('100000', 5) would give '10000': the stored number must be the full value.
    expect(await rejection(insertInvoice(db, supplierId, { seriesId: s.id, seq: 100_000, number: `${prefix}10000` }))).toMatch(/does not match/);
    expect(await rejection(insertInvoice(db, supplierId, { seriesId: s.id, seq: 42, number: `${prefix}42` }))).toMatch(/does not match/);
    expect(await rejection(insertInvoice(db, supplierId, { seriesId: s.id, seq: 42, number: `${prefix}000042` }))).toMatch(/does not match/);
    expect((await insertInvoice(db, supplierId, { seriesId: s.id, seq: 100_000, number: `${prefix}100000` })).number).toBe(`${prefix}100000`);
  });

  it("6-digit maximum: series max above 999999, sequence 1000000, and numbers over 16 characters are rejected", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    expect(await rejection(createSeries(db, { supplierId, prefix: `${brand}/2627/`, fyCode: "2627", maxNumber: 1_000_000 }))).toMatch(
      /invoice_series_max_number_chk|invoice_series_length_chk/,
    );
    const { s, prefix } = await series();
    expect(await rejection(insertInvoice(db, supplierId, { seriesId: s.id, seq: 1_000_000, number: `${prefix}1000000` }))).toMatch(
      /invoice_seq_range_chk|invoice_number_length_chk|outside the series range/,
    );
  });

  it("16-character limit covers the LONGEST number a series can produce", async () => {
    const supplierId = await seedSupplier(db);
    // 11-character prefix: 5 digits fit (16), 6 digits would not.
    const brand5 = `${uniqueBrand()}Z`;
    await createSeries(db, { supplierId, prefix: `${brand5}/2627/`, fyCode: "2627", maxNumber: 99_999 });
    const other = await seedSupplier(db);
    const brand5b = `${uniqueBrand()}Y`;
    expect(await rejection(createSeries(db, { supplierId: other, prefix: `${brand5b}/2627/`, fyCode: "2627", maxNumber: 100_000 }))).toMatch(
      /invoice_series_length_chk/,
    );
  });

  it("pad width is fixed at 5 (minimum width), so 42 can only ever be 00042", async () => {
    const { s } = await series();
    expect(await rejection(db.$executeRawUnsafe(`UPDATE "invoice_series" SET "pad_width" = 6 WHERE "id" = '${s.id}'`))).toMatch(
      /invoice_series_pad_chk|identity cannot change/,
    );
  });

  it("counter never moves backwards, never passes max+1, maximum never shrinks, range start is frozen", async () => {
    const { s } = await series({ nextNumber: 50 });
    const run = (sql: string) => db.$executeRawUnsafe(sql.replaceAll(":id", `'${s.id}'`));
    expect(await rejection(run(`UPDATE "invoice_series" SET "next_number" = 10 WHERE "id" = :id`))).toMatch(/backwards/);
    expect(await rejection(run(`UPDATE "invoice_series" SET "next_number" = 1000001 WHERE "id" = :id`))).toMatch(/invoice_series_next_number_chk/);
    expect(await rejection(run(`UPDATE "invoice_series" SET "max_number" = 99999 WHERE "id" = :id`))).toMatch(/cannot be lowered/);
    expect(await rejection(run(`UPDATE "invoice_series" SET "start_number" = 2 WHERE "id" = :id`))).toMatch(/identity cannot change/);
    expect(await rejection(run(`UPDATE "invoice_series" SET "stream" = 1 WHERE "id" = :id`))).toMatch(/identity cannot change/);
  });

  it("streams of one prefix must have disjoint ranges; a prefix has a single owner; the prefix must carry its FY", async () => {
    const { supplierId, prefix } = await series(); // stream 0 covers 1..999999
    expect(await rejection(createSeries(db, { supplierId, prefix, fyCode: "2627", stream: 1, startNumber: 500_000 }))).toMatch(
      /invoice_series_prefix_range_no_overlap/,
    );
    const brand = uniqueBrand();
    const a = await seedSupplier(db);
    const b = await seedSupplier(db);
    await createSeries(db, { supplierId: a, prefix: `${brand}/2627/`, fyCode: "2627", maxNumber: 100 });
    expect(await rejection(createSeries(db, { supplierId: b, prefix: `${brand}/2627/`, fyCode: "2627", startNumber: 101, maxNumber: 200 }))).toMatch(
      /invoice_series_prefix_single_owner/,
    );
    expect(await rejection(createSeries(db, { supplierId: a, prefix: `${uniqueBrand()}/2728/`, fyCode: "2627", stream: 2 }))).toMatch(
      /invoice_series_prefix_fy_chk/,
    );
  });

  it("an invoice cannot use a credit-note series (and vice versa)", async () => {
    const brand = uniqueBrand();
    const supplierId = await seedSupplier(db);
    const cn = await createSeries(db, { supplierId, prefix: `${brand}/2627/`, fyCode: "2627", documentType: "CREDIT_NOTE" });
    expect(await rejection(insertInvoice(db, supplierId, { seriesId: cn.id, seq: 1, number: `${brand}/2627/00001` }))).toMatch(/wrong document type/);
    const { supplierId: sup2, s, prefix } = await series();
    const inv = await insertInvoice(db, sup2, { seriesId: s.id, seq: 1, number: `${prefix}00001` });
    expect(await rejection(insertCreditNote(db, inv.id, { seriesId: s.id, seq: 2, number: `${prefix}00002` }))).toMatch(/wrong document type/);
  });
});
