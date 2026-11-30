import { randomUUID } from "node:crypto";
import type { EventType } from "../../generated/prisma/enums";
import type { Db } from "../../infrastructure/database/prisma";
import type { Tx } from "../../infrastructure/database/transaction";

/**
 * INSERT ... ON CONFLICT DO NOTHING against both unique keys
 * (integration_id, idempotency_key) and (integration_id, type, source_transaction_id).
 * Under READ COMMITTED a concurrent insert of the same key waits for the other
 * transaction and then yields no row, so exactly one request creates the event.
 */
export async function insertEventIfAbsent(
  tx: Tx,
  e: { integrationId: string; type: EventType; idempotencyKey: string; sourceTransactionId: string; payload: unknown; payloadHash: string; requestId?: string },
): Promise<string | null> {
  const id = randomUUID();
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "integration_event"
      ("id", "integration_id", "type", "idempotency_key", "source_transaction_id", "payload", "payload_hash", "request_id", "updated_at")
    VALUES (${id}::uuid, ${e.integrationId}::uuid, ${e.type}::"EventType", ${e.idempotencyKey}, ${e.sourceTransactionId},
            ${JSON.stringify(e.payload)}::jsonb, ${e.payloadHash}, ${e.requestId ?? null}, now())
    ON CONFLICT DO NOTHING
    RETURNING "id"`;
  return rows[0]?.id ?? null;
}

export function findByIdempotencyKey(db: Db | Tx, integrationId: string, idempotencyKey: string) {
  return db.integrationEvent.findUnique({
    where: { integrationId_idempotencyKey: { integrationId, idempotencyKey } },
    select: { id: true, type: true, status: true, payloadHash: true },
  });
}

export function findBySourceTransaction(db: Db | Tx, integrationId: string, type: EventType, sourceTransactionId: string) {
  return db.integrationEvent.findUnique({
    where: { integrationId_type_sourceTransactionId: { integrationId, type, sourceTransactionId } },
    select: { id: true, status: true, errorCode: true, invoiceId: true, creditNoteId: true },
  });
}
