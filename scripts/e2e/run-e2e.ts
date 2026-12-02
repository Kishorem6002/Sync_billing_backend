/**
 * End-to-end load + recovery run (Phase K). Starts the REAL API and worker as separate Node
 * processes (same entrypoints as production) against an ISOLATED PostgreSQL and Redis, drives
 * signed integration requests over HTTP, receives callbacks on a local HTTPS-less receiver,
 * optionally injects faults, then reconciles everything against PostgreSQL.
 *
 * Substitutions (stated in every report): PDF_RENDERER=stub (deterministic tiny PDF, no Chrome)
 * and DOCUMENT_STORAGE_DRIVER=filesystem (write-once local directory, no S3). Both are refused
 * by env validation when APP_ENV is production or staging.
 *
 *   source testenv.sh
 *   npx tsx scripts/e2e/run-e2e.ts --requests 2000 --integrations 4 --concurrency 32 --workers 2 \
 *        [--dup-rate 0.05] [--kill-worker-after 500] [--restart-redis-after 800 --redis-cmd "<cmd>"] \
 *        [--real-pdf] [--out report.json]
 *
 * Destructive: truncates the test database and obliterates the test queues. Refuses to run
 * unless the benchmark guard (scripts/lib/benchmark-guard.ts) accepts both targets and the Redis
 * port is not 6379.
 */
// Must stay the first import: it snapshots the shell environment before any dotenv file is loaded.
import { guardBenchmark } from "../lib/benchmark-guard";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import "../../tests/setup-env";
import { createPrisma } from "../../src/infrastructure/database/prisma";
import { closeQueues, createQueues } from "../../src/infrastructure/queues/queue.registry";
import { createRedis } from "../../src/infrastructure/redis/redis";
import { clientSignRequest, clientVerifyCallback } from "../../tests/helpers/client-signing";
import { invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier } from "../../tests/helpers/db";
import { reconcile } from "./reconcile";

const { values: a } = parseArgs({
  options: {
    requests: { type: "string", default: "1000" },
    integrations: { type: "string", default: "2" },
    concurrency: { type: "string", default: "16" },
    workers: { type: "string", default: "1" },
    "dup-rate": { type: "string", default: "0.02" },
    "kill-worker-after": { type: "string" },
    "restart-redis-after": { type: "string" },
    "redis-cmd": { type: "string" },
    "real-pdf": { type: "boolean", default: false },
    "drain-timeout-s": { type: "string", default: "900" },
    out: { type: "string" },
  },
});
const REQUESTS = Number(a.requests);
const INTEGRATIONS = Number(a.integrations);
const CONCURRENCY = Number(a.concurrency);
const WORKERS = Number(a.workers);
const DUP_RATE = Number(a["dup-rate"]);
const runId = `run${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;

const dbUrl = process.env["TEST_DATABASE_URL"] ?? "";
const redisUrl = process.env["TEST_REDIS_URL"] ?? "";
if (!dbUrl) throw new Error("TEST_DATABASE_URL is required");
if (!redisUrl || new URL(redisUrl).port === "6379" || new URL(redisUrl).port === "") throw new Error("TEST_REDIS_URL must point at an isolated Redis (not port 6379)");

const docDir = resolve(process.env["E2E_DOCUMENT_DIR"] ?? join(process.cwd(), ".e2e-documents"));
const log = (m: string) => process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${m}\n`);

// ---------------------------------------------------------------- histogram
const hist = () => {
  const v: number[] = [];
  return {
    add: (x: number) => v.push(x),
    summary: () => {
      const s = [...v].sort((x, y) => x - y);
      const q = (p: number) => +(s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0).toFixed(1);
      return { count: s.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: +(s.at(-1) ?? 0).toFixed(1) };
    },
  };
};

