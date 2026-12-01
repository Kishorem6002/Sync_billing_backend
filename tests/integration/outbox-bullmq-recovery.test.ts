import { Worker } from "bullmq";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BullJobPublisher } from "../../src/infrastructure/queues/queue.producer";
import { closeQueues, createQueues, type QueueRegistry } from "../../src/infrastructure/queues/queue.registry";
import { QUEUE_NAMES } from "../../src/infrastructure/queues/queue.types";
import { createRedis } from "../../src/infrastructure/redis/redis";
import { redisKeys } from "../../src/infrastructure/redis/redis-keys";
import { acceptEvent } from "../../src/modules/events/event.service";
import { issueInvoiceForEvent } from "../../src/modules/invoices/invoice.service";
import { claimOutbox } from "../../src/modules/outbox/outbox.repository";
import { dispatchOnce } from "../../src/modules/outbox/outbox.dispatcher";
import { requeue } from "../../src/modules/outbox/outbox.service";
import { invoiceProcessor } from "../../src/worker/processors/invoice.processor";
import { recoverySweep, STUCK_DOCUMENT_MS } from "../../src/worker/schedulers/retry.scheduler";
import { hasDb, invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier, testDb } from "../helpers/db";

const logger = pino({ level: "silent" });
const redisUrl = process.env["TEST_REDIS_URL"];
const issuance = (db: ReturnType<typeof testDb>) => ({ db, invoicePrefix: "TEST", creditNotePrefix: "TCN" });

async function until(cond: () => Promise<boolean>, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("condition not met in time");
}

