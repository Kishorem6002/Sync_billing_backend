import type { Job } from "bullmq";
import type { Db } from "../../infrastructure/database/prisma";
import { classifyDbError } from "../../infrastructure/database/transaction";
import { metrics } from "../../infrastructure/monitoring/metrics";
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
      metrics.observe("invoice_accept_to_done_ms", Date.now() - event.createdAt.getTime());
      metrics.inc("event_issuance_total", { type: event.type, outcome: outcome.kind });
      if (outcome.kind === "FAILED") {
        metrics.inc("invoice_events_failed_total", { code: outcome.code });
        captureError(new Error(`Event ${eventId} failed: ${outcome.code}`), { eventId, code: outcome.code });
      }
      return outcome;
    } catch (e) {
      // Every error reaching here rolled the issuing transaction back, so no number was consumed.
      // Lock timeouts, deadlocks, pool exhaustion and connection loss are transient: BullMQ retries
      // with exponential backoff + jitter (queue.registry.ts) so contending workers spread out.
      const errorClass = classifyDbError(e);
      metrics.inc("invoice_processing_errors_total", { class: errorClass });
      deps.logger.warn({ eventId, attempt: job.attemptsMade + 1, errorClass, err: (e as Error).message }, "event processing error");
      metrics.inc("event_issuance_total", { type: event.type, outcome: isFinalAttempt(job) ? "FAILED" : "TRANSIENT_ERROR" });
      if (isFinalAttempt(job)) {
        captureError(e, { eventId, errorClass });
        metrics.inc("invoice_events_failed_total", { code: "PROCESSING_ERROR" });
        return failEvent(deps.db, eventId, "PROCESSING_ERROR", (e as Error).message);
      }
      metrics.inc("job_retries_total", { queue: "invoice" });
      throw e;
    }
  };
}
