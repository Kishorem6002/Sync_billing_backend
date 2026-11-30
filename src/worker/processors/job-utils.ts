import type { Job } from "bullmq";

/** True when this run is the last attempt BullMQ will make for the job. */
export const isFinalAttempt = (job: Pick<Job, "attemptsMade" | "opts">) => job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
