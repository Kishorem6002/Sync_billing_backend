import type { Db } from "../../infrastructure/database/prisma";
import type { Logger } from "../../infrastructure/monitoring/logger";
import { captureError } from "../../infrastructure/monitoring/sentry";
import { purgeExpiredRefreshTokens } from "../../modules/auth/refresh-token.repository";
import { voidExpiredReservations } from "../../modules/invoice-series/reservation.service";
import { outboxLagSeconds } from "../../modules/outbox/outbox.repository";
import { requeue } from "../../modules/outbox/outbox.service";
import type { Scheduler } from "./outbox.scheduler";

const MIN = 60_000;
/** Thresholds exceed the longest legitimate BullMQ backoff for each kind of work. */
export const STUCK_EVENT_MS = 30 * MIN;
export const STUCK_DOCUMENT_MS = 30 * MIN;
export const STUCK_CALLBACK_MS = 3 * 60 * MIN;
export const OUTBOX_LAG_ALERT_SECONDS = 120;

/**
 * Recovery sweep. Redis/BullMQ is not durable storage: if a job is lost (Redis restart,
 * eviction, crash), PostgreSQL still shows the work as unfinished and it is re-published
 * here. Re-publication is safe because every processor is idempotent.
 */
export async function recoverySweep(deps: { db: Db; logger: Logger }, now = Date.now()): Promise<Record<string, number>> {
  const before = (ms: number) => new Date(now - ms);
  const [events, invoices, notes, callbacks] = await Promise.all([
    deps.db.integrationEvent.findMany({
      where: { status: { in: ["ACCEPTED", "PROCESSING"] }, updatedAt: { lt: before(STUCK_EVENT_MS) } },
      select: { id: true },
      take: 200,
    }),
    deps.db.invoice.findMany({ where: { documentStatus: "PENDING", issuedAt: { lt: before(STUCK_DOCUMENT_MS) } }, select: { id: true }, take: 200 }),
    deps.db.creditNote.findMany({ where: { documentStatus: "PENDING", issuedAt: { lt: before(STUCK_DOCUMENT_MS) } }, select: { id: true }, take: 200 }),
    deps.db.callback.findMany({ where: { status: "PENDING", updatedAt: { lt: before(STUCK_CALLBACK_MS) } }, select: { id: true }, take: 200 }),
  ]);
  const counts = { events: 0, documents: 0, callbacks: 0 };
  for (const e of events) if (await requeue(deps.db, "PROCESS_EVENT", e.id)) counts.events++;
  for (const d of [...invoices, ...notes]) if (await requeue(deps.db, "RENDER_PDF", d.id)) counts.documents++;
  for (const c of callbacks) if (await requeue(deps.db, "SEND_CALLBACK", c.id)) counts.callbacks++;
  // Touch events so the next sweep waits a full threshold again.
  if (events.length) await deps.db.integrationEvent.updateMany({ where: { id: { in: events.map((e) => e.id) } }, data: { updatedAt: new Date(now) } });
  if (callbacks.length) await deps.db.callback.updateMany({ where: { id: { in: callbacks.map((c) => c.id) } }, data: { updatedAt: new Date(now) } });
  if (counts.events + counts.documents + counts.callbacks > 0) deps.logger.warn(counts, "recovered stuck work");
  return counts;
}

export function startRetryScheduler(deps: { db: Db; logger: Logger }, intervalMs = MIN): Scheduler {
  let stopped = false;
  let lastReservationSweep = 0;
  let running: Promise<void> = Promise.resolve();

  const run = async () => {
    await recoverySweep(deps);
    const lag = await outboxLagSeconds(deps.db);
    if (lag > OUTBOX_LAG_ALERT_SECONDS) {
      deps.logger.error({ outboxLagSeconds: lag }, "ALERT outbox lag");
      captureError(new Error(`Outbox lag ${lag}s exceeds ${OUTBOX_LAG_ALERT_SECONDS}s`), { alert: "outbox_lag" });
    }
    if (Date.now() - lastReservationSweep > 60 * MIN) {
      lastReservationSweep = Date.now();
      const voided = await voidExpiredReservations(deps.db);
      if (voided) deps.logger.warn({ voided }, "auto-voided reserved numbers of a closed financial year");
      const purged = await purgeExpiredRefreshTokens(deps.db);
      if (purged) deps.logger.info({ purged }, "purged expired admin refresh tokens");
    }
  };
  const timer = setInterval(() => {
    if (stopped) return;
    running = running.then(run).catch((e) => deps.logger.error({ err: (e as Error).message }, "retry sweep failed"));
  }, intervalMs);

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
