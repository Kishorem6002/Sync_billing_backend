import type { OutboxKind } from "../../generated/prisma/enums";
import type { Db } from "../../infrastructure/database/prisma";
import { withTransaction, type Tx } from "../../infrastructure/database/transaction";
import { insertOutbox } from "./outbox.repository";

/** Records follow-up work in the caller's transaction (transactional outbox). */
export const enqueueInTx = (tx: Tx, kind: OutboxKind, aggregateId: string) => insertOutbox(tx, kind, aggregateId);

/**
 * Re-publishes work for an aggregate (recovery of jobs lost from Redis, or stuck behind a crash),
 * unless publication is already pending or was (re-)published less than `minIntervalMs` ago.
 *
 * The interval matters because a PENDING document or callback has no column the sweep can touch:
 * without it, work that is merely queued behind a backlog would get one extra job per sweep
 * (every minute) for as long as the backlog lasts. A transaction-scoped advisory lock per
 * (kind, aggregate) serialises concurrent sweeps in several worker replicas, so two replicas
 * cannot both decide to re-publish the same aggregate.
 */
export async function requeue(db: Db, kind: OutboxKind, aggregateId: string, minIntervalMs = 0, now = Date.now()): Promise<boolean> {
  return withTransaction(
    db,
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`outbox-requeue:${kind}:${aggregateId}`}, 0))`;
      const recent = await tx.outbox.count({
        where: {
          aggregateId,
          kind,
          OR: [{ status: "PENDING" }, ...(minIntervalMs > 0 ? [{ createdAt: { gt: new Date(now - minIntervalMs) } }] : [])],
        },
      });
      if (recent > 0) return false;
      await insertOutbox(tx, kind, aggregateId);
      return true;
    },
    { name: "outbox_requeue" },
  );
}
