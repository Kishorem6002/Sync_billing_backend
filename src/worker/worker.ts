import { Worker } from "bullmq";
import { recordDbPoolGauges } from "../infrastructure/database/prisma";
import { metrics, startMetricsReporter } from "../infrastructure/monitoring/metrics";
import { flushSentry, captureError } from "../infrastructure/monitoring/sentry";
import { closeQueues } from "../infrastructure/queues/queue.registry";
import { QUEUE_NAMES } from "../infrastructure/queues/queue.types";
import { redisKeys } from "../infrastructure/redis/redis-keys";
import { outboxLagSeconds } from "../modules/outbox/outbox.repository";
import { bootstrapWorker, type WorkerDeps } from "./bootstrap";
import { callbackProcessor } from "./processors/callback.processor";
import { invoiceProcessor } from "./processors/invoice.processor";
import { pdfProcessor } from "./processors/pdf.processor";
import { startOutboxScheduler } from "./schedulers/outbox.scheduler";
import { startRetryScheduler } from "./schedulers/retry.scheduler";

const QUEUE_LABEL: Record<string, string> = { [QUEUE_NAMES.invoice]: "invoice", [QUEUE_NAMES.pdf]: "pdf", [QUEUE_NAMES.callback]: "callback" };

/** Backlog, age and failure gauges sampled once per metrics interval (one cheap query each). */
export async function collectWorkerGauges(deps: Pick<WorkerDeps, "db" | "queues" | "bullConnection" | "kvRedis">) {
  const now = Date.now();
  for (const [name, q] of Object.entries(deps.queues)) {
    const label = QUEUE_LABEL[name] ?? name;
    const counts = await q.getJobCounts("waiting", "active", "delayed", "failed", "prioritized");
    for (const [state, n] of Object.entries(counts)) metrics.gauge("queue_jobs", n, { queue: label, state });
    const [oldest] = await q.getJobs(["waiting"], 0, 0, true);
    metrics.gauge("queue_oldest_waiting_age_s", oldest ? Math.round((now - oldest.timestamp) / 1000) : 0, { queue: label });
  }
  const [lag, pendingOutbox, oldestDoc, oldestCallback, pendingCallbacks] = await Promise.all([
    outboxLagSeconds(deps.db),
    deps.db.outbox.count({ where: { status: "PENDING" } }),
    deps.db.invoice.findFirst({ where: { documentStatus: "PENDING" }, orderBy: { issuedAt: "asc" }, select: { issuedAt: true } }),
    deps.db.callback.findFirst({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
    deps.db.callback.count({ where: { status: "PENDING" } }),
  ]);
  metrics.gauge("outbox_pending", pendingOutbox);
  metrics.gauge("outbox_oldest_pending_age_s", lag);
  metrics.gauge("document_oldest_pending_age_s", oldestDoc ? Math.round((now - oldestDoc.issuedAt.getTime()) / 1000) : 0);
  metrics.gauge("callback_pending", pendingCallbacks);
  metrics.gauge("callback_oldest_pending_age_s", oldestCallback ? Math.round((now - oldestCallback.createdAt.getTime()) / 1000) : 0);
  // Shared-series headroom (v1.4: one 5-digit series per prefix and FY). Alert well before 99,999.
  const series = await deps.db.invoiceSeries.findMany({
    where: { status: "ACTIVE" },
    select: { documentType: true, nextNumber: true, maxNumber: true },
    orderBy: { fyStart: "desc" },
    take: 10,
  });
  const seen = new Set<string>();
  for (const s of series) {
    if (seen.has(s.documentType)) continue; // newest financial year per document type only
    seen.add(s.documentType);
    const remaining = Math.max(0, s.maxNumber - s.nextNumber + 1);
    metrics.gauge("series_numbers_remaining", remaining, { doc: s.documentType });
  }
  recordDbPoolGauges(deps.db, { process: "worker" });
  metrics.gauge("redis_ready", deps.bullConnection.status === "ready" && deps.kvRedis.status === "ready" ? 1 : 0);
}

async function main() {
  const deps = bootstrapWorker();
  const { env, logger } = deps;
  const prefix = redisKeys.bullPrefix();
  const connection = deps.bullConnection;

  const workers = [
    new Worker(QUEUE_NAMES.invoice, invoiceProcessor(deps), { connection, prefix, concurrency: env.WORKER_INVOICE_CONCURRENCY }),
    new Worker(
      QUEUE_NAMES.pdf,
      pdfProcessor({ db: deps.db, renderer: deps.renderer, storage: deps.storage, appEnv: env.APP_ENV, logger, maxPdfBytes: env.PDF_MAX_BYTES }),
      {
        connection,
        prefix,
        concurrency: env.WORKER_PDF_CONCURRENCY,
        lockDuration: Math.max(60_000, env.PDF_RENDER_TIMEOUT_MS * 2),
      },
    ),
    new Worker(QUEUE_NAMES.callback, callbackProcessor({ db: deps.db, cipher: deps.cipher, policy: deps.callbackPolicy, logger }), {
      connection,
      prefix,
      concurrency: env.WORKER_CALLBACK_CONCURRENCY,
    }),
  ];
  for (const w of workers) {
    const queue = QUEUE_LABEL[w.name] ?? w.name;
    w.on("completed", () => metrics.inc("jobs_completed_total", { queue }));
    w.on("failed", (job, err) => {
      metrics.inc("jobs_failed_total", { queue });
      if (job && (job.attemptsMade >= (job.opts.attempts ?? 1) || err.name === "UnrecoverableError")) {
        metrics.inc("jobs_exhausted_total", { queue });
        logger.error({ queue: w.name, jobId: job.id, err: err.message }, "ALERT job exhausted retries (dead letter)");
        captureError(err, { queue: w.name, jobId: job.id ?? undefined, alert: "dead_letter" });
      }
    });
    // A stalled job (worker died or its event loop blocked past lockDuration) is moved back to
    // waiting by BullMQ and re-run; processors are idempotent, so this only costs time.
    w.on("stalled", (jobId) => {
      metrics.inc("jobs_stalled_total", { queue });
      logger.warn({ queue: w.name, jobId }, "job stalled; re-queued by BullMQ");
    });
    w.on("error", (err) => logger.error({ queue: w.name, err: err.message }, "worker error"));
  }

  const outbox = startOutboxScheduler(
    {
      db: deps.db,
      publisher: deps.publisher,
      logger,
      workerId: deps.workerId,
      batchSize: env.OUTBOX_BATCH_SIZE,
      leaseSeconds: env.OUTBOX_LEASE_SECONDS,
      publishTimeoutMs: env.OUTBOX_PUBLISH_TIMEOUT_MS,
    },
    env.OUTBOX_POLL_INTERVAL_MS,
  );
  const retry = startRetryScheduler({ db: deps.db, logger }, env.RECOVERY_SWEEP_INTERVAL_MS, {
    eventMs: env.RECOVERY_STUCK_EVENT_MS,
    documentMs: env.RECOVERY_STUCK_DOCUMENT_MS,
    callbackMs: env.RECOVERY_STUCK_CALLBACK_MS,
    batchSize: env.RECOVERY_BATCH_SIZE,
  });
  const reporter = startMetricsReporter({ logger, intervalMs: env.METRICS_LOG_INTERVAL_MS, collect: () => collectWorkerGauges(deps) });

  const beat = () =>
    deps.kv
      .set(redisKeys.workerHeartbeat(deps.workerId), new Date().toISOString(), 45)
      .catch((e) => logger.warn({ err: (e as Error).message }, "heartbeat failed"));
  await beat();
  const heartbeat = setInterval(beat, 15_000);
  logger.info({ workerId: deps.workerId, appEnv: env.APP_ENV }, "worker started");

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "worker draining");
    const force = setTimeout(() => process.exit(1), 60_000).unref();
    clearInterval(heartbeat);
    await Promise.allSettled([outbox.stop(), retry.stop(), reporter.stop()]);
    // Waits for active jobs to finish; no new jobs are taken.
    await Promise.allSettled(workers.map((w) => w.close()));
    await Promise.allSettled([deps.renderer.close(), closeQueues(deps.queues), deps.kv.del(redisKeys.workerHeartbeat(deps.workerId))]);
    await deps.db.$disconnect();
    deps.bullConnection.disconnect();
    deps.kvRedis.disconnect();
    await flushSentry();
    clearTimeout(force);
    logger.info("worker stopped");
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (e) => {
    logger.error({ err: e }, "unhandled rejection");
    captureError(e);
  });
}

if (require.main === module) {
  main().catch((e) => {
    // eslint-disable-next-line no-console
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
