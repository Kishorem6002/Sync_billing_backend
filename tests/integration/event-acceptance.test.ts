import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { acceptEvent } from "../../src/modules/events/event.service";
import { hasDb, invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier, testDb } from "../helpers/db";

describe.skipIf(!hasDb)("event acceptance, idempotency and outbox atomicity (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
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

  const accept = (key: string, payload: ReturnType<typeof invoiceRequest>) =>
    acceptEvent(db, { integrationId, type: "INVOICE_REQUEST", idempotencyKey: key, sourceTransactionId: payload.source_transaction_id, payload });

  it("writes the event and its outbox row in one commit", async () => {
    const r = await accept("EFIQ_ATS-txn-0001", invoiceRequest());
    expect(r.created).toBe(true);
    const outbox = await db.outbox.findMany({ where: { aggregateId: r.eventId } });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.kind).toBe("PROCESS_EVENT");
  });

  it("same key + same payload returns the original event (key order irrelevant)", async () => {
    const p = invoiceRequest();
    const first = await accept("EFIQ_ATS-txn-0002", p);
    const reordered = JSON.parse(
      JSON.stringify({ payment: p.payment, items: p.items, transaction: p.transaction, customer: p.customer, source_transaction_id: p.source_transaction_id }),
    );
    const second = await accept("EFIQ_ATS-txn-0002", reordered);
    expect(second.eventId).toBe(first.eventId);
    expect(second.created).toBe(false);
    expect(await db.integrationEvent.count()).toBe(1);
    expect(await db.outbox.count()).toBe(1);
  });

  it("same key + changed payload is rejected with 409", async () => {
    const p = invoiceRequest();
    await accept("EFIQ_ATS-txn-0003", p);
    const changed = { ...p, items: [{ ...p.items[0]!, unit_price: "999.00" }] };
    await expect(accept("EFIQ_ATS-txn-0003", changed)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED", status: 409 });
  });

  it("a second key for the same source transaction is rejected (one invoice per sale)", async () => {
    const p = invoiceRequest();
    await accept("EFIQ_ATS-txn-0004", p);
    await expect(accept("EFIQ_ATS-txn-0004-retry", p)).rejects.toMatchObject({ code: "DUPLICATE_TRANSACTION", status: 409 });
  });

  it("idempotency is scoped per integration", async () => {
    const other = await seedIntegration(db, "REWARDS");
    const p = invoiceRequest();
    const a = await accept("SHARED-KEY-0001", p);
    const b = await acceptEvent(db, {
      integrationId: other.id,
      type: "INVOICE_REQUEST",
      idempotencyKey: "SHARED-KEY-0001",
      sourceTransactionId: p.source_transaction_id,
      payload: p,
    });
    expect(a.eventId).not.toBe(b.eventId);
  });

  it("concurrent identical requests create exactly one event and one outbox row", async () => {
    const p = invoiceRequest();
    const results = await Promise.all(Array.from({ length: 20 }, () => accept("EFIQ_ATS-txn-race", p)));
    expect(new Set(results.map((r) => r.eventId)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(await db.integrationEvent.count()).toBe(1);
    expect(await db.outbox.count()).toBe(1);
  });
});
