import type { Db } from "../../infrastructure/database/prisma";
import type { Logger } from "../../infrastructure/monitoring/logger";
import { metrics } from "../../infrastructure/monitoring/metrics";
import type { JobPublisher } from "../../infrastructure/queues/queue.producer";
import { QUEUE_FOR_OUTBOX } from "../../infrastructure/queues/queue.types";
import { OUTBOX_BATCH_SIZE, OUTBOX_LEASE_SECONDS } from "../../shared/config/constants";
import { claimOutbox, markDispatched, releaseWithError, type ClaimedOutbox } from "./outbox.repository";

export interface DispatcherDeps {
  db: Db;
  publisher: JobPublisher;
  logger: Logger;
  workerId: string;
  /** OUTBOX_BATCH_SIZE (default 100). */
  batchSize?: number;
  /** OUTBOX_LEASE_SECONDS (default 60). Must exceed batchSize x publishTimeoutMs in the worst case only if Redis hangs. */
  leaseSeconds?: number;
  /** OUTBOX_PUBLISH_TIMEOUT_MS (default 5000). */
  publishTimeoutMs?: number;
}

function jobDataFor(row: ClaimedOutbox): object {
  switch (row.kind) {
    case "PROCESS_EVENT":
      return { eventId: row.aggregate_id };
    case "RENDER_PDF":
      // aggregate is an invoice or credit note id; the processor resolves which.
      return { documentId: row.aggregate_id };
    case "SEND_CALLBACK":
      return { callbackId: row.aggregate_id };
  }
}

export class PublishTimeoutError extends Error {
  constructor(ms: number) {
    super(`queue publish exceeded ${ms} ms`);
    this.name = "PublishTimeoutError";
  }
}

/** Bounds one publish. If the abandoned publish completes later, the same jobId de-duplicates it. */
function withPublishTimeout(p: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PublishTimeoutError(ms)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Moves one batch of committed outbox rows into BullMQ. The BullMQ jobId is the outbox row id,
 * so re-publishing the same row (after a crash between publish and mark, or an expired lease) is
 * de-duplicated while BullMQ retains the job; processors are idempotent in any case, so delivery
 * is at-least-once end to end with exactly-once effects enforced in PostgreSQL.
 *
 * Redis failure: a publish that errors or exceeds `publishTimeoutMs` releases its row with
 * backoff; once one publish fails, the rest of the batch is released immediately rather than
 * waiting on a dead connection. Returns the number of rows claimed.
 */
export async function dispatchOnce(deps: DispatcherDeps): Promise<number> {
  const batchSize = deps.batchSize ?? OUTBOX_BATCH_SIZE;
  const timeoutMs = deps.publishTimeoutMs ?? 5_000;
  const claimStarted = performance.now();
  const rows = await claimOutbox(deps.db, deps.workerId, batchSize, deps.leaseSeconds ?? OUTBOX_LEASE_SECONDS);
  metrics.observe("outbox_claim_ms", performance.now() - claimStarted);
  if (rows.length === 0) return 0;
  metrics.inc("outbox_claimed_total", undefined, rows.length);
  const batchStarted = performance.now();

  const done: string[] = [];
  let redisDown: Error | undefined;
  // Sequential publish keeps Redis pressure bounded; a batch is at most batchSize rows.
  for (const row of rows) {
    const backoff = Math.min(300, 2 ** Math.min(row.attempts, 8));
    if (redisDown) {
      await releaseWithError(deps.db, deps.workerId, row.id, `skipped: ${redisDown.message}`, backoff);
      continue;
    }
    try {
      await withPublishTimeout(deps.publisher.publish(QUEUE_FOR_OUTBOX[row.kind], row.id, jobDataFor(row)), timeoutMs);
      done.push(row.id);
      // Accepted by Redis. BullMQ ignores an add whose jobId (= outbox id) it still retains, so a
      // re-publish is counted here but creates no second job.
      metrics.inc("outbox_published_total", { kind: row.kind });
      if (row.attempts > 1) metrics.inc("outbox_republished_total", { kind: row.kind });
    } catch (e) {
      redisDown = e as Error;
      metrics.inc("outbox_publish_failures_total", { kind: row.kind, class: e instanceof PublishTimeoutError ? "timeout" : "error" });
      deps.logger.warn({ outboxId: row.id, kind: row.kind, err: (e as Error).message }, "outbox publish failed");
      await releaseWithError(deps.db, deps.workerId, row.id, (e as Error).message, backoff);
    }
  }
  if (done.length) {
    const marked = await markDispatched(deps.db, deps.workerId, done);
    metrics.inc("outbox_dispatched_total", undefined, marked.count);
    // Fewer marked than published means another dispatcher took over an expired lease: the
    // rows were (or will be) re-published under the same jobId, which BullMQ de-duplicates.
    if (marked.count < done.length) metrics.inc("outbox_lease_lost_total", undefined, done.length - marked.count);
  }
  metrics.observe("outbox_batch_ms", performance.now() - batchStarted);
  return rows.length;
}
