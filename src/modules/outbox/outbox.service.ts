import type { OutboxKind } from "../../generated/prisma/enums";
import type { Db } from "../../infrastructure/database/prisma";
import { withTransaction, type Tx } from "../../infrastructure/database/transaction";
import { hasPendingOutbox, insertOutbox } from "./outbox.repository";

/** Records follow-up work in the caller's transaction (transactional outbox). */
export const enqueueInTx = (tx: Tx, kind: OutboxKind, aggregateId: string) => insertOutbox(tx, kind, aggregateId);

/** Re-publishes work for an aggregate unless a publication is already pending. */
export async function requeue(db: Db, kind: OutboxKind, aggregateId: string): Promise<boolean> {
  return withTransaction(db, async (tx) => {
    if (await hasPendingOutbox(tx, aggregateId, kind)) return false;
    await insertOutbox(tx, kind, aggregateId);
    return true;
  });
}
