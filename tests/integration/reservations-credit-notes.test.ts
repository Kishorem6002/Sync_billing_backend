import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { acceptEvent } from "../../src/modules/events/event.service";
import { seriesRegister } from "../../src/modules/invoice-series/series.service";
import { createReservation, voidExpiredReservations, voidReservedNumbers } from "../../src/modules/invoice-series/reservation.service";
import { issueAdminCreditNote, issueCreditNoteForEvent } from "../../src/modules/invoices/credit-note.service";
import { issueInvoiceForEvent, issueReservedInvoice, type IssuanceDeps } from "../../src/modules/invoices/invoice.service";
import { hasDb, invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier, systemActor, testDb } from "../helpers/db";

describe.skipIf(!hasDb)("reservations, register and credit notes (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  const deps: IssuanceDeps = { db, invoicePrefix: "TEST", creditNotePrefix: "TCN" };
  const now = new Date("2026-12-01T06:00:00Z");
  let integrationId: string;

  beforeEach(async () => {
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    integrationId = (await seedIntegration(db)).id;
  });
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  const issue = async (p = invoiceRequest()) => {
    const { eventId } = await acceptEvent(db, {
      integrationId,
      type: "INVOICE_REQUEST",
      idempotencyKey: `K-${p.source_transaction_id}`,
      sourceTransactionId: p.source_transaction_id,
      payload: p,
    });
    return { out: await issueInvoiceForEvent(deps, eventId, now), p };
  };
  const reserve = (startNo: number, endNo: number, purpose = "Website project invoices") =>
    createReservation(db, systemActor, "TEST", { fyCode: "2627", startNo, endNo, purpose }, now);

  describe("reservations", () => {
    it("apps skip reserved numbers (the 00043-00045 example)", async () => {
      for (let i = 0; i < 2; i++) await issue(); // 1, 2
      await reserve(3, 5);
      const { out } = await issue();
      expect(out).toMatchObject({ number: "TEST/2627/00006" });
    });

    it("rejects past numbers and overlapping ranges", async () => {
      await issue(); // next_number = 2
      await expect(reserve(1, 1)).rejects.toMatchObject({ code: "RESERVATION_NOT_FUTURE" });
      await reserve(10, 12);
      await expect(reserve(12, 14)).rejects.toMatchObject({ code: "RESERVATION_OVERLAP", status: 409 });
      await expect(reserve(5, 20)).rejects.toMatchObject({ code: "RESERVATION_OVERLAP" });
      await expect(reserve(13, 14)).resolves.toBeTruthy();
    });

    it("finance uses reserved numbers in order for their purpose, idempotently", async () => {
      const r = await reserve(3, 4);
      const input = { customer: invoiceRequest().customer, items: invoiceRequest().items };
      const a = await issueReservedInvoice(deps, systemActor, r.id, "ADMIN-REQ-0001", input, now);
      const again = await issueReservedInvoice(deps, systemActor, r.id, "ADMIN-REQ-0001", input, now);
      expect(a.number).toBe("TEST/2627/00003");
      expect(again).toMatchObject({ id: a.id, replayed: true });
      const b = await issueReservedInvoice(deps, systemActor, r.id, "ADMIN-REQ-0002", input, now);
      expect(b.number).toBe("TEST/2627/00004");
      await expect(issueReservedInvoice(deps, systemActor, r.id, "ADMIN-REQ-0003", input, now)).rejects.toMatchObject({ code: "NO_RESERVED_NUMBER" });
      expect((await db.invoiceReservation.findUniqueOrThrow({ where: { id: r.id } })).status).toBe("CLOSED");
    });

    it("voided numbers never return to apps and appear in the register", async () => {
      await issue(); // 1
      const r = await reserve(2, 3);
      await voidReservedNumbers(db, systemActor, r.id, { note: "Not needed" });
      const { out } = await issue();
      expect(out).toMatchObject({ number: "TEST/2627/00004" });
      const series = await db.invoiceSeries.findFirstOrThrow({ where: { documentType: "INVOICE" } });
      const reg = await seriesRegister(db, series.id, 0, 100);
      expect(reg.entries.map((e) => `${e.seq}:${e.kind}`)).toEqual(["1:INVOICE", "2:VOIDED", "3:VOIDED", "4:INVOICE"]);
      expect(reg.entries.some((e) => e.kind === "UNACCOUNTED")).toBe(false);
    });

    it("auto-voids reserved numbers once their financial year has ended (ASSUMED B-06)", async () => {
      const r = await reserve(5, 6);
      expect(await voidExpiredReservations(db, new Date("2027-04-02T00:00:00Z"))).toBe(2);
      const states = await db.reservedNumber.findMany({ where: { reservationId: r.id } });
      expect(states.every((s) => s.state === "VOIDED")).toBe(true);
      expect(await voidExpiredReservations(db, new Date("2027-04-03T00:00:00Z"))).toBe(0);
    });
  });

  describe("credit notes", () => {
    it("full cancellation keeps the invoice number, issues a CN in its own series and cancels the invoice", async () => {
      const { out } = await issue();
      const invoiceId = (out as { documentId: string }).documentId;
      const res = await issueAdminCreditNote(deps, systemActor, invoiceId, "CANCEL-REQ-0001", { kind: "FULL", reason: "Customer cancelled" }, now);
      expect(res.creditNote.number).toBe("TCN/2627/00001");
      const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      expect(inv.status).toBe("CANCELLED");
      expect(inv.number).toBe("TEST/2627/00001");
      expect(inv.creditedAmount).toBe(inv.totalAmount);
      const cbs = (await db.callback.findMany({ orderBy: { createdAt: "asc" } })).map((c) => c.eventName);
      expect(cbs).toEqual(expect.arrayContaining(["credit_note.issued", "invoice.cancelled"]));
      // idempotent
      const again = await issueAdminCreditNote(deps, systemActor, invoiceId, "CANCEL-REQ-0001", { kind: "FULL", reason: "Customer cancelled" }, now);
      expect(again.replayed).toBe(true);
      expect(await db.creditNote.count()).toBe(1);
      await expect(issueAdminCreditNote(deps, systemActor, invoiceId, "CANCEL-REQ-0002", { kind: "FULL", reason: "again" }, now)).rejects.toMatchObject({
        code: "INVOICE_CANCELLED",
      });
    });

    it("partial credit, over-credit rejection, then the remainder closes to the paisa", async () => {
      const { out } = await issue();
      const invoiceId = (out as { documentId: string }).documentId;
      const part = await issueAdminCreditNote(
        deps,
        systemActor,
        invoiceId,
        "PART-REQ-0001",
        { kind: "PARTIAL", reason: "Pro-rata", lines: [{ line_no: 1, taxable_value: "333.33" }] },
        now,
      );
      const cn = await db.creditNote.findUniqueOrThrow({ where: { id: part.creditNote.id } });
      expect([cn.taxableValue, cn.cgstAmount, cn.sgstAmount]).toEqual([33333n, 3000n, 3000n]);
      await expect(
        issueAdminCreditNote(
          deps,
          systemActor,
          invoiceId,
          "PART-REQ-0002",
          { kind: "PARTIAL", reason: "too much", lines: [{ line_no: 1, taxable_value: "666.68" }] },
          now,
        ),
      ).rejects.toMatchObject({ code: "CREDIT_EXCEEDS_INVOICE" });
      await issueAdminCreditNote(deps, systemActor, invoiceId, "PART-REQ-0003", { kind: "FULL", reason: "rest" }, now);
      const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      expect(inv.creditedAmount).toBe(118000n);
      expect(inv.status).toBe("CANCELLED");
    });

    it("refund forwarded by an app issues a credit note via the event pipeline", async () => {
      const { p } = await issue();
      const refund = {
        source_refund_id: "rfnd_001",
        original_source_transaction_id: p.source_transaction_id,
        kind: "FULL" as const,
        reason: "Refund processed",
        refund: { reference: "rfnd_001", amount: "1180.00", processed_at: "2026-12-02T10:00:00.000Z" },
      };
      const { eventId } = await acceptEvent(db, {
        integrationId,
        type: "CREDIT_NOTE_REQUEST",
        idempotencyKey: "EFIQ_ATS-rfnd_001",
        sourceTransactionId: refund.source_refund_id,
        payload: refund,
      });
      expect(await issueCreditNoteForEvent(deps, eventId, now)).toMatchObject({ kind: "ISSUED", number: "TCN/2627/00001" });
      expect(await issueCreditNoteForEvent(deps, eventId, now)).toEqual({ kind: "ALREADY_DONE" });
      expect(await db.creditNote.count()).toBe(1);
    });
  });
});
