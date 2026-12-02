import type { Db } from "../../infrastructure/database/prisma";
import {
  admissionControl,
  dbPoolSnapshot,
  processStats,
  queueDepths,
  retryPolicy,
  s3Settings,
  type WorkerCapacity,
} from "../../infrastructure/monitoring/capacity";
import type { QueueRegistry } from "../../infrastructure/queues/queue.registry";
import { REDIS_CLIENT_SETTINGS, type KeyValueStore } from "../../infrastructure/redis/redis";
import { redisKeys } from "../../infrastructure/redis/redis-keys";
import type { Env } from "../../shared/config/env";

/** Upper bound on worker snapshots read per request (one SCAN walk + one MGET). */
const MAX_WORKERS = 50;

/**
 * GET /api/admin/capacity (operations:read). The answering API replica's own configuration and
 * process state, every live worker's self-reported snapshot (published with its heartbeat, 45 s
 * TTL) and BullMQ queue depths. Redis and in-process reads only; no PostgreSQL query.
 * No secrets, URLs, hostnames, bucket names or identifiers are included.
 */
export async function capacitySnapshot(deps: { env: Env; db: Db; kv: KeyValueStore; queues?: QueueRegistry }) {
  const { env } = deps;
  const [rawWorkers, queues] = await Promise.all([
    deps.kv.getByPattern(redisKeys.workerCapacityPattern(), MAX_WORKERS).catch(() => null),
    queueDepths(deps.queues),
  ]);
  const workers: WorkerCapacity[] = [];
  let unreadable = 0;
  for (const raw of rawWorkers ?? []) {
    try {
      workers.push(JSON.parse(raw) as WorkerCapacity);
    } catch {
      unreadable++;
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    api: {
      role: "api" as const,
      scope: "the API replica that answered this request only",
      appEnv: env.APP_ENV,
      dbPool: dbPoolSnapshot(deps.db),
      redis: { kvMaxRetriesPerRequest: REDIS_CLIENT_SETTINGS.kvMaxRetriesPerRequest, connectTimeoutMs: REDIS_CLIENT_SETTINGS.connectTimeoutMs },
      s3: s3Settings(env),
      process: processStats(),
    },
    workers: {
      reporting: workers.length,
      unreadableSnapshots: unreadable,
      snapshotsAvailable: rawWorkers !== null,
      items: workers,
    },
    queues,
    retryPolicy: retryPolicy(),
    admissionControl: admissionControl(env),
  };
}
