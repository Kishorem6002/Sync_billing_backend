import { UnrecoverableError, type Job } from "bullmq";
import type { Logger } from "../../infrastructure/monitoring/logger";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { captureError } from "../../infrastructure/monitoring/sentry";
import type { PdfJob } from "../../infrastructure/queues/queue.types";
import { generateDocument, isPermanentDocumentError, markDocumentFailed, type PdfDeps, type PdfOutcome } from "../../modules/pdf/pdf.service";
import { isFinalAttempt } from "./job-utils";

/**
 * Renders and stores a PDF. Failures only affect document status, never the invoice.
 * Transient failures (browser crash, render timeout, S3 5xx/timeout, DB error) are retried by
 * BullMQ; permanent ones (consistency error, oversized output) fail the document at once.
 */
export function pdfProcessor(deps: PdfDeps & { logger: Logger }) {
  return async (job: Job<PdfJob>): Promise<PdfOutcome> => {
    const { documentId } = job.data;
    const started = Date.now();
    try {
      const outcome = await generateDocument(deps, documentId);
      metrics.inc("pdf_generation_attempts_total", { outcome });
      deps.logger.info({ documentId, outcome, renderMs: Date.now() - started }, "document processed");
      return outcome;
    } catch (e) {
      const permanent = isPermanentDocumentError(e);
      metrics.inc("pdf_generation_attempts_total", { outcome: permanent ? "PERMANENT_ERROR" : isFinalAttempt(job) ? "EXHAUSTED" : "TRANSIENT_ERROR" });
      deps.logger.warn({ documentId, attempt: job.attemptsMade + 1, permanent, err: (e as Error).message }, "document generation error");
      if (permanent || isFinalAttempt(job)) {
        await markDocumentFailed(deps.db, documentId, e);
        captureError(e, { documentId, alert: permanent ? "document_consistency" : "document_failed" });
        if (permanent) {
          deps.logger.error({ documentId, err: (e as Error).message }, "ALERT document failed permanently (operator action required)");
          throw new UnrecoverableError((e as Error).message);
        }
      } else {
        metrics.inc("job_retries_total", { queue: "pdf" });
      }
      throw e;
    }
  };
}
