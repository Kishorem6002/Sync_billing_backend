import type { Job } from "bullmq";
import type { Logger } from "../../infrastructure/monitoring/logger";
import { captureError } from "../../infrastructure/monitoring/sentry";
import type { CallbackJob } from "../../infrastructure/queues/queue.types";
import { deliverCallback, type CallbackDeps, type DeliveryOutcome } from "../../modules/callbacks/callback.service";
import { isFinalAttempt } from "./job-utils";

/** One signed delivery attempt per run; a non-2xx answer throws so BullMQ backs off and retries. */
export function callbackProcessor(deps: CallbackDeps & { logger: Logger }) {
  return async (job: Job<CallbackJob>): Promise<DeliveryOutcome> => {
    const { callbackId } = job.data;
    const final = isFinalAttempt(job);
    const outcome = await deliverCallback(deps, callbackId, final);
    deps.logger.info({ callbackId, outcome, attempt: job.attemptsMade + 1 }, "callback attempt");
    if (outcome === "RETRY") throw new Error(`Callback ${callbackId} not acknowledged; will retry`);
    if (outcome === "FAILED") captureError(new Error(`Callback ${callbackId} failed permanently`), { callbackId });
    return outcome;
  };
}
