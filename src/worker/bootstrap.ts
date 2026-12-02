import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { createPrisma, type Db } from "../infrastructure/database/prisma";
import { createLogger, type Logger } from "../infrastructure/monitoring/logger";
import { initSentry } from "../infrastructure/monitoring/sentry";
import { BullJobPublisher, type JobPublisher } from "../infrastructure/queues/queue.producer";
import { createQueues, type QueueRegistry } from "../infrastructure/queues/queue.registry";
import { createRedis, RedisKeyValueStore, type KeyValueStore } from "../infrastructure/redis/redis";
import type { Redis } from "ioredis";
import type { CallbackUrlPolicy } from "../modules/callbacks/callback-url.guard";
import type { IssuanceDeps } from "../modules/invoices/invoice.service";
import { PuppeteerPdfRenderer, StubPdfRenderer, type PdfRenderer } from "../modules/pdf/pdf-renderer.service";
import { createDocumentStorage } from "../modules/storage/storage.factory";
import type { DocumentStorage } from "../modules/storage/storage.types";
import { loadEnv, type Env } from "../shared/config/env";
import { SecretCipher } from "../shared/security/encryption";

export interface WorkerDeps {
  env: Env;
  db: Db;
  logger: Logger;
  workerId: string;
  bullConnection: Redis;
  kvRedis: Redis;
  kv: KeyValueStore;
  queues: QueueRegistry;
  publisher: JobPublisher;
  cipher: SecretCipher;
  storage: DocumentStorage;
  renderer: PdfRenderer;
  callbackPolicy: CallbackUrlPolicy;
  issuance: IssuanceDeps;
}

export function bootstrapWorker(): WorkerDeps {
  const env = loadEnv();
  const logger = createLogger(env.LOG_LEVEL, "worker");
  initSentry(env.SENTRY_DSN, env.APP_ENV, "worker");
  const db = createPrisma(env.DATABASE_URL, env.DB_POOL_MAX);
  const bullConnection = createRedis(env.REDIS_URL, { forBullWorker: true, name: "sb-worker-bull" });
  const kvRedis = createRedis(env.REDIS_URL, { name: "sb-worker-kv" });
  bullConnection.on("error", (e) => logger.warn({ err: e.message }, "redis (bull) error"));
  kvRedis.on("error", (e) => logger.warn({ err: e.message }, "redis (kv) error"));
  const queues = createQueues(bullConnection);
  return {
    env,
    db,
    logger,
    workerId: `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`,
    bullConnection,
    kvRedis,
    kv: new RedisKeyValueStore(kvRedis),
    queues,
    publisher: new BullJobPublisher(queues),
    cipher: new SecretCipher(env.INTEGRATION_SECRET_KEY),
    storage: createDocumentStorage(env),
    renderer:
      env.PDF_RENDERER === "stub"
        ? new StubPdfRenderer()
        : new PuppeteerPdfRenderer(env.PDF_RENDER_TIMEOUT_MS, {
            maxRendersPerBrowser: env.PDF_BROWSER_MAX_RENDERS,
            // The BullMQ pdf worker never runs more than this many jobs at once; the renderer
            // enforces the same bound itself (and fails fast beyond it) as a safety net.
            maxConcurrentRenders: env.WORKER_PDF_CONCURRENCY,
            maxQueuedRenders: env.PDF_RENDER_QUEUE_MAX,
          }),
    callbackPolicy: {
      privateHostSuffixes: env.CALLBACK_PRIVATE_HOST_SUFFIXES,
      allowLocalhostHttp: env.APP_ENV === "development" && env.NODE_ENV !== "production",
    },
    issuance: {
      db,
      invoicePrefix: env.INVOICE_SERIES_PREFIX,
      creditNotePrefix: env.CREDIT_NOTE_SERIES_PREFIX,
      multiSeries: env.INVOICE_MULTI_SERIES_ENABLED,
    },
  };
}
