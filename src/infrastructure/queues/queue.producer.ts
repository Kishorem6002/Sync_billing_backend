import type { QueueRegistry } from "./queue.registry";
import type { QueueName } from "./queue.types";

/** Publishes a job keyed by a stable ID so re-publication is a no-op while the job is retained. */
export interface JobPublisher {
  publish(queue: QueueName, jobId: string, data: object): Promise<void>;
}

export class BullJobPublisher implements JobPublisher {
  constructor(private readonly queues: QueueRegistry) {}

  async publish(queue: QueueName, jobId: string, data: object): Promise<void> {
    await this.queues[queue].add(queue, data, { jobId });
  }
}
