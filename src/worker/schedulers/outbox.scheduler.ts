import type { DispatcherDeps } from "../../modules/outbox/outbox.dispatcher";
import { drainOutbox } from "../processors/outbox.processor";

export interface Scheduler {
  stop(): Promise<void>;
}

/**
 * Polls the outbox every `intervalMs` without overlapping runs. Safe to run in several
 * worker replicas (rows are claimed with SKIP LOCKED + lease).
 */
export function startOutboxScheduler(deps: DispatcherDeps, intervalMs = 500): Scheduler {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  const tick = () => {
    running = drainOutbox(deps)
      .then(() => undefined)
      .catch((e) => deps.logger.error({ err: (e as Error).message }, "outbox dispatch failed"))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  };
  tick();

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
