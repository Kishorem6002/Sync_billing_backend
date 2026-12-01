import pino from "pino";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app";
import { MemoryKeyValueStore } from "../../src/infrastructure/redis/redis";
import { regenerateDocument, replayCallback, replayEvent } from "../../src/modules/admin/admin.service";
import { createReservation, voidReservedNumbers } from "../../src/modules/invoice-series/reservation.service";
import { issueAdminCreditNote, issueCreditNoteForEvent } from "../../src/modules/invoices/credit-note.service";
import { failEvent, issueInvoiceForEvent, issueReservedInvoice } from "../../src/modules/invoices/invoice.service";
import { loadEnv } from "../../src/shared/config/env";
import { clientSignRequest } from "../helpers/client-signing";
import { cipher, hasDb, invoiceRequest, policy, resetDb, seedIntegration, seedProduct, seedSupplier, testDb } from "../helpers/db";

/**
 * Audit completeness, not just append-only enforcement: every financial and administrative
 * operation leaves one audit row naming actor, action, target, metadata and correlation id,
 * written in the same transaction as the change (REAL PostgreSQL + the real Express app).
 */
describe.skipIf(!hasDb)("audit completeness (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  const issuance = { db, invoicePrefix: "TEST", creditNotePrefix: "TCN" };
  const actor = { adminId: "00000000-0000-4000-8000-0000000000aa", requestId: "req-admin-0001", ip: "203.0.113.7" };
  let integ: Awaited<ReturnType<typeof seedIntegration>>;

  beforeEach(async () => {
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    integ = await seedIntegration(db);
  });
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  const app = () =>
    createApp({
      env: loadEnv({ ...process.env }),
      db,
      kv: new MemoryKeyValueStore(),
      cipher,
      logger: pino({ level: "silent" }),
      storage: { putPdfOnce: vi.fn(), presignedGetUrl: vi.fn() },
      callbackPolicy: policy,
    });
  const submitViaHttp = async (requestId: string, body = invoiceRequest(), path = "/api/v1/integrations/invoices") => {
    const raw = JSON.stringify(body);
    const res = await request(app())
      .post(path)
      .set(clientSignRequest({ keyId: integ.keyId, secret: integ.apiSecret }, "POST", path, raw))
      .set("Content-Type", "application/json")
      .set("Idempotency-Key", `K-${body.source_transaction_id}`)
      .set("X-Request-Id", requestId)
      .send(raw);
    expect(res.status).toBe(202);
    return res.body.event_id as string;
  };
  const one = async (action: string, entityId: string) => {
    const rows = await db.auditLog.findMany({ where: { action, entityId } });
    expect(rows, `${action} for ${entityId}`).toHaveLength(1);
    return rows[0]!;
  };

  it("system issuance is audited once with the originating HTTP request id, invoice number and event", async () => {
    const eventId = await submitViaHttp("req-int-0001");
    const out = (await issueInvoiceForEvent(issuance, eventId)) as { documentId: string; number: string };
    await issueInvoiceForEvent(issuance, eventId); // duplicate delivery adds nothing
    const row = await one("INVOICE_ISSUED", out.documentId);
    expect(row).toMatchObject({ actorType: "SYSTEM", entityType: "invoice", requestId: "req-int-0001" });
    expect(row.details).toMatchObject({ number: out.number, eventId, integration: "EFIQ_ATS", total: "118000" });
    expect(row.createdAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("a failed event is audited with its error code and correlation id, atomically with the invoice.failed callback", async () => {
    const eventId = await submitViaHttp("req-int-0002");
    await failEvent(db, eventId, "PRODUCT_NOT_CONFIGURED", "missing product");
    const row = await one("EVENT_FAILED", eventId);
    expect(row).toMatchObject({ actorType: "SYSTEM", requestId: "req-int-0002", details: { code: "PRODUCT_NOT_CONFIGURED" } });
    expect(await db.callback.count({ where: { eventName: "invoice.failed" } })).toBe(1);
  });

  it("refunds forwarded by an app are audited as CREDIT_NOTE_ISSUED with the refund request id", async () => {
    const invoiceBody = invoiceRequest();
    const invoiceEvent = await submitViaHttp("req-int-0003", invoiceBody);
    await issueInvoiceForEvent(issuance, invoiceEvent);
    const cnBody = {
      source_refund_id: `refund_${invoiceBody.source_transaction_id}`,
      original_source_transaction_id: invoiceBody.source_transaction_id,
      kind: "FULL",
      reason: "customer refund",
      refund: { reference: "rf_1", amount: "1180.00", processed_at: "2026-12-02T10:00:00.000Z" },
    };
    const raw = JSON.stringify(cnBody);
    const res = await request(app())
      .post("/api/v1/integrations/credit-notes")
      .set(clientSignRequest({ keyId: integ.keyId, secret: integ.apiSecret }, "POST", "/api/v1/integrations/credit-notes", raw))
      .set("Content-Type", "application/json")
      .set("Idempotency-Key", `K-${cnBody.source_refund_id}`)
      .set("X-Request-Id", "req-int-0004")
      .send(raw);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const out = (await issueCreditNoteForEvent(issuance, res.body.event_id)) as { documentId: string };
    expect(await one("CREDIT_NOTE_ISSUED", out.documentId)).toMatchObject({ actorType: "SYSTEM", requestId: "req-int-0004" });
  });

  it("every admin financial operation records ADMIN actor, target, request id, client IP and its reason/details", async () => {
    const e1 = await submitViaHttp("req-int-0005");
    const inv = (await issueInvoiceForEvent(issuance, e1)) as { documentId: string };

    const cn = await issueAdminCreditNote(issuance, actor, inv.documentId, "ADMIN-CN-0001", { kind: "FULL", reason: "duplicate charge" });
    expect(await one("INVOICE_CANCELLED", cn.creditNote.id)).toMatchObject({
      actorType: "ADMIN",
      actorId: actor.adminId,
      requestId: actor.requestId,
      ip: actor.ip,
      details: { reason: "duplicate charge" },
    });

    const r = await createReservation(db, actor, "TEST", { startNo: 10, endNo: 12, purpose: "manual B2B invoices" });
    expect((await one("RESERVATION_CREATED", r.id)).details).toMatchObject({ startNo: 10, endNo: 12, purpose: "manual B2B invoices" });
    const used = await issueReservedInvoice(issuance, actor, r.id, "ADMIN-RES-0001", {
      customer: invoiceRequest().customer,
      items: [{ product_code: "ATS_PRO", name: "Manual", quantity: "1", unit_price: "100.00" }],
    });
    expect((await one("RESERVED_NUMBER_USED", used.id)).details).toMatchObject({ number: used.number, reservationId: r.id });
    await voidReservedNumbers(db, actor, r.id, { seqs: [12], note: "not needed" });
    expect((await db.auditLog.findFirstOrThrow({ where: { action: "RESERVED_NUMBERS_VOIDED", entityId: r.id } })).details).toMatchObject({ seqs: [12] });

    const e2 = await submitViaHttp("req-int-0006");
    await failEvent(db, e2, "PRODUCT_NOT_CONFIGURED", "x");
    await replayEvent(db, actor, e2, "product added");
    expect((await one("EVENT_REPLAYED", e2)).details).toMatchObject({ reason: "product added" });

    const cb = await db.callback.findFirstOrThrow();
    await db.callback.update({ where: { id: cb.id }, data: { status: "FAILED" } });
    await replayCallback(db, actor, cb.id, "receiver fixed");
    expect((await one("CALLBACK_REPLAYED", cb.id)).actorId).toBe(actor.adminId);

    await db.invoice.update({ where: { id: inv.documentId }, data: { documentStatus: "FAILED" } });
    await regenerateDocument(db, actor, inv.documentId);
    expect((await one("DOCUMENT_REGENERATION_REQUESTED", inv.documentId)).requestId).toBe(actor.requestId);
  });

  it("a rejected admin operation leaves no audit row and no partial change (same transaction)", async () => {
    const e1 = await submitViaHttp("req-int-0007");
    await expect(replayEvent(db, actor, e1, "not failed")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.auditLog.count({ where: { action: "EVENT_REPLAYED" } })).toBe(0);
    expect(await db.outbox.count({ where: { aggregateId: e1 } })).toBe(1);
  });
});
