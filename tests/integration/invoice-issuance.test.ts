import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { replayEvent } from "../../src/modules/admin/admin.service";
import { acceptEvent } from "../../src/modules/events/event.service";
import { issueInvoiceForEvent, type IssuanceDeps } from "../../src/modules/invoices/invoice.service";
import { hasDb, invoiceRequest, KA_CUSTOMER_GSTIN, resetDb, seedIntegration, seedProduct, seedSupplier, systemActor, testDb } from "../helpers/db";

describe.skipIf(!hasDb)("invoice issuance and GST (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  const deps: IssuanceDeps = { db, invoicePrefix: "TEST", creditNotePrefix: "TCN" };
  let integrationId: string;
  const now = new Date("2026-12-01T06:00:00Z");

  beforeEach(async () => {
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    integrationId = (await seedIntegration(db)).id;
  });
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  const submit = async (p = invoiceRequest(), key = `K-${p.source_transaction_id}`) =>
    (await acceptEvent(db, { integrationId, type: "INVOICE_REQUEST", idempotencyKey: key, sourceTransactionId: p.source_transaction_id, payload: p })).eventId;

  it("issues an intra-state invoice with snapshots, completes the event and queues PDF + callback", async () => {
    const eventId = await submit();
    const out = await issueInvoiceForEvent(deps, eventId, now);
    expect(out).toMatchObject({ kind: "ISSUED", number: "TEST/2627/00001" });

    const inv = await db.invoice.findFirstOrThrow({ include: { lines: true } });
    expect(inv.supplyType).toBe("INTRA_STATE");
    expect([inv.taxableValue, inv.cgstAmount, inv.sgstAmount, inv.igstAmount, inv.totalAmount]).toEqual([100000n, 9000n, 9000n, 0n, 118000n]);
    expect(inv.lines[0]!.hsnSac).toBe("998314");
    expect((inv.supplierSnapshot as { gstin: string }).gstin).toBe("33AAACE1234F1ZD");
    expect(inv.brandingSnapshot as { integrationCode: string; accentColor: string }).toMatchObject({ integrationCode: "EFIQ_ATS", accentColor: "#0e9f6e" });
    expect(inv.documentStatus).toBe("PENDING");

    const event = await db.integrationEvent.findUniqueOrThrow({ where: { id: eventId } });
    expect(event.status).toBe("COMPLETED");
    expect(event.invoiceId).toBe(inv.id);

    const kinds = (await db.outbox.findMany({ where: { kind: { not: "PROCESS_EVENT" } } })).map((o) => o.kind).sort();
    expect(kinds).toEqual(["RENDER_PDF", "SEND_CALLBACK"]);
    const cb = await db.callback.findFirstOrThrow();
    expect(cb.eventName).toBe("invoice.generated");
    expect(cb.payload).toMatchObject({ invoice_number: "TEST/2627/00001", invoice_status: "ISSUED" });
  });

  it("issues an inter-state B2B invoice with IGST", async () => {
    const p = invoiceRequest({ stateCode: "29" });
    p.customer.gstin = KA_CUSTOMER_GSTIN;
    await issueInvoiceForEvent(deps, await submit(p), now);
    const inv = await db.invoice.findFirstOrThrow();
    expect(inv.supplyType).toBe("INTER_STATE");
    expect([inv.cgstAmount, inv.sgstAmount, inv.igstAmount]).toEqual([0n, 0n, 18000n]);
    expect(inv.placeOfSupply).toBe("29");
  });

  it("is idempotent: processing the same event again never issues a second invoice", async () => {
    const eventId = await submit();
    await issueInvoiceForEvent(deps, eventId, now);
    expect(await issueInvoiceForEvent(deps, eventId, now)).toEqual({ kind: "ALREADY_DONE" });
    expect(await db.invoice.count()).toBe(1);
    expect((await db.invoiceSeries.findFirstOrThrow()).nextNumber).toBe(2);
  });

  it("fails permanently (no number consumed) when the product is not configured, then succeeds on replay", async () => {
    const p = invoiceRequest({ items: [{ product_code: "NEW_PLAN", name: "New", quantity: "1", unit_price: "500.00" }] });
    const eventId = await submit(p);
    expect(await issueInvoiceForEvent(deps, eventId, now)).toEqual({ kind: "FAILED", code: "PRODUCT_NOT_CONFIGURED" });
    expect(await db.invoice.count()).toBe(0);
    expect((await db.callback.findFirstOrThrow()).eventName).toBe("invoice.failed");
    expect(await db.invoiceSeries.count()).toBe(0);

    await seedProduct(db, "NEW_PLAN", 1800);
    await replayEvent(db, systemActor, eventId, "product configured");
    expect(await issueInvoiceForEvent(deps, eventId, now)).toMatchObject({ kind: "ISSUED", number: "TEST/2627/00001" });
  });

  it("rejects when payment.amount differs from the computed total", async () => {
    const p = invoiceRequest();
    p.payment.amount = "1000.00"; // tax-exclusive by mistake; total is 1180.00
    expect(await issueInvoiceForEvent(deps, await submit(p), now)).toEqual({ kind: "FAILED", code: "AMOUNT_MISMATCH" });
    const ok = invoiceRequest();
    ok.payment.amount = "1180.00";
    expect(await issueInvoiceForEvent(deps, await submit(ok), now)).toMatchObject({ kind: "ISSUED" });
  });

  it("starts a new series at 00001 on 1 April (IST)", async () => {
    await issueInvoiceForEvent(deps, await submit(), new Date("2027-03-31T18:29:00Z"));
    await issueInvoiceForEvent(deps, await submit(), new Date("2027-03-31T18:31:00Z"));
    const numbers = (await db.invoice.findMany({ orderBy: { issuedAt: "asc" } })).map((i) => i.number);
    expect(numbers).toEqual(["TEST/2627/00001", "TEST/2728/00001"]);
  });
});
