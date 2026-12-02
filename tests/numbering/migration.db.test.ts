import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { withTransaction } from "../../src/infrastructure/database/transaction";
import { allocateNumber } from "../../src/modules/invoice-series/number-allocator.service";
import { parseFyCode } from "../../src/shared/utils/time";
import { client, closeClients, dbInfo, dbSkipReason, hasDb, insertInvoice } from "./helpers";

/**
 * 9. Historical preservation. Starts from the PRE-Phase-2 schema (every migration except
 * 20261207000000) with legacy data issued under the old rules, applies the new migration exactly
 * as written, and checks that nothing issued changed while the counter continues past 99999.
 */
describe.skipIf(!hasDb)(`upgrade of a database with issued numbers${hasDb ? "" : ` (NOT EXECUTED: ${dbSkipReason})`}`, () => {
  afterAll(closeClients);

  it("pre-checks refuse data the new rules would reject (nothing is changed)", async () => {
    const c = new pg.Client({ connectionString: dbInfo!.legacyUrl });
    await c.connect();
    try {
      await c.query("BEGIN");
      const sup = randomUUID();
      await c.query(
        `INSERT INTO "supplier" ("id","legal_name","gstin","state_code","address_line_1","city","state","postal_code","updated_at")
         VALUES ($1,'Bad','33BADXX1234F1ZB','33','x','x','x','600001',now())`,
        [sup],
      );
      // Legal under the old rules (pad 6 + 10-char prefix = 16), rejected by the new ones.
      await c.query(
        `INSERT INTO "invoice_series" ("id","supplier_id","document_type","fy_code","fy_start","fy_end","prefix","pad_width","max_number")
         VALUES ($1,$2,'INVOICE','2627','2026-04-01','2027-03-31','BADP/2627/',6,999999)`,
        [randomUUID(), sup],
      );
      await expect(c.query(dbInfo!.newMigrationSql)).rejects.toThrow(/SB_MIGRATION: a series has pad_width <> 5/);
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      await c.end();
    }
  });

  it("issued invoices, credit notes, counters and reservations are unchanged; the series is widened to 999999 and continues", async () => {
    const c = new pg.Client({ connectionString: dbInfo!.legacyUrl });
    await c.connect();
    const supplierId = randomUUID();
    const invSeries = randomUUID();
    const cnSeries = randomUUID();
    try {
      await c.query(
        `INSERT INTO "supplier" ("id","legal_name","gstin","state_code","address_line_1","city","state","postal_code","updated_at","is_default")
         VALUES ($1,'Legacy Supplier','33LEGAC1234F1ZL','33','1 Old Road','Chennai','Tamil Nadu','600001',now(),true)`,
        [supplierId],
      );
      // Legacy rows exactly as the old code created them: column defaults pad 5 / max 99999.
      await c.query(
        `INSERT INTO "invoice_series" ("id","supplier_id","document_type","fy_code","fy_start","fy_end","prefix")
         VALUES ($1,$2,'INVOICE','2627','2026-04-01','2027-03-31','EFIQ/2627/'),
                ($3,$2,'CREDIT_NOTE','2627','2026-04-01','2027-03-31','CN/2627/')`,
        [invSeries, supplierId, cnSeries],
      );
      for (let seq = 1; seq <= 42; seq++) {
        await c.query(
          `INSERT INTO "invoice" ("id","series_id","seq","number","supplier_id","event_id","invoice_date","payment_status","supply_type",
             "place_of_supply","taxable_value","cgst_amount","sgst_amount","igst_amount","total_amount","customer","supplier_snapshot","branding_snapshot")
           VALUES ($1,$2,$3,$4,$5,$6,'2026-12-01','PAID','INTRA_STATE','33',10000,900,900,0,11800,'{}','{}','{}')`,
          [randomUUID(), invSeries, seq, `EFIQ/2627/${String(seq).padStart(5, "0")}`, supplierId, randomUUID()],
        );
      }
      await c.query(`UPDATE "invoice_series" SET "next_number" = 43 WHERE "id" = $1`, [invSeries]);
      const firstInvoice = (await c.query(`SELECT "id" FROM "invoice" WHERE "series_id" = $1 AND "seq" = 1`, [invSeries])).rows[0].id as string;
      await c.query(
        `INSERT INTO "credit_note" ("id","series_id","seq","number","invoice_id","event_id","kind","reason","note_date","taxable_value","cgst_amount","sgst_amount","igst_amount","total_amount")
         VALUES ($1,$2,1,'CN/2627/00001',$3,$4,'PARTIAL','legacy','2026-12-01',100,9,9,0,118)`,
        [randomUUID(), cnSeries, firstInvoice, randomUUID()],
      );
      await c.query(`UPDATE "invoice_series" SET "next_number" = 2 WHERE "id" = $1`, [cnSeries]);
      const res = randomUUID();
      await c.query(`INSERT INTO "invoice_reservation" ("id","series_id","start_no","end_no","purpose","created_by_id") VALUES ($1,$2,44,45,'legacy',$3)`, [
        res,
        invSeries,
        randomUUID(),
      ]);
      await c.query(`INSERT INTO "reserved_number" ("id","reservation_id","series_id","seq") VALUES ($1,$2,$3,44),($4,$2,$3,45)`, [
        randomUUID(),
        res,
        invSeries,
        randomUUID(),
      ]);

      const snapshot = async () =>
        (
          await c.query(
            `SELECT 'I' AS k, "id"::text, "series_id"::text, "seq", "number" FROM "invoice"
             UNION ALL SELECT 'C', "id"::text, "series_id"::text, "seq", "number" FROM "credit_note"
             UNION ALL SELECT 'R', "id"::text, "series_id"::text, "seq", "state"::text FROM "reserved_number" ORDER BY 1, 2`,
          )
        ).rows;
      const before = await snapshot();

      await c.query(dbInfo!.newMigrationSql);

      expect(await snapshot()).toEqual(before); // nothing renumbered
      const series = (
        await c.query(`SELECT "id"::text, "prefix", "pad_width", "start_number", "next_number", "max_number", "stream" FROM "invoice_series" ORDER BY "prefix"`)
      ).rows;
      expect(series).toEqual([
        { id: cnSeries, prefix: "CN/2627/", pad_width: 5, start_number: 1, next_number: 2, max_number: 999_999, stream: 0 },
        { id: invSeries, prefix: "EFIQ/2627/", pad_width: 5, start_number: 1, next_number: 43, max_number: 999_999, stream: 0 },
      ]);
    } finally {
      await c.end();
    }

    // The upgraded database now issues with the new allocator: 43, skips reserved 44-45, then 46.
    const db = client(dbInfo!.legacyUrl);
    const FY = parseFyCode("2627");
    const issue = () =>
      withTransaction(db, async (tx) => {
        const a = await allocateNumber(tx, supplierId, "INVOICE", FY, "EFIQ");
        await insertInvoice(tx, supplierId, a);
        return a.number;
      });
    expect([await issue(), await issue()]).toEqual(["EFIQ/2627/00043", "EFIQ/2627/00046"]);
    // And past the old ceiling: move the counter forward (allowed: forward only) and cross it.
    await db.$executeRawUnsafe(`UPDATE "invoice_series" SET "next_number" = 99999 WHERE "id" = '${invSeries}'`);
    expect([await issue(), await issue()]).toEqual(["EFIQ/2627/99999", "EFIQ/2627/100000"]);
  });
});
