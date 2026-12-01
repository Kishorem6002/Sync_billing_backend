import type { Prisma } from "../../generated/prisma/client";
import type { Db } from "../../infrastructure/database/prisma";
import type { Tx } from "../../infrastructure/database/transaction";
import { insertOutbox } from "../outbox/outbox.repository";

export type CallbackEventName =
  "invoice.generated" | "invoice.failed" | "invoice.cancelled" | "invoice.document.generated" | "credit_note.issued" | "payment.updated";

export interface CallbackData {
  source_transaction_id: string;
  invoice_id?: string;
  invoice_number?: string;
  invoice_status?: string;
  document_status?: string;
  credit_note_number?: string;
  error_code?: string;
}

/** Records a callback and its outbox row in the caller's transaction. */
export async function createCallbackInTx(tx: Tx, integrationId: string, event: CallbackEventName, data: CallbackData) {
  const cb = await tx.callback.create({
    data: { integrationId, eventName: event, payload: data as unknown as Prisma.InputJsonValue },
    select: { id: true, eventId: true },
  });
  await insertOutbox(tx, "SEND_CALLBACK", cb.id);
  return cb;
}

export function loadCallbackForDelivery(db: Db, id: string) {
  return db.callback.findUnique({
    where: { id },
    include: { integration: { select: { id: true, code: true, callbackUrl: true, webhookSecretEnc: true, status: true } } },
  });
}

/**
 * Records one delivery attempt. The attempt row is always written (complete history), but the
 * callback's status only moves while it is still PENDING: two deliveries of the same callback
 * can overlap (recovery re-publication, manual replay), and a slower failing attempt must not
 * turn a DELIVERED callback back into PENDING or FAILED. Returns whether the status changed.
 */
export async function recordAttempt(
  db: Db,
  callbackId: string,
  attempt: { attemptNo: number; url: string; statusCode: number | null; error: string | null; durationMs: number },
  outcome: { status: "PENDING" | "DELIVERED" | "FAILED" },
): Promise<boolean> {
  const [, updated] = await db.$transaction([
    db.callbackAttempt.create({ data: { callbackId, ...attempt } }),
    db.callback.updateMany({
      where: { id: callbackId, status: "PENDING" },
      data: {
        attempts: { increment: 1 },
        status: outcome.status,
        lastStatusCode: attempt.statusCode,
        lastError: attempt.error,
        ...(outcome.status === "DELIVERED" && { deliveredAt: new Date() }),
      },
    }),
  ]);
  return updated.count === 1;
}
