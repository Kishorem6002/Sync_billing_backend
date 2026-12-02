/**
 * API / database / BullMQ memory harness against REAL PostgreSQL and Redis (the dedicated test
 * instances in .env.test — never the shared development database).
 *
 *   node --expose-gc --import tsx scripts/memory/api-harness.ts --label baseline [--mixed-min 5]
 *
 * Phases: idle -> sequential signed POST /invoices -> concurrent (25/50/100) -> large payloads
 * (largest valid request, and oversized bodies that must be rejected) -> scrypt bursts ->
 * database-heavy issuance (issueInvoiceForEvent, as the worker runs it) -> paginated admin reads
 * -> outbox dispatch into BullMQ + draining by a no-op worker -> idle recovery.
 * --mixed-min N additionally runs the real worker process (src/worker/worker.ts, real Chrome,
 * filesystem storage) for N minutes under API load, sampling the worker's Node + Chrome memory.
 *
 * Refuses to run unless the benchmark guard (scripts/lib/benchmark-guard.ts) accepts the database
 * and Redis targets.
 * Writes docs/memory-remediation/data/api-<label>.json.
 */
// Must stay the first import: it snapshots the shell environment before any dotenv file is loaded.
import { guardBenchmark } from "../lib/benchmark-guard";
import "../../tests/setup-env";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Worker } from "bullmq";
import pino from "pino";
import { createApp } from "../../src/api/app";
import { createQueues, closeQueues } from "../../src/infrastructure/queues/queue.registry";
import { BullJobPublisher } from "../../src/infrastructure/queues/queue.producer";
import { QUEUE_NAMES } from "../../src/infrastructure/queues/queue.types";
import { createRedis, RedisKeyValueStore } from "../../src/infrastructure/redis/redis";
import { redisKeys } from "../../src/infrastructure/redis/redis-keys";
import { listInvoicesPage } from "../../src/modules/admin/admin.service";
import { hashPassword, verifyPassword } from "../../src/modules/auth/password.service";
import { issueInvoiceForEvent } from "../../src/modules/invoices/invoice.service";
import { dispatchOnce } from "../../src/modules/outbox/outbox.dispatcher";
import { loadEnv } from "../../src/shared/config/env";
import { recoverySweep } from "../../src/worker/schedulers/retry.scheduler";
import { clientSignRequest } from "../../tests/helpers/client-signing";
import { cipher, invoiceRequest, policy, resetDb, seedProduct, seedSupplier, seedIntegration, testDb } from "../../tests/helpers/db";
import { envInfo, nodeMem, percentiles, Recorder, settle, treeMem } from "./probe";

