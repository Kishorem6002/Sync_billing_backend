import type { Job } from "bullmq";
import type { Logger } from "../../infrastructure/monitoring/logger";
import { captureError } from "../../infrastructure/monitoring/sentry";
import type { PdfJob } from "../../infrastructure/queues/queue.types";
import { generateDocument, markDocumentFailed, type PdfDeps, type PdfOutcome } from "../../modules/pdf/pdf.service";
import { isFinalAttempt } from "./job-utils";

/** Renders and stores a PDF. Failures only affect document status, never the invoice. */
export function pdfProcessor(deps: PdfDeps & { logger: Logger }) {
  return async (job: Job<PdfJob>): Promise<PdfOutcome> => {
    const { documentId } = job.data;
    const started = Date.now();
    try {
      const outcome = await generateDocument(deps, documentId);
      deps.logger.info({ documentId, outcome, renderMs: Date.now() - started }, "document processed");
      return outcome;
    } catch (e) {
      deps.logger.warn({ documentId, attempt: job.attemptsMade + 1, err: (e as Error).message }, "document generation error");
      if (isFinalAttempt(job)) {
        await markDocumentFailed(deps.db, documentId);
        captureError(e, { documentId });
      }
      throw e;
    }
  };
}
