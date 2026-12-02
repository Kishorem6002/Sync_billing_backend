import type { Env } from "../../shared/config/env";
import { DB_POOL_SETTINGS, dbPoolStats, type Db } from "../database/prisma";
import { JOB_OPTIONS, type QueueRegistry } from "../queues/queue.registry";
import { QUEUE_NAMES } from "../queues/queue.types";
import { REDIS_CLIENT_SETTINGS } from "../redis/redis";
import { metrics } from "./metrics";

/**
 * Capacity snapshot: the configuration and live process state that bound throughput, for the
 * protected admin endpoint (GET /api/admin/capacity). Contains NO secrets, credentials, URLs,
 * hostnames, bucket names or identifiers: only numbers, enums and booleans.
 *
 * Everything here is in-process or one cheap Redis call; nothing queries PostgreSQL.
 */

/** BullMQ lock for PDF jobs (renewed every lockDuration/2 while the job runs). Single source for worker.ts. */
export const pdfLockDurationMs = (env: Pick<Env, "PDF_RENDER_TIMEOUT_MS">) => Math.max(60_000, env.PDF_RENDER_TIMEOUT_MS * 2);

const round = (n: number | undefined) => (n === undefined ? null : Math.round(n * 100) / 100);

export function processStats() {
  const m = process.memoryUsage();
  return {
    rssBytes: m.rss,
    heapUsedBytes: m.heapUsed,
    heapTotalBytes: m.heapTotal,
    externalBytes: m.external,
    uptimeSeconds: Math.round(process.uptime()),
    // Sampled by the metrics reporter over its last interval; null when METRICS_LOG_INTERVAL_MS=0.
    eventLoopDelayP99Ms: round(metrics.gaugeValue("event_loop_lag_p99_ms")),
    eventLoopDelayMaxMs: round(metrics.gaugeValue("event_loop_lag_max_ms")),
  };
}

export function dbPoolSnapshot(db: Db) {
  const s = dbPoolStats(db);
  return {
    max: s?.max ?? null,
    open: s?.total ?? null,
    idle: s?.idle ?? null,
    waitingClients: s?.waiting ?? null,
    ...DB_POOL_SETTINGS,
  };
}

export function retryPolicy() {
  const of = (q: keyof typeof JOB_OPTIONS) => {
    const o = JOB_OPTIONS[q];
    const b = o.backoff;
    return { attempts: o.attempts ?? 1, backoff: typeof b === "object" ? { type: b.type, delayMs: b.delay ?? null } : null };
  };
  return { invoice: of(QUEUE_NAMES.invoice), pdf: of(QUEUE_NAMES.pdf), callback: of(QUEUE_NAMES.callback) };
}

export function s3Settings(env: Env) {
  return {
    storageDriver: env.DOCUMENT_STORAGE_DRIVER,
    region: env.AWS_REGION,
    sse: env.S3_SSE,
    assumedRole: !!env.S3_ROLE_ARN,
    maxAttempts: env.S3_MAX_ATTEMPTS,
    connectTimeoutMs: env.S3_CONNECT_TIMEOUT_MS,
    requestTimeoutMs: env.S3_REQUEST_TIMEOUT_MS,
  };
}

/** Backlog-based admission control does not exist yet; only per-integration rate limits apply. */
export function admissionControl(env: Env) {
  return {
    backlogAdmissionControl: "NOT_IMPLEMENTED" as const,
    integrationRateLimitPerMinute: env.INTEGRATION_RATE_LIMIT_PER_MIN,
  };
}

/** What one worker process publishes to Redis with each heartbeat. */
export function workerCapacity(env: Env, deps: { db: Db; bullStatus: string; kvStatus: string; workerRef: string }) {
  return {
    role: "worker" as const,
    workerRef: deps.workerRef,
    reportedAt: new Date().toISOString(),
    concurrency: {
      invoice: env.WORKER_INVOICE_CONCURRENCY,
      pdf: env.WORKER_PDF_CONCURRENCY,
      callback: env.WORKER_CALLBACK_CONCURRENCY,
    },
    pdfRenderer: {
      kind: env.PDF_RENDERER,
      // Same variable as pdf job concurrency today (bootstrap.ts): the two are coupled.
      maxConcurrentRenders: env.WORKER_PDF_CONCURRENCY,
      maxQueuedRenders: env.PDF_RENDER_QUEUE_MAX,
      renderTimeoutMs: env.PDF_RENDER_TIMEOUT_MS,
      hardDeadlineMs: env.PDF_RENDER_TIMEOUT_MS * 2,
      maxRendersPerBrowser: env.PDF_BROWSER_MAX_RENDERS,
      maxPdfBytes: env.PDF_MAX_BYTES,
      coupledToJobConcurrency: true,
    },
    pdfJobLockDurationMs: pdfLockDurationMs(env),
    retryPolicy: retryPolicy(),
    outbox: {
      batchSize: env.OUTBOX_BATCH_SIZE,
      pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
      leaseSeconds: env.OUTBOX_LEASE_SECONDS,
      publishTimeoutMs: env.OUTBOX_PUBLISH_TIMEOUT_MS,
    },
    recovery: {
      sweepIntervalMs: env.RECOVERY_SWEEP_INTERVAL_MS,
      stuckEventMs: env.RECOVERY_STUCK_EVENT_MS,
      stuckDocumentMs: env.RECOVERY_STUCK_DOCUMENT_MS,
      stuckCallbackMs: env.RECOVERY_STUCK_CALLBACK_MS,
      batchSize: env.RECOVERY_BATCH_SIZE,
    },
    dbPool: dbPoolSnapshot(deps.db),
    redis: { bullConnection: deps.bullStatus, kvConnection: deps.kvStatus, ...REDIS_CLIENT_SETTINGS },
    s3: s3Settings(env),
    process: processStats(),
  };
}

export type WorkerCapacity = ReturnType<typeof workerCapacity>;

/**
 * BullMQ job counts per queue (Redis only). Null for a queue whose count failed. These are queue
 * states, not document states: a PDF is complete only when its document is GENERATED.
 */
export async function queueDepths(queues: QueueRegistry | undefined) {
  if (!queues) return null;
  const out: Record<string, Record<string, number> | null> = {};
  for (const [name, q] of Object.entries(queues)) {
    out[name] = await q.getJobCounts("waiting", "active", "delayed", "failed", "prioritized").catch(() => null);
  }
  return out;
}