const arg = (name: string, def?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const label = arg("label", "run")!;
const mixedMin = Number(arg("mixed-min", "0"));
const only = arg("only");
const run = (name: string) => !only || only.split(",").includes(name);

const dbUrl = process.env["TEST_DATABASE_URL"];
const redisUrl = process.env["TEST_REDIS_URL"];
if (!dbUrl || !redisUrl) throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required (.env.test)");

const APPS = ["EFIQ_ATS", "EFIQ_ONE", "EFIQ_BIOMETRIC", "EFIQ_REWARDS"];

async function snapshot(tag: string) {
  await settle();
  return { tag, node: nodeMem() };
}

async function main() {
  // Before testDb()/createRedis(): the spawned worker inherits DATABASE_URL/REDIS_URL, which the guard checks too.
  await guardBenchmark({ script: "api-harness", databaseUrl: dbUrl!, redisUrl: redisUrl! });
  const out: Record<string, unknown> = { label, startedAt: new Date().toISOString(), env: envInfo() };
  const phases: unknown[] = [];
  out["phases"] = phases;

  const db = testDb(10);
  await resetDb(db);
  await seedSupplier(db);
  await seedProduct(db);
  const creds: Awaited<ReturnType<typeof seedIntegration>>[] = [];
  for (const code of APPS) creds.push(await seedIntegration(db, code));

  const redis = createRedis(redisUrl!, { name: "harness-kv" });
  const queueRedis = createRedis(redisUrl!, { name: "harness-queues" });
  const queues = createQueues(queueRedis);
  const env = loadEnv({ ...process.env, INTEGRATION_RATE_LIMIT_PER_MIN: "1000000" });
  const app = createApp({
    env,
    db,
    kv: new RedisKeyValueStore(redis),
    cipher,
    logger: pino({ level: "silent" }),
    storage: { putPdfOnce: async () => ({ key: "", sha256: "", created: true, verification: "UPLOADED" }), presignedGetUrl: async () => ({ url: "", expiresAt: new Date() }) },
    callbackPolicy: policy,
    queues,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  let n = 0;
  const post = async (body?: string, app = n % APPS.length) => {
    const c = creds[app]!;
    const path = "/api/v1/integrations/invoices";
    const raw = body ?? JSON.stringify(invoiceRequest({ source_transaction_id: `txn_${label}_${++n}_${Date.now()}` }));
    const t = performance.now();
    const res = await fetch(base + path, {
      method: "POST",
      headers: { ...clientSignRequest({ keyId: c.keyId, secret: c.apiSecret }, "POST", path, raw), "Content-Type": "application/json", "Idempotency-Key": `k_${label}_${n}_${Math.random().toString(36).slice(2)}` },
      body: raw,
    });
    await res.arrayBuffer();
    return { ms: performance.now() - t, status: res.status };
  };
  const load = async (total: number, concurrency: number, fn: () => Promise<{ ms: number; status: number }>) => {
    let next = 0;
    const lat: number[] = [];
    const statuses: Record<number, number> = {};
    const t = performance.now();
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next++ < total) {
          const r = await fn();
          lat.push(r.ms);
          statuses[r.status] = (statuses[r.status] ?? 0) + 1;
        }
      }),
    );
    const wall = performance.now() - t;
    return { total, concurrency, rps: Math.round((total / wall) * 1000 * 10) / 10, latencyMs: percentiles(lat), statuses };
  };

  phases.push(await snapshot("idle-after-seed"));
  await load(100, 10, () => post()); // warm-up (JIT, pools)

  if (run("sequential")) {
    const rec = new Recorder().start();
    const r = await load(300, 1, () => post());
    phases.push({ tag: "sequential-300", ...r, ...rec.stop(), after: await snapshot("after-sequential") });
  }

  if (run("concurrent")) {
    for (const c of [25, 50, 100]) {
      const rec = new Recorder().start();
      const r = await load(c * 12, c, () => post());
      phases.push({ tag: `concurrent-${c}`, ...r, ...rec.stop(), after: await snapshot(`after-concurrent-${c}`) });
    }
  }

  if (run("payloads")) {
    // Largest valid request: 100 items with long names (schema maxima) — well under 256 KiB.
    const big = invoiceRequest({
      items: Array.from({ length: 100 }, (_, i) => ({ product_code: "ATS_PRO", name: `${"Ж".repeat(150)} ${i}`, description: "₹".repeat(250), quantity: "1", unit_price: "1000.00" })),
    } as never);
    const rec = new Recorder().start();
    const valid = await load(200, 20, () => post(JSON.stringify({ ...big, source_transaction_id: `big_${++n}_${Date.now()}` })));
    const oversized = await load(100, 20, () => post(JSON.stringify({ pad: "x".repeat(400 * 1024) })));
    phases.push({ tag: "large-payloads", validBodyBytes: Buffer.byteLength(JSON.stringify(big)), valid, oversized, ...rec.stop(), after: await snapshot("after-payloads") });
  }

  if (run("scrypt")) {
    const stored = await hashPassword("correct horse battery staple");
    const results: unknown[] = [];
    for (const c of [1, 4, 8, 16]) {
      await settle(600);
      const before = nodeMem();
      const rec = new Recorder().start();
      const t = performance.now();
      const settled = await Promise.allSettled(Array.from({ length: c }, () => verifyPassword("wrong password", stored)));
      const ms = performance.now() - t;
      const stats = rec.stop();
      results.push({
        concurrentVerifications: c,
        wallMs: Math.round(ms),
        rejected: settled.filter((s) => s.status === "rejected").length,
        rejectedReasons: [...new Set(settled.filter((s) => s.status === "rejected").map((s) => ((s as PromiseRejectedResult).reason as Error).message))],
        before,
        peak: stats.nodePeak,
        peakRssAboveBeforeMb: Math.round((stats.nodePeak.rssMb - before.rssMb) * 10) / 10,
        eventLoop: stats.eventLoop,
      });
    }
    phases.push({ tag: "scrypt-bursts", results, after: await snapshot("after-scrypt") });
  }

  if (run("db")) {
    // Issue every accepted event the way the invoice worker does (4 concurrent, shared series).
    const events = await db.integrationEvent.findMany({ where: { status: "ACCEPTED" }, select: { id: true }, orderBy: { createdAt: "asc" } });
    const rec = new Recorder().start();
    let i = 0;
    const lat: number[] = [];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (i < events.length) {
          const id = events[i++]!.id;
          const t = performance.now();
          await issueInvoiceForEvent({ db, invoicePrefix: "TEST", creditNotePrefix: "TCN" }, id);
          lat.push(performance.now() - t);
        }
      }),
    );
    const issue = { events: events.length, latencyMs: percentiles(lat), ...rec.stop() };
    const rec2 = new Recorder().start();
    let pages = 0;
    let rows = 0;
    let cursor: string | undefined;
    do {
      const p = await listInvoicesPage(db, { limit: 200, cursor });
      pages++;
      rows += p.items.length;
      cursor = p.nextCursor ?? undefined;
    } while (cursor);
    await recoverySweep({ db, logger: pino({ level: "silent" }) });
    phases.push({ tag: "database-heavy", issue, paging: { pages, rows, ...rec2.stop() }, after: await snapshot("after-db") });
  }

  if (run("bullmq")) {
    const publisher = new BullJobPublisher(queues);
    const rec = new Recorder().start();
    let dispatched = 0;
    for (;;) {
      const k = await dispatchOnce({ db, publisher, logger: pino({ level: "silent" }), workerId: "harness", batchSize: 100 });
      dispatched += k;
      if (k === 0) break;
    }
    const counts = await Promise.all(Object.values(queues).map((q) => q.getJobCounts("waiting", "delayed")));
    const drained = await new Promise<number>((resolve) => {
      let done = 0;
      const total = counts.reduce((a, c) => a + (c["waiting"] ?? 0) + (c["delayed"] ?? 0), 0);
      if (total === 0) return resolve(0);
      const workers = Object.values(QUEUE_NAMES).map(
        (name) =>
          new Worker(name, async () => undefined, { connection: createRedis(redisUrl!, { forBullWorker: true }), prefix: redisKeys.bullPrefix(), concurrency: 16 }).on("completed", () => {
            if (++done >= total) void Promise.all(workers.map((w) => w.close())).then(() => resolve(done));
          }),
      );
    });
    phases.push({ tag: "outbox-to-bullmq", dispatched, drainedJobs: drained, ...rec.stop(), after: await snapshot("after-bullmq") });
  }

  if (mixedMin > 0 && run("mixed")) {
    // Real worker process (BullMQ workers + outbox + recovery + Chrome) against the same DB/Redis.
    const worker = spawn(process.execPath, ["--import", "tsx", "src/worker/worker.ts"], {
      env: {
        ...process.env,
        DOCUMENT_STORAGE_DRIVER: "filesystem",
        DOCUMENT_STORAGE_DIR: join(process.env["TEMP"] ?? "/tmp", `sb-harness-docs-${label}`),
        PDF_RENDERER: "puppeteer",
        METRICS_LOG_INTERVAL_MS: "0",
        LOG_LEVEL: "warn",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let werr = "";
    worker.stderr!.on("data", (d: Buffer) => (werr = (werr + d.toString()).slice(-2000)));
    await new Promise((r) => setTimeout(r, 4000));
    const samples: unknown[] = [];
    const until = Date.now() + mixedMin * 60_000;
    const rec = new Recorder().start();
    let requests = 0;
    const sampler = (async () => {
      while (Date.now() < until) {
        const w = await treeMem(worker.pid!);
        samples.push({ atS: Math.round((mixedMin * 60_000 - (until - Date.now())) / 1000), apiNode: nodeMem(), workerNodeRssMb: w.root?.rssMb, workerNodePrivateMb: w.root?.privateMb, chromeRssMb: w.childRssMb, chromePrivateMb: w.childPrivateMb, chromeProcesses: w.childCount, requests });
        await new Promise((r) => setTimeout(r, 15_000));
      }
    })();
    while (Date.now() < until) {
      await load(40, 4, () => post());
      requests += 40;
      await new Promise((r) => setTimeout(r, 2000)); // ~ 15-20 invoices/s offered
    }
    await sampler;
    const stats = rec.stop();
    // Let the worker drain, then measure it at rest.
    const drainUntil = Date.now() + 120_000;
    let pendingDocs = -1;
    while (Date.now() < drainUntil) {
      pendingDocs = await db.invoice.count({ where: { documentStatus: "PENDING" } });
      const pendingEvents = await db.integrationEvent.count({ where: { status: { in: ["ACCEPTED", "PROCESSING"] } } });
      if (pendingDocs === 0 && pendingEvents === 0) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    await new Promise((r) => setTimeout(r, 10_000));
    const wIdle = await treeMem(worker.pid!);
    const issued = await db.invoice.count();
    const generated = await db.invoice.count({ where: { documentStatus: "GENERATED" } });
    const failed = await db.invoice.count({ where: { documentStatus: "FAILED" } });
    worker.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 5000));
    phases.push({
      tag: "mixed-api-worker",
      minutes: mixedMin,
      requests,
      issued,
      documents: { generated, failed, pendingAtEnd: pendingDocs },
      samples,
      apiStats: stats,
      workerAtRestAfterDrain: { nodeRssMb: wIdle.root?.rssMb, nodePrivateMb: wIdle.root?.privateMb, chromeRssMb: wIdle.childRssMb, chromePrivateMb: wIdle.childPrivateMb, chromeProcesses: wIdle.childCount },
      workerStderrTail: werr.slice(-600),
    });
  }

  await new Promise((r) => setTimeout(r, 5000));
  phases.push(await snapshot("idle-recovery"));

  server.close();
  await closeQueues(queues);
  redis.disconnect();
  queueRedis.disconnect();
  await db.$disconnect();
  const dir = join(__dirname, "..", "..", "docs", "memory-remediation", "data");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `api-${label}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2));
  process.stdout.write(`wrote ${file}\n`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

