import type { Db } from "../../infrastructure/database/prisma";
import type { Logger } from "../../infrastructure/monitoring/logger";
import type { JobPublisher } from "../../infrastructure/queues/queue.producer";
import { QUEUE_FOR_OUTBOX } from "../../infrastructure/queues/queue.types";
import { OUTBOX_BATCH_SIZE, OUTBOX_LEASE_SECONDS } from "../../shared/config/constants";
import { claimOutbox, markDispatched, releaseWithError, type ClaimedOutbox } from "./outbox.repository";

export interface DispatcherDeps {
  db: Db;
  publisher: JobPublisher;
  logger: Logger;
  workerId: string;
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

/**
 * Moves one batch of committed outbox rows into BullMQ. The BullMQ jobId is the outbox
 * row id, so re-publishing the same row (after a crash between publish and mark) is
 * de-duplicated; processors are idempotent in any case.
 * Returns the number of rows claimed.
 */
export async function dispatchOnce(deps: DispatcherDeps): Promise<number> {
  const rows = await claimOutbox(deps.db, deps.workerId, OUTBOX_BATCH_SIZE, OUTBOX_LEASE_SECONDS);
  if (rows.length === 0) return 0;

  const done: string[] = [];
  // Sequential publish keeps Redis pressure bounded; a batch is at most OUTBOX_BATCH_SIZE.
  for (const row of rows) {
    try {
      await deps.publisher.publish(QUEUE_FOR_OUTBOX[row.kind], row.id, jobDataFor(row));
      done.push(row.id);
    } catch (e) {
      const backoff = Math.min(300, 2 ** Math.min(row.attempts, 8));
      deps.logger.warn({ outboxId: row.id, kind: row.kind, err: (e as Error).message }, "outbox publish failed");
      await releaseWithError(deps.db, deps.workerId, row.id, (e as Error).message, backoff);
    }
  }
  if (done.length) await markDispatched(deps.db, deps.workerId, done);
  return rows.length;
}
