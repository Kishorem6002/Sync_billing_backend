import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acceptEvent } from "../../src/modules/events/event.service";
import { issueInvoiceForEvent } from "../../src/modules/invoices/invoice.service";
import { hasDb, invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier, testDb } from "../helpers/db";

describe.skipIf(!hasDb)("database-enforced immutability (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  let invoiceId: string;

  beforeAll(async () => {
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    const { id } = await seedIntegration(db);
    const p = invoiceRequest();
    const { eventId } = await acceptEvent(db, {
      integrationId: id,
      type: "INVOICE_REQUEST",
      idempotencyKey: "IMM-0000001",
      sourceTransactionId: p.source_transaction_id,
      payload: p,
    });
    invoiceId = ((await issueInvoiceForEvent({ db, invoicePrefix: "TEST", creditNotePrefix: "TCN" }, eventId)) as { documentId: string }).documentId;
  });
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  it("issued invoices cannot be deleted", async () => {
    await expect(db.$executeRawUnsafe(`DELETE FROM "invoice" WHERE "id" = '${invoiceId}'`)).rejects.toThrow(/SB_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`DELETE FROM "invoice_line"`)).rejects.toThrow(/SB_IMMUTABLE/);
  });

  it("issued invoices cannot be renumbered or have amounts/snapshots changed", async () => {
    await expect(db.$executeRawUnsafe(`UPDATE "invoice" SET "number" = 'X/1' WHERE "id" = '${invoiceId}'`)).rejects.toThrow(/SB_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`UPDATE "invoice" SET "seq" = 99 WHERE "id" = '${invoiceId}'`)).rejects.toThrow(/SB_IMMUTABLE/);
    await expect(
      db.$executeRawUnsafe(`UPDATE "invoice" SET "total_amount" = 1, "taxable_value" = 1, "cgst_amount" = 0, "sgst_amount" = 0 WHERE "id" = '${invoiceId}'`),
    ).rejects.toThrow(/SB_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`UPDATE "invoice" SET "customer" = '{}' WHERE "id" = '${invoiceId}'`)).rejects.toThrow(/SB_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`UPDATE "invoice_line" SET "name" = 'x'`)).rejects.toThrow(/SB_IMMUTABLE/);
  });

  it("the series counter never moves backwards, so numbers are never reused", async () => {
    await expect(db.$executeRawUnsafe(`UPDATE "invoice_series" SET "next_number" = 1`)).rejects.toThrow(/SB_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`UPDATE "invoice_series" SET "prefix" = 'EFIQ/2627/'`)).rejects.toThrow(/SB_IMMUTABLE/);
  });

  it("the audit log is append-only", async () => {
    await expect(db.$executeRawUnsafe(`UPDATE "audit_log" SET "action" = 'x'`)).rejects.toThrow(/SB_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`DELETE FROM "audit_log"`)).rejects.toThrow(/SB_IMMUTABLE/);
  });

  it("CHECK constraints reject inconsistent money and over-long numbers", async () => {
    await expect(db.$executeRawUnsafe(`UPDATE "invoice" SET "credited_amount" = "total_amount" + 1 WHERE "id" = '${invoiceId}'`)).rejects.toThrow();
    await expect(
      db.$executeRawUnsafe(
        `INSERT INTO "invoice_series" ("id","supplier_id","document_type","fy_code","fy_start","fy_end","prefix")
         SELECT gen_random_uuid(), "id", 'CREDIT_NOTE', '9900', '2099-04-01', '2100-03-31', 'TOOLONGPREFIX/9900/' FROM "supplier" LIMIT 1`,
      ),
    ).rejects.toThrow(/invoice_series_length_chk/);
  });

  it("cancelled invoices cannot be reinstated", async () => {
    await db.$executeRawUnsafe(`UPDATE "invoice" SET "status" = 'CANCELLED' WHERE "id" = '${invoiceId}'`);
    await expect(db.$executeRawUnsafe(`UPDATE "invoice" SET "status" = 'ISSUED' WHERE "id" = '${invoiceId}'`)).rejects.toThrow(/SB_IMMUTABLE/);
  });
});
