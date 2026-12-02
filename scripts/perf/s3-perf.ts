/**
 * S3 read/write performance and memory harness against the REAL bucket (assumed role).
 *
 *   node --expose-gc --import tsx scripts/perf/s3-perf.ts --label baseline [--plan reduced|smoke] [--passes 3]
 *
 * Uses the application's own S3 path: createS3ClientFromEnv(env) (shared client, STS AssumeRole,
 * keep-alive agent) and S3DocumentStorage.putPdfOnce (If-None-Match:*, SSE, SHA-256 checksum).
 * Per (size, concurrency, pass) cell, three phases run as separate timed waves:
 *   upload   : app SHA-256 + putPdfOnce          (bodies are created per operation and released after)
 *   download : GetObject, body streamed + hashed (as S3DocumentStorage.hashBody does), never buffered whole
 *   presign  : presignedGetUrl (local signing) + HTTPS fetch of the URL, streamed + hashed
 *
 * Safety: every key is under perf-tests/<runId>/ (never an invoice key); nothing is deleted; every
 * key written is listed in the output manifest. Credentials, session tokens and presigned URLs are
 * never printed or written. Bucket name is not written to the output.
 *
 * Output: docs/s3-performance/data/<label>.json (relative to backend/).
 */
// Must stay the first import: it snapshots the shell environment before env.ts loads .env.
import { assertBenchmarkTarget, printBenchmarkTarget } from "../lib/benchmark-guard";
import { mkdirSync, writeFileSync } from "node:fs";
import { createHash, randomFillSync, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Readable } from "node:stream";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { createS3ClientFromEnv } from "../../src/infrastructure/aws/s3.client";
import { S3DocumentStorage, s3ErrorClass } from "../../src/modules/storage/s3.service";
import { loadEnv } from "../../src/shared/config/env";
import { envInfo, MB, nodeMem, percentiles, Recorder, settle } from "../memory/probe";

const arg = (name: string, def?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const label = arg("label", "run")!;
const planName = arg("plan", "reduced")!;
const passes = Number(arg("passes", planName === "smoke" ? "1" : "2"));

const KB = 1024;
interface Cell {
  size: number;
  name: string;
  levels: number[];
  ops: (c: number) => number;
  /** Objects downloaded per phase (download link from the workstation is ~0.1-1 MB/s; see report). */
  dlCap?: (c: number) => number;
}
/** Reduced matrix approved for this bucket (~1 GB uploaded per pass). */
const PLANS: Record<string, Cell[]> = {
  reduced: [
    { size: 80, name: "80B", levels: [1, 5, 10, 25, 50, 100], ops: (c) => Math.max(c, 10) },
    { size: 100 * KB, name: "100KB", levels: [1, 5, 10, 25, 50, 100], ops: (c) => Math.max(c, 10) },
    { size: 1 * MB, name: "1MB", levels: [1, 5, 10, 25, 50, 100], ops: (c) => Math.max(c, 5), dlCap: () => 25 },
    { size: 5 * MB, name: "5MB", levels: [1, 5, 10, 25], ops: (c) => Math.max(c, 3), dlCap: () => 10 },
    { size: 10 * MB, name: "10MB", levels: [1, 5], ops: (c) => Math.max(c, 2), dlCap: (c) => (c === 1 ? 2 : 0) },
    { size: 20 * MB, name: "20MB", levels: [1, 5], ops: (c) => Math.max(c, 2), dlCap: (c) => (c === 1 ? 2 : 0) },
    { size: 50 * MB, name: "50MB", levels: [1, 5], ops: (c) => Math.max(c, 2), dlCap: (c) => (c === 1 ? 2 : 0) },
  ],
  smoke: [
    { size: 80, name: "80B", levels: [1, 5], ops: (c) => Math.max(c, 3) },
    { size: 100 * KB, name: "100KB", levels: [1, 5], ops: (c) => Math.max(c, 3) },
    { size: 1 * MB, name: "1MB", levels: [1], ops: () => 2 },
  ],
};
const plan = PLANS[planName];
if (!plan) throw new Error(`unknown plan ${planName}`);

const env = loadEnv();
if (!env.S3_ROLE_ARN) throw new Error("S3_ROLE_ARN must be set: performance runs use the assumed role only");
// Benchmark guard before any S3 client exists: explicit confirmation plus bucket/region/role allowlists.
printBenchmarkTarget(assertBenchmarkTarget({ script: "s3-perf", s3: { bucket: env.S3_INVOICES_BUCKET, region: env.AWS_REGION, roleArn: env.S3_ROLE_ARN } }));
const s3 = createS3ClientFromEnv(env);
const storage = new S3DocumentStorage(s3, { bucket: env.S3_INVOICES_BUCKET, sse: env.S3_SSE, kmsKeyId: env.S3_KMS_KEY_ID, maxObjectBytes: 64 * MB });
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
const prefix = `perf-tests/${runId}`;

// HTTP attempts per S3 operation, counted after the SDK retry middleware (one per network attempt).
const attempts = { calls: 0, http: 0 };
s3.middlewareStack.add(
  (next) => async (args) => {
    attempts.calls++;
    return next(args);
  },
  { step: "initialize", name: "perfCountCalls" },
);
s3.middlewareStack.addRelativeTo(
  ((next: (a: unknown) => Promise<unknown>) => async (args: unknown) => {
    attempts.http++;
    return next(args);
  }) as never,
  { relation: "after", toMiddleware: "retryMiddleware", name: "perfCountAttempts" } as never,
);

const manifest: string[] = [];

function makeBody(size: number): Buffer {
  const b = Buffer.allocUnsafe(size);
  randomFillSync(b);
  b.write("%PDF-1.4\n", 0, "latin1"); // 80 B bodies keep the header
  return b;
}

async function hashStream(body: AsyncIterable<Uint8Array>): Promise<{ sha: string; bytes: number }> {
  const h = createHash("sha256");
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    h.update(chunk);
  }
  return { sha: h.digest("hex"), bytes };
}

