import { OUTBOX_BATCH_SIZE } from "../../shared/config/constants";
import { dispatchOnce, type DispatcherDeps } from "../../modules/outbox/outbox.dispatcher";

/** Drains committed outbox rows into BullMQ, batch by batch, until none are due (bounded per run). */
export async function drainOutbox(deps: DispatcherDeps, maxBatches = 20): Promise<number> {
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const n = await dispatchOnce(deps);
    total += n;
    if (n < OUTBOX_BATCH_SIZE) break;
  }
  return total;
}
