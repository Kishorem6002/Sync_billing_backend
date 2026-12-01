import type { Db } from "../../infrastructure/database/prisma";
import type { Logger } from "../../infrastructure/monitoring/logger";
import { metrics } from "../../infrastructure/monitoring/metrics";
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

export interface RecoveryConfig {
  eventMs: number;
  documentMs: number;
  callbackMs: number;
  /** Rows of each kind examined per sweep. */
  batchSize: number;
}
export const DEFAULT_RECOVERY: RecoveryConfig = { eventMs: STUCK_EVENT_MS, documentMs: STUCK_DOCUMENT_MS, callbackMs: STUCK_CALLBACK_MS, batchSize: 200 };

/**
 * Recovery sweep. Redis/BullMQ is not durable storage: if a job is lost (Redis restart,
 * eviction, crash), PostgreSQL still shows the work as unfinished and it is re-published
 * here. Re-publication is safe because every processor is idempotent.
 */
export async function recoverySweep(deps: { db: Db; logger: Logger }, now = Date.now(), cfg: RecoveryConfig = DEFAULT_RECOVERY): Promise<Record<string, number>> {
  const before = (ms: number) => new Date(now - ms);
  const [events, invoices, notes, callbacks] = await Promise.all([
    deps.db.integrationEvent.findMany({
      where: { status: { in: ["ACCEPTED", "PROCESSING"] }, updatedAt: { lt: before(cfg.eventMs) } },
      select: { id: true },
      take: cfg.batchSize,
    }),
    deps.db.invoice.findMany({ where: { documentStatus: "PENDING", issuedAt: { lt: before(cfg.documentMs) } }, select: { id: true }, take: cfg.batchSize }),
    deps.db.creditNote.findMany({ where: { documentStatus: "PENDING", issuedAt: { lt: before(cfg.documentMs) } }, select: { id: true }, take: cfg.batchSize }),
    deps.db.callback.findMany({ where: { status: "PENDING", updatedAt: { lt: before(cfg.callbackMs) } }, select: { id: true }, take: cfg.batchSize }),
  ]);
  const counts = { events: 0, documents: 0, callbacks: 0 };
  // At most one re-publication per aggregate per threshold, across all worker replicas.
  for (const e of events) if (await requeue(deps.db, "PROCESS_EVENT", e.id, cfg.eventMs, now)) counts.events++;
  for (const d of [...invoices, ...notes]) if (await requeue(deps.db, "RENDER_PDF", d.id, cfg.documentMs, now)) counts.documents++;
  for (const c of callbacks) if (await requeue(deps.db, "SEND_CALLBACK", c.id, cfg.callbackMs, now)) counts.callbacks++;
  for (const [k, v] of Object.entries(counts)) if (v) metrics.inc("recovery_requeued_total", { kind: k }, v);
  // Touch events so the next sweep waits a full threshold again.
  if (events.length) await deps.db.integrationEvent.updateMany({ where: { id: { in: events.map((e) => e.id) } }, data: { updatedAt: new Date(now) } });
  if (callbacks.length) await deps.db.callback.updateMany({ where: { id: { in: callbacks.map((c) => c.id) } }, data: { updatedAt: new Date(now) } });
  if (counts.events + counts.documents + counts.callbacks > 0) deps.logger.warn(counts, "recovered stuck work");
  return counts;
}

export function startRetryScheduler(deps: { db: Db; logger: Logger }, intervalMs = MIN, cfg: RecoveryConfig = DEFAULT_RECOVERY): Scheduler {
  let stopped = false;
  let lastReservationSweep = 0;
  let running: Promise<void> = Promise.resolve();

  const run = async () => {
    await recoverySweep(deps, Date.now(), cfg);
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
  // The next sweep is scheduled only after the previous one finished: a sweep that outlasts the
  // interval (slow database, large backlog) never stacks further sweeps behind it. A fixed
  // setInterval appending to a promise chain grew without bound in exactly that case.
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = run()
        .catch((e) => deps.logger.error({ err: (e as Error).message }, "retry sweep failed"))
        .finally(schedule);
    }, intervalMs);
  };
  schedule();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