/** Runs `ops` tasks with at most `c` in flight (fixed worker pool: bounded, no Promise.all over all ops). */
async function pool(ops: number, c: number, task: (i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(c, ops) }, async () => {
      for (let i = next++; i < ops; i = next++) await task(i);
    }),
  );
}

interface PhaseResult {
  ops: number;
  ok: number;
  errors: Record<string, number>;
  errorRate: number;
  latencyMs: ReturnType<typeof percentiles>;
  wallMs: number;
  throughputMBps: number;
  reqPerSec: number;
  sdkCalls: number;
  httpAttempts: number;
  retries: number;
  recorder: ReturnType<Recorder["stop"]>;
  extra?: Record<string, unknown>;
}

async function phase(ops: number, c: number, bytesPerOp: number, task: (i: number) => Promise<Record<string, number> | void>): Promise<PhaseResult> {
  await settle(600);
  const lat: number[] = [];
  const extras: Record<string, number[]> = {};
  const errors: Record<string, number> = {};
  let ok = 0;
  const a0 = { ...attempts };
  const rec = new Recorder().start();
  const t0 = performance.now();
  await pool(ops, c, async (i) => {
    const t = performance.now();
    try {
      const x = await task(i);
      lat.push(performance.now() - t);
      ok++;
      if (x) for (const [k, v] of Object.entries(x)) (extras[k] ??= []).push(v);
    } catch (e) {
      const cls = s3ErrorClass(e) === "network" ? (e as Error).name || "network" : s3ErrorClass(e);
      errors[cls] = (errors[cls] ?? 0) + 1;
    }
  });
  const wallMs = performance.now() - t0;
  const recorder = rec.stop();
  const sdkCalls = attempts.calls - a0.calls;
  const httpAttempts = attempts.http - a0.http;
  return {
    ops,
    ok,
    errors,
    errorRate: Math.round(((ops - ok) / ops) * 1000) / 1000,
    latencyMs: percentiles(lat),
    wallMs: Math.round(wallMs),
    throughputMBps: Math.round(((ok * bytesPerOp) / MB / (wallMs / 1000)) * 100) / 100,
    reqPerSec: Math.round((ok / (wallMs / 1000)) * 100) / 100,
    sdkCalls,
    httpAttempts,
    retries: Math.max(0, httpAttempts - sdkCalls),
    recorder,
    ...(Object.keys(extras).length && { extra: Object.fromEntries(Object.entries(extras).map(([k, v]) => [k, percentiles(v)])) }),
  };
}