async function main() {
  // Before any connection, truncation or queue obliteration; children inherit these same URLs.
  await guardBenchmark({ script: "run-e2e", databaseUrl: dbUrl, redisUrl });
  const db = createPrisma(dbUrl, 8);
  rmSync(docDir, { recursive: true, force: true });
  mkdirSync(docDir, { recursive: true });

  // ---- isolated state
  await resetDb(db);
  const bull = createRedis(redisUrl, { forBullWorker: true, name: "e2e-setup" });
  const queues = createQueues(bull);
  for (const q of Object.values(queues)) await q.obliterate({ force: true });
  await closeQueues(queues);
  bull.disconnect();

  // ---- callback receiver (verifies every signature, counts event_ids)
  const received = new Map<string, number>();
  let invalidSignatures = 0;
  const secrets: string[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const ts = req.headers["x-timestamp"] as string | undefined;
      const sig = req.headers["x-signature"] as string | undefined;
      // Same verification code the app integration guide gives to apps.
      const verified = secrets.map((sec) => {
        try {
          return clientVerifyCallback(sec, body, ts, sig) as { event_id?: string } | null;
        } catch {
          return null;
        }
      }).find(Boolean);
      if (!verified?.event_id) invalidSignatures++;
      else received.set(verified.event_id, (received.get(verified.event_id) ?? 0) + 1);
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  const cbPort = (receiver.address() as AddressInfo).port;

  // ---- seed
  await seedSupplier(db);
  await seedProduct(db);
  const creds: { id: string; keyId: string; apiSecret: string }[] = [];
  for (let i = 0; i < INTEGRATIONS; i++) {
    const c = await seedIntegration(db, `E2E_${i}`);
    await db.integration.update({ where: { id: c.id }, data: { callbackUrl: `http://localhost:${cbPort}/hook` } });
    secrets.push(c.webhookSecret);
    creds.push(c);
  }

  // ---- processes
  const apiPort = 18000 + Math.floor(Math.random() * 1000);
  const childEnv = {
    ...process.env,
    NODE_ENV: "production",
    APP_ENV: "test",
    LOG_LEVEL: "info",
    PORT: String(apiPort),
    DATABASE_URL: dbUrl,
    REDIS_URL: redisUrl,
    DB_POOL_MAX: "10",
    PDF_RENDERER: a["real-pdf"] ? "puppeteer" : "stub",
    DOCUMENT_STORAGE_DRIVER: "filesystem",
    DOCUMENT_STORAGE_DIR: docDir,
    CALLBACK_PRIVATE_HOST_SUFFIXES: "host", // matches "localhost" (suffix must be shorter than the host)
    INTEGRATION_RATE_LIMIT_PER_MIN: "1000000",
    METRICS_LOG_INTERVAL_MS: "10000",
    // Production defaults; set E2E_RECOVERY_STUCK_MS / E2E_RECOVERY_SWEEP_MS for a faster Redis-loss run.
    RECOVERY_SWEEP_INTERVAL_MS: process.env["E2E_RECOVERY_SWEEP_MS"] ?? "60000",
    RECOVERY_STUCK_EVENT_MS: process.env["E2E_RECOVERY_STUCK_MS"] ?? "1800000",
    RECOVERY_STUCK_DOCUMENT_MS: process.env["E2E_RECOVERY_STUCK_MS"] ?? "1800000",
    RECOVERY_STUCK_CALLBACK_MS: process.env["E2E_RECOVERY_STUCK_MS"] ?? "10800000",
    RECOVERY_BATCH_SIZE: "1000",
  };
  const children: ChildProcess[] = [];
  const logs: Record<string, string[]> = {};
  const start = (name: string, entry: string) => {
    const p = spawn(process.execPath, ["--import", "tsx", entry], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    logs[name] = [];
    const keep = (d: Buffer) => {
      for (const line of d.toString().split("\n")) if (line.trim()) logs[name]!.push(line.slice(0, 2000));
      if (logs[name]!.length > 5000) logs[name]!.splice(0, 1000);
    };
    p.stdout!.on("data", keep);
    p.stderr!.on("data", keep);
    children.push(p);
    return p;
  };
  const api = start("api", "src/api/server.ts");
  const workers = Array.from({ length: WORKERS }, (_, i) => start(`worker${i}`, "src/worker/worker.ts"));
  const base = `http://127.0.0.1:${apiPort}`;
  for (let i = 0; ; i++) {
    const ok = await fetch(`${base}/health`).then((r) => r.ok).catch(() => false);
    if (ok) break;
    if (i > 120 || api.exitCode !== null) throw new Error(`API did not become healthy:\n${logs["api"]!.slice(-20).join("\n")}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  log(`run ${runId}: API :${apiPort}, ${WORKERS} worker(s), ${INTEGRATIONS} integration(s), receiver :${cbPort}, renderer=${childEnv.PDF_RENDERER}`);

  // ---- load
  const status: Record<string, number> = {};
  const latency = hist();
  let next = 0;
  let accepted = 0;
  let duplicatesSent = 0;
  let duplicatesSameEvent = 0;
  let sent = 0;
  const faults: string[] = [];
  const killAfter = a["kill-worker-after"] ? Number(a["kill-worker-after"]) : Infinity;
  const redisAfter = a["restart-redis-after"] ? Number(a["restart-redis-after"]) : Infinity;

  const send = async (path: string, body: object, cred: (typeof creds)[number], key: string) => {
    const raw = JSON.stringify(body);
    for (let attempt = 0; attempt < 30; attempt++) {
      const h = clientSignRequest({ keyId: cred.keyId, secret: cred.apiSecret }, "POST", path, raw);
      const t = performance.now();
      const res = await fetch(`${base}${path}`, { method: "POST", headers: { ...h, "Content-Type": "application/json", "Idempotency-Key": key }, body: raw }).catch(
        (e: Error) => ({ status: 0, json: async () => ({ error: e.message }) }) as unknown as Response,
      );
      latency.add(performance.now() - t);
      status[res.status] = (status[res.status] ?? 0) + 1;
      if (res.status === 200 || res.status === 202) return (await res.json()) as { event_id: string };
      // Client contract: 429/503/network errors are retried with backoff, same Idempotency-Key.
      await new Promise((r) => setTimeout(r, Math.min(5000, 100 * 2 ** attempt)));
    }
    return null;
  };

  const loadStart = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < REQUESTS) {
        const i = next++;
        const cred = creds[i % creds.length]!;
        const body = invoiceRequest({ source_transaction_id: `${runId}-${i}` });
        const key = `${runId}-${i}`;
        const first = await send("/api/v1/integrations/invoices", body, cred, key);
        if (first) accepted++;
        if (Math.random() < DUP_RATE) {
          duplicatesSent++;
          const dup = await send("/api/v1/integrations/invoices", body, cred, key);
          if (dup) accepted++;
          if (dup && first && dup.event_id === first.event_id) duplicatesSameEvent++;
        }
        sent++;
        if (sent === killAfter) {
          const victim = workers[0]!;
          faults.push(`SIGKILL worker0 after ${sent} requests`);
          log(faults.at(-1)!);
          victim.kill("SIGKILL");
          setTimeout(() => (workers[0] = start("worker0-restarted", "src/worker/worker.ts")), 3000);
        }
        if (sent === redisAfter && a["redis-cmd"]) {
          faults.push(`Redis restart after ${sent} requests: ${a["redis-cmd"]}`);
          log(faults.at(-1)!);
          spawn(a["redis-cmd"], { shell: true, stdio: "ignore" });
        }
      }
    }),
  );
  const loadSeconds = (performance.now() - loadStart) / 1000;
  log(`load done: ${REQUESTS} requests in ${loadSeconds.toFixed(1)}s (${(REQUESTS / loadSeconds).toFixed(1)} req/s); statuses ${JSON.stringify(status)}`);

  // ---- drain: until every event is terminal, every document generated, every callback delivered
  const drainStart = performance.now();
  const deadline = Date.now() + Number(a["drain-timeout-s"]) * 1000;
  let lastProgress = "";
  for (;;) {
    const [row] = await db.$queryRawUnsafe<{ open: bigint; docs: bigint; cbs: bigint; outbox: bigint }[]>(
      `SELECT (SELECT count(*) FROM integration_event WHERE status NOT IN ('COMPLETED','FAILED')) open,
              (SELECT count(*) FROM invoice WHERE document_status = 'PENDING') docs,
              (SELECT count(*) FROM callback WHERE status = 'PENDING') cbs,
              (SELECT count(*) FROM outbox WHERE status <> 'DISPATCHED') outbox`,
    );
    const p = `events open=${row!.open} pdf pending=${row!.docs} callbacks pending=${row!.cbs} outbox=${row!.outbox}`;
    if (p !== lastProgress) log(p);
    lastProgress = p;
    if (Number(row!.open) + Number(row!.docs) + Number(row!.cbs) + Number(row!.outbox) === 0) break;
    if (Date.now() > deadline) {
      log("drain timeout");
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  const drainSeconds = (performance.now() - drainStart) / 1000;
  const firstIssued = await db.invoice.aggregate({ _min: { issuedAt: true }, _max: { issuedAt: true, pdfGeneratedAt: true } });
  const delivered = await db.callback.aggregate({ _max: { deliveredAt: true } });

  // ---- reconcile
  const result = await reconcile(
    db,
    runId,
    { uniqueRequests: REQUESTS, accepted, duplicatesSent, duplicatesSameEvent },
    { received, invalidSignatures },
    docDir,
  );
  const workerMetrics = Object.entries(logs)
    .filter(([n]) => n.startsWith("worker"))
    .flatMap(([, l]) => l.filter((x) => x.includes('"msg":"metrics"')).slice(-1));

  const report = {
    runId,
    scope: "SCALED-DOWN LOCAL RUN — not a production capacity claim",
    substitutions: { pdf: childEnv.PDF_RENDERER, storage: "filesystem (write-once)", callbacks: "local HTTP receiver", hardware: "single developer machine" },
    config: { requests: REQUESTS, integrations: INTEGRATIONS, concurrency: CONCURRENCY, apiProcesses: 1, workerProcesses: WORKERS, dupRate: DUP_RATE },
    faults,
    http: { statuses: status, latencyMs: latency.summary(), loadSeconds: +loadSeconds.toFixed(1), acceptedPerSecond: +(REQUESTS / loadSeconds).toFixed(1) },
    pipeline: {
      drainSecondsAfterLoad: +drainSeconds.toFixed(1),
      firstIssuedAt: firstIssued._min.issuedAt,
      lastIssuedAt: firstIssued._max.issuedAt,
      lastPdfAt: firstIssued._max.pdfGeneratedAt,
      lastCallbackDeliveredAt: delivered._max.deliveredAt,
      endToEndSeconds: +((loadSeconds + drainSeconds) as number).toFixed(1),
      invoicesPerSecondOverall: +(REQUESTS / (loadSeconds + drainSeconds)).toFixed(1),
    },
    reconciliation: result,
    lastWorkerMetrics: workerMetrics.map((m) => {
      try {
        return JSON.parse(m);
      } catch {
        return m;
      }
    }),
    apiErrors: logs["api"]!.filter((l) => /"level":(50|60)/.test(l)).slice(-5),
    workerErrors: Object.entries(logs)
      .filter(([n]) => n.startsWith("worker"))
      .flatMap(([, l]) => l.filter((x) => /"level":(50|60)/.test(x)).slice(-5)),
  };
  const out = a.out ?? join(process.cwd(), `e2e-report-${runId}.json`);
  writeFileSync(out, JSON.stringify(report, null, 2));
  for (const c of result.checks) log(`${c.ok ? "PASS" : "FAIL"} ${c.name}  expected=${JSON.stringify(c.expected)} actual=${JSON.stringify(c.actual)}`);
  log(`report: ${out}`);

  for (const c of children) c.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 1500));
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  receiver.close();
  await db.$disconnect();
  process.exit(result.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : e);
  process.exit(2);
});
