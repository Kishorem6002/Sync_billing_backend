import { Queue, Worker } from "bullmq";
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
    const publisher = new BullJobPublisher({ "sb-invoice": queue, "sb-pdf": queue, "sb-callback": queue });
    let runs = 0;
    const worker = new Worker(name, async () => void runs++, { connection: conn, prefix, concurrency: 4 });
    const jobId = "6c0f1f9e-1e57-4f7e-9b0e-2f7a3c1d2e3f";
    await publisher.publish("sb-invoice", jobId, { eventId: "x" });
    await publisher.publish("sb-invoice", jobId, { eventId: "x" });
    // Poll the job's state rather than job.waitUntilFinished(QueueEvents): QueueEvents can miss a
    // completion that happens between its connection becoming ready and its first XREAD from "$"
    // (observed: timeouts while the job was already "completed" with runs=1).
    const deadline = Date.now() + 10_000;
    while ((await queue.getJobState(jobId)) !== "completed") {
      if (Date.now() > deadline) throw new Error(`job not completed: ${await queue.getJobState(jobId)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    await publisher.publish("sb-invoice", jobId, { eventId: "x" }); // retained completed job: still de-duplicated
    await new Promise((r) => setTimeout(r, 300));
    expect(runs).toBe(1);
    expect(await queue.getJobState(jobId)).toBe("completed");
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it("nonce SET NX and fixed-window counters behave atomically", async () => {
    // Request-path clients run with enableOfflineQueue=false (fail fast), so a command sent while
    // the client is still connecting is rejected. Wait for "ready", as a running API would be.
    const client = createRedis(url!);
    if (client.status !== "ready") await new Promise((resolve, reject) => client.once("ready", resolve).once("error", reject));
    const kv = new RedisKeyValueStore(client);
    const key = `${prefix}:nonce:k:n`;
    const results = await Promise.all(Array.from({ length: 20 }, () => kv.setIfAbsent(key, 30)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const counts = await Promise.all(Array.from({ length: 10 }, () => kv.incrementWindow(`${prefix}:rl`, 30)));
    expect(counts.sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
    client.disconnect();
  });
});
