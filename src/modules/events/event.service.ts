import type { Db } from "../../infrastructure/database/prisma";
import { withTransaction } from "../../infrastructure/database/transaction";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { AppError } from "../../shared/errors/app.error";
import { payloadHash } from "../../shared/utils/canonical-json";
import { insertOutbox } from "../outbox/outbox.repository";
import { findByIdempotencyKey, findBySourceTransaction, insertEventIfAbsent } from "./event.repository";
import type { AcceptEventInput, AcceptedEvent } from "./event.types";

/**
 * Durably accepts an integration request: the event and its PROCESS_EVENT outbox row are
 * committed together, after which the caller answers 202. No invoice work happens here.
 *
 *  - same idempotency key + same payload  -> the original event (idempotent replay)
 *  - same idempotency key + other payload -> 409 IDEMPOTENCY_KEY_REUSED
 *  - new key but same source transaction  -> 409 DUPLICATE_TRANSACTION (one invoice per sale)
 */
export async function acceptEvent(db: Db, input: AcceptEventInput): Promise<AcceptedEvent> {
  const hash = payloadHash(input.payload);

  const createdId = await withTransaction(db, async (tx) => {
    const id = await insertEventIfAbsent(tx, { ...input, payloadHash: hash });
    if (id) await insertOutbox(tx, "PROCESS_EVENT", id);
    return id;
  });
  if (createdId) {
    // Counted after commit, once per new event (idempotent replays and duplicates are not counted).
    metrics.inc("invoice_events_accepted_total", { type: input.type });
    return { eventId: createdId, status: "ACCEPTED", created: true };
  }

  const byKey = await findByIdempotencyKey(db, input.integrationId, input.idempotencyKey);
  if (byKey) {
    if (byKey.payloadHash !== hash || byKey.type !== input.type) {
      throw new AppError("IDEMPOTENCY_KEY_REUSED", "Idempotency key was already used with a different request body");
    }
    return { eventId: byKey.id, status: byKey.status, created: false };
  }

  const bySource = await findBySourceTransaction(db, input.integrationId, input.type, input.sourceTransactionId);
  if (bySource) {
    throw new AppError("DUPLICATE_TRANSACTION", "This source transaction was already submitted with another idempotency key", {
      event_id: bySource.id,
    });
  }
  // Conflict row vanished (cannot happen: events are never deleted). Surface as retryable.
  throw new AppError("INTERNAL", "Event acceptance conflict could not be resolved");
}

/** Status lookup for GET /transactions/:id (fallback when a callback is late). */
export async function getTransactionStatus(db: Db, integrationId: string, sourceTransactionId: string) {
  const event = await db.integrationEvent.findUnique({
    where: { integrationId_type_sourceTransactionId: { integrationId, type: "INVOICE_REQUEST", sourceTransactionId } },
    select: { id: true, status: true, errorCode: true, invoiceId: true },
  });
  if (!event) throw new AppError("NOT_FOUND", "No invoice request for this transaction");
  const invoice = event.invoiceId ? await db.invoice.findUnique({ where: { id: event.invoiceId }, select: { id: true, number: true, status: true } }) : null;
  return {
    event_id: event.id,
    status: event.status,
    ...(invoice && { invoice_id: invoice.id, invoice_number: invoice.number, invoice_status: invoice.status }),
    ...(event.errorCode && { error_code: event.errorCode }),
  };
}