/** REAL PostgreSQL + REAL Redis/BullMQ. */
describe.skipIf(!hasDb || !redisUrl)("outbox -> BullMQ delivery guarantees (PostgreSQL + Redis)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  let bull: ReturnType<typeof createRedis>;
  let queues: QueueRegistry;
  let integrationId: string;
  const workers: Worker[] = [];

  beforeAll(() => {
    bull = createRedis(redisUrl!, { forBullWorker: true, name: "test-bull" });
    queues = createQueues(bull);
  });
  afterAll(async () => {
    await Promise.all(workers.map((w) => w.close()));
    if (queues) {
      for (const q of Object.values(queues)) await q.obliterate({ force: true }).catch(() => undefined);
      await closeQueues(queues);
    }
    bull?.disconnect();
    if (hasDb) await db.$disconnect();
  });

  beforeEach(async () => {
    await Promise.all(workers.splice(0).map((w) => w.close()));
    for (const q of Object.values(queues)) await q.obliterate({ force: true });
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    integrationId = (await seedIntegration(db)).id;
  });

  const accept = async () => {
    const p = invoiceRequest();
    return (await acceptEvent(db, { integrationId, type: "INVOICE_REQUEST", idempotencyKey: `K-${p.source_transaction_id}`, sourceTransactionId: p.source_transaction_id, payload: p }))
      .eventId;
  };
  const startInvoiceWorkers = (n: number, concurrency = 4) => {
    for (let i = 0; i < n; i++) {
      workers.push(
        new Worker(QUEUE_NAMES.invoice, invoiceProcessor({ db, logger, issuance: issuance(db) }), {
          connection: createRedis(redisUrl!, { forBullWorker: true, name: `test-w${i}` }),
          prefix: redisKeys.bullPrefix(),
          concurrency,
        }),
      );
    }
  };

  it("crash after enqueue but before marking dispatched: the lease expires, the row is re-published under the same jobId, one job runs", async () => {
    const eventId = await accept();
    const publisher = new BullJobPublisher(queues);
    // Dispatcher A claims and publishes, then "crashes" before markDispatched.
    const [row] = await claimOutbox(db, "dispatcher-A", 10, 60);
    await publisher.publish(QUEUE_NAMES.invoice, row!.id, { eventId });
    await db.outbox.updateMany({ data: { claimedUntil: new Date(Date.now() - 1000) } }); // lease expires
    // Dispatcher B takes over and publishes the same row again.
    expect(await dispatchOnce({ db, publisher, logger, workerId: "dispatcher-B" })).toBe(1);
    expect((await db.outbox.findUniqueOrThrow({ where: { id: row!.id } })).status).toBe("DISPATCHED");
    const counts = await queues[QUEUE_NAMES.invoice].getJobCounts("waiting", "active", "delayed", "completed");
    expect((counts.waiting ?? 0) + (counts.active ?? 0) + (counts.delayed ?? 0) + (counts.completed ?? 0)).toBe(1); // BullMQ de-duplicated the jobId

    startInvoiceWorkers(2);
    await until(async () => (await db.integrationEvent.findUniqueOrThrow({ where: { id: eventId } })).status === "COMPLETED");
    expect(await db.invoice.count()).toBe(1);
  });

  it("duplicate jobs with different ids (recovery re-publication) across multiple workers issue exactly one invoice, one PDF job and one callback", async () => {
    const eventId = await accept();
    const publisher = new BullJobPublisher(queues);
    // Same logical event published three times under different outbox ids (e.g. sweep after Redis loss).
    await dispatchOnce({ db, publisher, logger, workerId: "d1" });
    for (let i = 0; i < 2; i++) {
      await db.outbox.create({ data: { kind: "PROCESS_EVENT", aggregateId: eventId } });
      await dispatchOnce({ db, publisher, logger, workerId: `d${i + 2}` });
    }
    expect(await queues[QUEUE_NAMES.invoice].count()).toBe(3);
    startInvoiceWorkers(3, 8);
    await until(async () => (await queues[QUEUE_NAMES.invoice].getJobCounts("completed")).completed === 3);
    expect(await db.invoice.count()).toBe(1);
    expect(await db.outbox.count({ where: { kind: "RENDER_PDF" } })).toBe(1);
    expect(await db.callback.count({ where: { eventName: "invoice.generated" } })).toBe(1);
    expect((await db.invoiceSeries.findFirstOrThrow()).nextNumber).toBe(2);
  });

  it("Redis data loss after dispatch: the recovery sweep re-publishes from PostgreSQL and the event is processed once", async () => {
    const eventId = await accept();
    const publisher = new BullJobPublisher(queues);
    await dispatchOnce({ db, publisher, logger, workerId: "d1" });
    await queues[QUEUE_NAMES.invoice].obliterate({ force: true }); // queued job lost
    expect((await recoverySweep({ db, logger }, Date.now() + 31 * 60_000)).events).toBe(1);
    await dispatchOnce({ db, publisher, logger, workerId: "d1" });
    startInvoiceWorkers(1);
    await until(async () => (await db.integrationEvent.findUniqueOrThrow({ where: { id: eventId } })).status === "COMPLETED");
    expect(await db.invoice.count()).toBe(1);
  });

  it("a hung Redis publish is abandoned after the publish timeout and the batch is released for retry", async () => {
    await accept();
    await accept();
    const hung = { publish: () => new Promise<void>(() => undefined) };
    const started = Date.now();
    await dispatchOnce({ db, publisher: hung, logger, workerId: "d1", publishTimeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(3_000);
    const rows = await db.outbox.findMany();
    expect(rows.every((r) => r.status === "PENDING" && r.claimedUntil === null && r.lastError !== null)).toBe(true);
  });
});

describe.skipIf(!hasDb)("recovery sweep does not amplify work (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  it("a document queued behind a backlog is re-published at most once per threshold, even with concurrent sweeps", async () => {
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    const { id: integrationId } = await seedIntegration(db);
    const p = invoiceRequest();
    const { eventId } = await acceptEvent(db, { integrationId, type: "INVOICE_REQUEST", idempotencyKey: `K-${p.source_transaction_id}`, sourceTransactionId: p.source_transaction_id, payload: p });
    // Issued two hours ago; its PDF job has been waiting in a long queue since then.
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    const { documentId } = (await issueInvoiceForEvent(issuance(db), eventId, twoHoursAgo)) as { documentId: string };
    await db.outbox.updateMany({ data: { status: "DISPATCHED", createdAt: twoHoursAgo } });

    // Five worker replicas sweep at the same moment: exactly one re-publication.
    const results = await Promise.all(Array.from({ length: 5 }, () => recoverySweep({ db, logger })));
    expect(results.reduce((n, r) => n + (r.documents ?? 0), 0)).toBe(1);
    await db.outbox.updateMany({ where: { status: "PENDING" }, data: { status: "DISPATCHED" } });

    // Previously the next sweeps (every minute) each added another job while the backlog lasted.
    for (let m = 0; m < 5; m++) expect((await recoverySweep({ db, logger })).documents).toBe(0);

    // One full threshold after the re-publication, it may be re-published again (still stuck).
    await db.outbox.updateMany({ where: { aggregateId: documentId }, data: { createdAt: new Date(Date.now() - STUCK_DOCUMENT_MS - 1000) } });
    expect((await recoverySweep({ db, logger })).documents).toBe(1);
    expect(await db.outbox.count({ where: { aggregateId: documentId, kind: "RENDER_PDF" } })).toBe(3);
    expect(await requeue(db, "RENDER_PDF", documentId, STUCK_DOCUMENT_MS)).toBe(false); // pending row exists
  });
});
