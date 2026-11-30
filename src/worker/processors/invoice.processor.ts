import type { Job } from "bullmq";
import type { Db } from "../../infrastructure/database/prisma";
import type { Logger } from "../../infrastructure/monitoring/logger";
import { captureError } from "../../infrastructure/monitoring/sentry";
import type { InvoiceJob } from "../../infrastructure/queues/queue.types";
import { issueCreditNoteForEvent } from "../../modules/invoices/credit-note.service";
import { failEvent, issueInvoiceForEvent, markEventProcessing, type IssuanceDeps, type ProcessOutcome } from "../../modules/invoices/invoice.service";
import { isFinalAttempt } from "./job-utils";

/**
 * Processes INVOICE_REQUEST and CREDIT_NOTE_REQUEST events. Idempotent: the event row lock
 * plus unique invoice.event_id / credit_note.event_id mean a duplicate job cannot issue twice.
 * Business failures end the event as FAILED immediately; transient errors are retried and
 * only the final attempt marks the event FAILED.
 */
export function invoiceProcessor(deps: { db: Db; logger: Logger; issuance: IssuanceDeps }) {
  return async (job: Job<InvoiceJob>): Promise<ProcessOutcome> => {
    const { eventId } = job.data;
    const started = Date.now();
    const event = await deps.db.integrationEvent.findUnique({ where: { id: eventId }, select: { type: true, status: true, createdAt: true } });
    if (!event || event.status === "COMPLETED" || event.status === "FAILED") return { kind: "ALREADY_DONE" };

    await markEventProcessing(deps.db, eventId);
    try {
      const outcome =
        event.type === "INVOICE_REQUEST" ? await issueInvoiceForEvent(deps.issuance, eventId) : await issueCreditNoteForEvent(deps.issuance, eventId);
      deps.logger.info(
        {
          eventId,
          outcome: outcome.kind,
          ...(outcome.kind === "ISSUED" && { number: outcome.number, documentId: outcome.documentId }),
          ...(outcome.kind === "FAILED" && { code: outcome.code }),
          processingMs: Date.now() - started,
          acceptedToDoneMs: Date.now() - event.createdAt.getTime(),
        },
        "event processed",
      );
      if (outcome.kind === "FAILED") captureError(new Error(`Event ${eventId} failed: ${outcome.code}`), { eventId, code: outcome.code });
      return outcome;
    } catch (e) {
      deps.logger.warn({ eventId, attempt: job.attemptsMade + 1, err: (e as Error).message }, "event processing error");
      if (isFinalAttempt(job)) {
        captureError(e, { eventId });
        return failEvent(deps.db, eventId, "PROCESSING_ERROR", (e as Error).message);
      }
      throw e;
    }
  };
}
