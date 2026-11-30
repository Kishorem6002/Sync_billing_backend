import { randomUUID } from "node:crypto";
import type { OutboxKind } from "../../generated/prisma/enums";
import type { Db } from "../../infrastructure/database/prisma";
import type { Tx } from "../../infrastructure/database/transaction";

export interface ClaimedOutbox {
  id: string;
  kind: OutboxKind;
  aggregate_id: string;
  attempts: number;
  created_at: Date;
}

/** Must be called inside the same transaction as the state change it announces. */
export async function insertOutbox(tx: Tx, kind: OutboxKind, aggregateId: string): Promise<string> {
  const id = randomUUID();
  await tx.outbox.create({ data: { id, kind, aggregateId } });
  return id;
}

/**
 * Claims up to `limit` due rows with a lease. SKIP LOCKED lets several dispatchers run
 * without blocking each other; an expired lease makes a crashed dispatcher's rows claimable again.
 */
export function claimOutbox(db: Db, workerId: string, limit: number, leaseSeconds: number): Promise<ClaimedOutbox[]> {
  return db.$queryRaw<ClaimedOutbox[]>`
    UPDATE "outbox" o
       SET "claimed_by" = ${workerId},
           "claimed_until" = now() + make_interval(secs => ${leaseSeconds}::int),
           "attempts" = o."attempts" + 1
     WHERE o."id" IN (
       SELECT "id" FROM "outbox"
        WHERE "status" = 'PENDING'
          AND "available_at" <= now()
          AND ("claimed_until" IS NULL OR "claimed_until" < now())
        ORDER BY "created_at"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
    RETURNING o."id", o."kind", o."aggregate_id", o."attempts", o."created_at"`;
}

/** Marks rows dispatched, but only while this worker still holds the lease. */
export function markDispatched(db: Db, workerId: string, ids: string[]) {
  return db.outbox.updateMany({
    where: { id: { in: ids }, claimedBy: workerId, status: "PENDING" },
    data: { status: "DISPATCHED", dispatchedAt: new Date(), claimedUntil: null, lastError: null },
  });
}

export function releaseWithError(db: Db, workerId: string, id: string, error: string, retryInSeconds: number) {
  return db.outbox.updateMany({
    where: { id, claimedBy: workerId, status: "PENDING" },
    data: { claimedUntil: null, availableAt: new Date(Date.now() + retryInSeconds * 1000), lastError: error.slice(0, 500) },
  });
}

/** Age in seconds of the oldest undispatched row (0 when none). */
export async function outboxLagSeconds(db: Db): Promise<number> {
  const rows = await db.$queryRaw<{ lag: number | null }[]>`
    SELECT EXTRACT(EPOCH FROM (now() - min("created_at")))::float8 AS lag FROM "outbox" WHERE "status" = 'PENDING'`;
  return Math.max(0, Math.round(rows[0]?.lag ?? 0));
}

export function hasPendingOutbox(db: Db | Tx, aggregateId: string, kind: OutboxKind) {
  return db.outbox.count({ where: { aggregateId, kind, status: "PENDING" } }).then((n) => n > 0);
}
