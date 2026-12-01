import { Queue, type DefaultJobOptions } from "bullmq";
import type { Redis } from "ioredis";
import { CALLBACK_BACKOFF_BASE_MS, CALLBACK_MAX_ATTEMPTS } from "../../shared/config/constants";
import { redisKeys } from "../redis/redis-keys";
import { QUEUE_NAMES, type QueueName } from "./queue.types";

/**
 * Retry policy per queue. Exponential backoff with jitter. Completed jobs are kept for
 * a day so a re-published outbox row with the same jobId is de-duplicated by BullMQ;
 * processors are idempotent regardless.
 *
 * Redis memory: both completed AND failed job records are capped by count as well as age. Redis
 * runs with maxmemory-policy noeviction, so an uncapped failed set (14 days during a failure
 * storm) could fill Redis and stop all queues. PostgreSQL remains the record of every failure
 * (document/callback FAILED status, attempts, last error, audit log); the capped Redis entries
 * are diagnostics only.
 */
export const JOB_OPTIONS: Record<QueueName, DefaultJobOptions> = {
  [QUEUE_NAMES.invoice]: {
    attempts: 8,
    backoff: { type: "exponential", delay: 5_000, jitter: 0.5 },
    removeOnComplete: { age: 24 * 3600, count: 50_000 },
    removeOnFail: { age: 14 * 24 * 3600, count: 50_000 },
  },
  [QUEUE_NAMES.pdf]: {
    attempts: 6,
    backoff: { type: "exponential", delay: 10_000, jitter: 0.5 },
    removeOnComplete: { age: 24 * 3600, count: 50_000 },
    removeOnFail: { age: 14 * 24 * 3600, count: 50_000 },
  },
  [QUEUE_NAMES.callback]: {
    attempts: CALLBACK_MAX_ATTEMPTS,
    backoff: { type: "exponential", delay: CALLBACK_BACKOFF_BASE_MS, jitter: 0.5 },
    removeOnComplete: { age: 24 * 3600, count: 50_000 },
    removeOnFail: { age: 14 * 24 * 3600, count: 50_000 },
  },
};

export type QueueRegistry = Record<QueueName, Queue>;

export function createQueues(connection: Redis): QueueRegistry {
  const make = (name: QueueName) => new Queue(name, { connection, prefix: redisKeys.bullPrefix(), defaultJobOptions: JOB_OPTIONS[name] });
  return {
    [QUEUE_NAMES.invoice]: make(QUEUE_NAMES.invoice),
    [QUEUE_NAMES.pdf]: make(QUEUE_NAMES.pdf),
    [QUEUE_NAMES.callback]: make(QUEUE_NAMES.callback),
  };
}

export async function closeQueues(queues: QueueRegistry): Promise<void> {
  await Promise.all(Object.values(queues).map((q) => q.close()));
}
