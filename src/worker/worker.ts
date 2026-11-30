import { Worker } from "bullmq";
import { flushSentry, captureError } from "../infrastructure/monitoring/sentry";
import { closeQueues } from "../infrastructure/queues/queue.registry";
import { QUEUE_NAMES } from "../infrastructure/queues/queue.types";
import { redisKeys } from "../infrastructure/redis/redis-keys";
import { bootstrapWorker } from "./bootstrap";
import { callbackProcessor } from "./processors/callback.processor";
import { invoiceProcessor } from "./processors/invoice.processor";
import { pdfProcessor } from "./processors/pdf.processor";
import { startOutboxScheduler } from "./schedulers/outbox.scheduler";
import { startRetryScheduler } from "./schedulers/retry.scheduler";

async function main() {
  const deps = bootstrapWorker();
  const { env, logger } = deps;
  const prefix = redisKeys.bullPrefix();
  const connection = deps.bullConnection;

  const workers = [
    new Worker(QUEUE_NAMES.invoice, invoiceProcessor(deps), { connection, prefix, concurrency: env.WORKER_INVOICE_CONCURRENCY }),
    new Worker(QUEUE_NAMES.pdf, pdfProcessor({ db: deps.db, renderer: deps.renderer, storage: deps.storage, appEnv: env.APP_ENV, logger }), {
      connection,
      prefix,
      concurrency: env.WORKER_PDF_CONCURRENCY,
      lockDuration: Math.max(60_000, env.PDF_RENDER_TIMEOUT_MS * 2),
    }),
    new Worker(QUEUE_NAMES.callback, callbackProcessor({ db: deps.db, cipher: deps.cipher, policy: deps.callbackPolicy, logger }), {
      connection,
      prefix,
      concurrency: env.WORKER_CALLBACK_CONCURRENCY,
    }),
  ];
  for (const w of workers) {
    w.on("failed", (job, err) => {
      if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
        logger.error({ queue: w.name, jobId: job.id, err: err.message }, "ALERT job exhausted retries (dead letter)");
        captureError(err, { queue: w.name, jobId: job.id ?? undefined, alert: "dead_letter" });
      }
    });
    w.on("error", (err) => logger.error({ queue: w.name, err: err.message }, "worker error"));
  }

  const outbox = startOutboxScheduler({ db: deps.db, publisher: deps.publisher, logger, workerId: deps.workerId });
  const retry = startRetryScheduler({ db: deps.db, logger });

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
    await Promise.allSettled([outbox.stop(), retry.stop()]);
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

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
