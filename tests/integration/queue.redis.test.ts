import { Queue, QueueEvents, Worker } from "bullmq";
import { afterAll, describe, expect, it } from "vitest";
import { createRedis, RedisKeyValueStore } from "../../src/infrastructure/redis/redis";
import { BullJobPublisher } from "../../src/infrastructure/queues/queue.producer";

const url = process.env["TEST_REDIS_URL"];

/** Needs a real Redis (CI service container). Skipped locally when TEST_REDIS_URL is unset. */
describe.skipIf(!url)("BullMQ and Redis primitives (real Redis)", () => {
  const conn = url ? createRedis(url, { forBullWorker: true }) : (undefined as never);
  const prefix = `sbtest${Date.now()}`;

  afterAll(async () => {
    if (url) conn.disconnect();
  });

  it("re-publishing the same jobId is de-duplicated and the job runs once", async () => {
    const name = "dedupe";
    const queue = new Queue(name, { connection: conn, prefix });
    const events = new QueueEvents(name, { connection: createRedis(url!, { forBullWorker: true }), prefix });
    const publisher = new BullJobPublisher({ "sb-invoice": queue, "sb-pdf": queue, "sb-callback": queue });
    let runs = 0;
    const worker = new Worker(name, async () => void runs++, { connection: conn, prefix, concurrency: 4 });
    const jobId = "6c0f1f9e-1e57-4f7e-9b0e-2f7a3c1d2e3f";
    await publisher.publish("sb-invoice", jobId, { eventId: "x" });
    await publisher.publish("sb-invoice", jobId, { eventId: "x" });
    const job = await queue.getJob(jobId);
    await job!.waitUntilFinished(events, 10_000);
    await publisher.publish("sb-invoice", jobId, { eventId: "x" }); // retained completed job: still de-duplicated
    await new Promise((r) => setTimeout(r, 300));
    expect(runs).toBe(1);
    await worker.close();
    await events.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it("nonce SET NX and fixed-window counters behave atomically", async () => {
    const kv = new RedisKeyValueStore(createRedis(url!));
    const key = `${prefix}:nonce:k:n`;
    const results = await Promise.all(Array.from({ length: 20 }, () => kv.setIfAbsent(key, 30)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const counts = await Promise.all(Array.from({ length: 10 }, () => kv.incrementWindow(`${prefix}:rl`, 30)));
    expect(counts.sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
  });
});
