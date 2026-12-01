import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import { acceptEvent } from "../../src/modules/events/event.service";
import { deliverCallback } from "../../src/modules/callbacks/callback.service";
import { issueInvoiceForEvent } from "../../src/modules/invoices/invoice.service";
import { claimOutbox } from "../../src/modules/outbox/outbox.repository";
import { dispatchOnce } from "../../src/modules/outbox/outbox.dispatcher";
import { generateDocument } from "../../src/modules/pdf/pdf.service";
import type { DocumentStorage } from "../../src/modules/storage/storage.types";
import { recoverySweep } from "../../src/worker/schedulers/retry.scheduler";
import { clientVerifyCallback } from "../helpers/client-signing";
import { cipher, hasDb, invoiceRequest, policy, resetDb, seedIntegration, seedProduct, seedSupplier, testDb } from "../helpers/db";

const logger = pino({ level: "silent" });

describe.skipIf(!hasDb)("outbox dispatch, recovery, callbacks and documents (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  let integration: Awaited<ReturnType<typeof seedIntegration>>;

  beforeEach(async () => {
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    integration = await seedIntegration(db);
  });
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  const accept = (n: number) =>
    Promise.all(
      Array.from({ length: n }, () => {
        const p = invoiceRequest();
        return acceptEvent(db, {
          integrationId: integration.id,
          type: "INVOICE_REQUEST",
          idempotencyKey: `K-${p.source_transaction_id}`,
          sourceTransactionId: p.source_transaction_id,
          payload: p,
        });
      }),
    );

  it("concurrent dispatchers claim disjoint rows (SKIP LOCKED)", async () => {
    await accept(30);
    const [a, b, c] = await Promise.all([claimOutbox(db, "w1", 15, 60), claimOutbox(db, "w2", 15, 60), claimOutbox(db, "w3", 15, 60)]);
    const ids = [...a, ...b, ...c].map((r) => r.id);
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
  });

  it("an expired lease is reclaimable after a dispatcher crash", async () => {
    await accept(1);
    expect(await claimOutbox(db, "crashed", 10, 60)).toHaveLength(1);
    expect(await claimOutbox(db, "w2", 10, 60)).toHaveLength(0);
    await db.outbox.updateMany({ data: { claimedUntil: new Date(Date.now() - 1000) } });
    expect(await claimOutbox(db, "w2", 10, 60)).toHaveLength(1);
  });

  it("publishes with the outbox id as stable job id, marks dispatched, and backs off on failure", async () => {
    await accept(3);
    const published: Array<[string, string, object]> = [];
    let fail = true;
    const publisher = {
      publish: vi.fn(async (q: string, jobId: string, data: object) => {
        if (fail) {
          fail = false;
          throw new Error("redis down");
        }
        published.push([q, jobId, data]);
      }),
    };
    // First publish fails: that row and the rest of the batch are released with backoff
    // (Redis is presumed unavailable) instead of each waiting on a dead connection.
    await dispatchOnce({ db, publisher, logger, workerId: "w1" });
    expect(published).toHaveLength(0);
    let rows = await db.outbox.findMany();
    expect(rows.every((r) => r.status === "PENDING" && r.claimedUntil === null && r.availableAt.getTime() > Date.now())).toBe(true);
    expect(rows.filter((r) => r.lastError === "redis down")).toHaveLength(1);
    expect(rows.filter((r) => r.lastError === "skipped: redis down")).toHaveLength(2);

    // Redis is back and the backoff has elapsed: every row is published under its outbox id.
    await db.outbox.updateMany({ data: { availableAt: new Date(Date.now() - 1000) } });
    await dispatchOnce({ db, publisher, logger, workerId: "w1" });
    expect(published).toHaveLength(3);
    expect(published[0]![0]).toBe("sb-invoice");
    rows = await db.outbox.findMany();
    expect(rows.filter((r) => r.status === "DISPATCHED")).toHaveLength(3);
    for (const [, jobId] of published) expect(rows.some((r) => r.id === jobId)).toBe(true);
  });

  it("recovers work whose queue job was lost (Redis is not the source of truth)", async () => {
    const eventId = (await accept(1))[0]!.eventId;
    await db.outbox.updateMany({ data: { status: "DISPATCHED" } }); // published, then the job vanished
    const later = Date.now() + 31 * 60_000;
    expect((await recoverySweep({ db, logger }, later)).events).toBe(1);
    expect(await db.outbox.count({ where: { aggregateId: eventId, status: "PENDING" } })).toBe(1);
    expect((await recoverySweep({ db, logger }, later)).events).toBe(0); // already pending: not duplicated
  });

  describe("after an invoice is issued", () => {
    let invoiceId: string;
    beforeEach(async () => {
      const eventId = (await accept(1))[0]!.eventId;
      invoiceId = ((await issueInvoiceForEvent({ db, invoicePrefix: "TEST", creditNotePrefix: "TCN" }, eventId)) as { documentId: string }).documentId;
    });

    it("delivers a signed callback the app can verify, recording history", async () => {
      const cb = await db.callback.findFirstOrThrow();
      let captured: { body: string; headers: Record<string, string> } | undefined;
      const send = vi.fn(async (_u: URL, body: string, headers: Record<string, string>) => {
        captured = { body, headers };
        return 200;
      });
      expect(await deliverCallback({ db, cipher, policy, send }, cb.id, false)).toBe("DELIVERED");
      const event = clientVerifyCallback(integration.webhookSecret, captured!.body, captured!.headers["X-Timestamp"], captured!.headers["X-Signature"]);
      expect(event).toMatchObject({ event_id: cb.eventId, event: "invoice.generated" });
      expect((await db.callback.findUniqueOrThrow({ where: { id: cb.id } })).status).toBe("DELIVERED");
      expect(await db.callbackAttempt.count({ where: { callbackId: cb.id } })).toBe(1);
      expect(await deliverCallback({ db, cipher, policy, send }, cb.id, false)).toBe("SKIPPED");
    });

    it("retries on non-2xx with the same event_id and fails after the last attempt, never touching the invoice", async () => {
      const cb = await db.callback.findFirstOrThrow();
      const bodies: string[] = [];
      const send = vi.fn(async (_u: URL, body: string) => {
        bodies.push(body);
        return 503;
      });
      expect(await deliverCallback({ db, cipher, policy, send }, cb.id, false)).toBe("RETRY");
      expect(await deliverCallback({ db, cipher, policy, send }, cb.id, true)).toBe("FAILED");
      expect(bodies[0]).toBe(bodies[1]);
      expect(await db.callbackAttempt.count({ where: { callbackId: cb.id } })).toBe(2);
      expect(await db.invoice.count()).toBe(1);
      expect((await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).status).toBe("ISSUED");
    });

    it("renders from snapshots, stores write-once, records the hash and queues document callback", async () => {
      const put = vi.fn(async (key: string, _b: Buffer, sha256: string) => ({ key, sha256, created: true, verification: "UPLOADED" as const }));
      const storage: DocumentStorage = { putPdfOnce: put, presignedGetUrl: vi.fn() };
      const renderer = { render: vi.fn(async (html: string) => Buffer.from(`%PDF-fake ${html.length}`)), close: vi.fn() };
      expect(await generateDocument({ db, renderer, storage, appEnv: "test" }, invoiceId)).toBe("GENERATED");
      expect(put.mock.calls[0]![0]).toBe("test/invoices/2627/TEST-2627-00001.pdf");
      const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      expect(inv.documentStatus).toBe("GENERATED");
      expect(inv.pdfSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(await db.callback.count({ where: { eventName: "invoice.document.generated" } })).toBe(1);
      expect(await generateDocument({ db, renderer, storage, appEnv: "test" }, invoiceId)).toBe("ALREADY_DONE");
      expect(renderer.render).toHaveBeenCalledTimes(1);
    });

    it("a PDF failure leaves the invoice issued and numbering untouched", async () => {
      const storage: DocumentStorage = { putPdfOnce: vi.fn(), presignedGetUrl: vi.fn() };
      const renderer = {
        render: vi.fn(async () => {
          throw new Error("chrome crashed");
        }),
        close: vi.fn(),
      };
      await expect(generateDocument({ db, renderer, storage, appEnv: "test" }, invoiceId)).rejects.toThrow("chrome crashed");
      const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      expect([inv.status, inv.documentStatus, inv.number]).toEqual(["ISSUED", "PENDING", "TEST/2627/00001"]);
      expect((await db.invoiceSeries.findFirstOrThrow()).nextNumber).toBe(2);
    });
  });
});