async function runCell(cell: Cell, c: number, pass: number) {
  const ops = cell.ops(c);
  const objs: { key: string; sha: string }[] = new Array(ops);
  const upload = await phase(ops, c, cell.size, async (i) => {
    const key = `${prefix}/p${pass}/${cell.name}/c${c}/${i}.pdf`;
    let body: Buffer | undefined = makeBody(cell.size);
    const th = performance.now();
    const sha = createHash("sha256").update(body).digest("hex");
    const hashMs = performance.now() - th;
    const tp = performance.now();
    manifest.push(key);
    const r = await storage.putPdfOnce(key, body, sha);
    body = undefined; // released as soon as the upload settles
    if (!r.created) throw new Error("unexpected existing key");
    objs[i] = { key, sha };
    return { appHashMs: hashMs, putMs: performance.now() - tp };
  });
  const ready = objs.filter(Boolean).slice(0, cell.dlCap ? cell.dlCap(c) : undefined);
  const dlConcurrency = Math.min(c, Math.max(1, ready.length));
  const skipped = (): PhaseResult | null => null;
  const download = !ready.length
    ? skipped()
    : await phase(ready.length, dlConcurrency, cell.size, async (i) => {
        const o = ready[i]!;
        const r = await s3.send(new GetObjectCommand({ Bucket: env.S3_INVOICES_BUCKET, Key: o.key }));
        const t = performance.now();
        const got = await hashStream(r.Body as Readable);
        if (got.sha !== o.sha || got.bytes !== cell.size) throw Object.assign(new Error("integrity"), { name: "IntegrityMismatch" });
        return { bodyStreamMs: performance.now() - t };
      });
  const presign = !ready.length
    ? skipped()
    : await phase(ready.length, dlConcurrency, cell.size, async (i) => {
        const o = ready[i]!;
        const t = performance.now();
        const { url } = await storage.presignedGetUrl(o.key, "perf.pdf", 120);
        const presignMs = performance.now() - t;
        const tf = performance.now();
        const res = await fetch(url);
        if (!res.ok || !res.body) throw Object.assign(new Error(`presigned GET ${res.status}`), { name: `HTTP_${res.status}` });
        const ttfbMs = performance.now() - tf;
        const got = await hashStream(Readable.fromWeb(res.body as never));
        if (got.sha !== o.sha) throw Object.assign(new Error("integrity"), { name: "IntegrityMismatch" });
        return { presignMs, fetchTtfbMs: ttfbMs, fetchTotalMs: performance.now() - tf };
      });
  return { size: cell.name, bytes: cell.size, concurrency: c, downloadConcurrency: ready.length ? dlConcurrency : 0, pass, upload, download, presign };
}

async function main() {
  const outDir = join("docs", "s3-performance", "data");
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, `${label}.json`);
  const results: unknown[] = [];
  const started = new Date().toISOString();
  const mem0 = nodeMem();
  // Credential warm-up (one STS AssumeRole) outside any measured phase.
  await s3.config.credentials();
  const save = (done: boolean) =>
    writeFileSync(
      out,
      JSON.stringify(
        {
          label,
          plan: planName,
          passes,
          done,
          source: "MEASURED from developer workstation to AWS ap-south-1 (not a production network path)",
          started,
          finished: done ? new Date().toISOString() : null,
          env: { ...envInfo(), region: env.AWS_REGION, sse: env.S3_SSE, s3MaxAttempts: env.S3_MAX_ATTEMPTS, s3RequestTimeoutMs: env.S3_REQUEST_TIMEOUT_MS },
          memAtStart: mem0,
          memAtEnd: nodeMem(),
          prefix,
          results,
          manifest: { count: manifest.length, keys: manifest },
        },
        null,
        1,
      ),
    );
  for (let pass = 1; pass <= passes; pass++) {
    for (const cell of plan!) {
      for (const c of cell.levels) {
        const r = await runCell(cell, c, pass);
        results.push(r);
        const f = (p: PhaseResult | null) =>
          !p ? "skipped" : `p50 ${p.latencyMs.p50} p95 ${p.latencyMs.p95} ms ${p.throughputMBps} MB/s err ${p.errorRate} rty ${p.retries}`;
        // eslint-disable-next-line no-console
        console.log(
          `[pass ${pass}] ${cell.name} c=${c} | up ${f(r.upload)} | get ${f(r.download)} | presigned ${f(r.presign)} | heap ${r.upload.recorder.nodePeak.heapUsedMb}MB rss ${Math.max(r.upload.recorder.nodePeak.rssMb, r.download?.recorder.nodePeak.rssMb ?? 0, r.presign?.recorder.nodePeak.rssMb ?? 0)}MB`,
        );
        save(false);
      }
    }
  }
  await settle(1500);
  save(true);
  // eslint-disable-next-line no-console
  console.log(`wrote ${out} (${manifest.length} test objects under the run prefix; none deleted)`);
  s3.destroy();
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error("perf run failed:", (e as Error).name, (e as Error).message);
  process.exit(1);
});
