import { createServer } from "node:http";
import { createS3Client } from "../infrastructure/aws/s3.client";
import { createPrisma } from "../infrastructure/database/prisma";
import { createLogger } from "../infrastructure/monitoring/logger";
import { captureError, flushSentry, initSentry } from "../infrastructure/monitoring/sentry";
import { closeQueues, createQueues } from "../infrastructure/queues/queue.registry";
import { createRedis, RedisKeyValueStore } from "../infrastructure/redis/redis";
import { S3DocumentStorage } from "../modules/storage/s3.service";
import { loadEnv } from "../shared/config/env";
import { SecretCipher } from "../shared/security/encryption";
import { createApp } from "./app";

async function main() {
  const env = loadEnv();
  const logger = createLogger(env.LOG_LEVEL, "api");
  initSentry(env.SENTRY_DSN, env.APP_ENV, "api");

  const db = createPrisma(env.DATABASE_URL, env.DB_POOL_MAX);
  const redis = createRedis(env.REDIS_URL, { name: "sb-api" });
  const queueRedis = createRedis(env.REDIS_URL, { name: "sb-api-queues" });
  redis.on("error", (e) => logger.warn({ err: e.message }, "redis error"));
  queueRedis.on("error", (e) => logger.warn({ err: e.message }, "redis (queues) error"));
  const queues = createQueues(queueRedis);

  const app = createApp({
    env,
    db,
    kv: new RedisKeyValueStore(redis),
    cipher: new SecretCipher(env.INTEGRATION_SECRET_KEY),
    logger,
    storage: new S3DocumentStorage(createS3Client(env.AWS_REGION), { bucket: env.S3_INVOICES_BUCKET, sse: env.S3_SSE, kmsKeyId: env.S3_KMS_KEY_ID }),
    callbackPolicy: { privateHostSuffixes: env.CALLBACK_PRIVATE_HOST_SUFFIXES },
    queues,
  });

  const server = createServer(app);
  server.keepAliveTimeout = 65_000; // longer than the proxy's idle timeout
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;
  server.listen(env.PORT, "::", () => logger.info({ port: env.PORT, appEnv: env.APP_ENV }, "api listening"));

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "api shutting down");
    const force = setTimeout(() => process.exit(1), 25_000).unref();
    server.close();
    server.closeIdleConnections();
    await new Promise<void>((resolve) => server.on("close", () => resolve()));
    await Promise.allSettled([closeQueues(queues), db.$disconnect()]);
    redis.disconnect();
    queueRedis.disconnect();
    await flushSentry();
    clearTimeout(force);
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
