import { randomUUID } from "node:crypto";
import type { DocumentType } from "../../generated/prisma/enums";
import type { Tx } from "../../infrastructure/database/transaction";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { AppError } from "../../shared/errors/app.error";
import type { FinancialYear } from "../../shared/utils/time";

export interface LockedSeries {
  id: string;
  prefix: string;
  pad_width: number;
  next_number: number;
  max_number: number;
  status: "ACTIVE" | "CLOSED";
  fy_code: string;
  /** performance.now() when the row lock was granted (instrumentation only). */
  locked_at?: number;
}

/**
 * Returns the series row for (supplier, document type, FY) locked FOR UPDATE, creating it
 * on first use (e.g. the first invoice after 1 April). Every issuer of the series queues
 * on this lock, which is what makes numbering gapless and consecutive.
 */
export async function lockSeries(tx: Tx, supplierId: string, documentType: DocumentType, fy: FinancialYear, prefix: string): Promise<LockedSeries> {
  // No conflict target: EVERY unique index (the (supplier, type, FY) key and the prefix) is an
  // arbiter. With a single named target, two transactions creating the same new series at once
  // (e.g. the first invoices after 1 April on several workers) made the loser fail on the prefix
  // index instead of waiting and doing nothing; that surfaced as a false SERIES_CONFLICT.
  await tx.$executeRaw`
    INSERT INTO "invoice_series" ("id", "supplier_id", "document_type", "fy_code", "fy_start", "fy_end", "prefix")
    VALUES (${randomUUID()}::uuid, ${supplierId}::uuid, ${documentType}::"DocumentType", ${fy.code}, ${fy.start}::date, ${fy.end}::date, ${prefix})
    ON CONFLICT DO NOTHING`;
  // The wait measured here is time spent queued behind other issuers of the same series.
  const waitStarted = performance.now();
  const rows = await tx.$queryRaw<LockedSeries[]>`
    SELECT "id", "prefix", "pad_width", "next_number", "max_number", "status", "fy_code"
      FROM "invoice_series"
     WHERE "supplier_id" = ${supplierId}::uuid AND "document_type" = ${documentType}::"DocumentType" AND "fy_code" = ${fy.code}
       FOR UPDATE`;
  if (!rows[0]) {
    // Nothing was inserted and no series exists for this supplier: the prefix belongs to another
    // supplier's series (design record v1.4: ONE shared series per prefix and FY). A second
    // supplier must never open a parallel counter that would hand out the same numbers; this is a
    // configuration error, not retryable.
    metrics.inc("series_conflict_total", { doc: documentType });
    throw new AppError("SERIES_CONFLICT", `Series prefix ${prefix} already belongs to another supplier's series`);
  }
  const lockedAt = performance.now();
  metrics.observe("series_lock_wait_ms", lockedAt - waitStarted, { doc: documentType });
  return { ...rows[0], locked_at: lockedAt };
}

export async function lockSeriesById(
  tx: Tx,
  seriesId: string,
): Promise<(LockedSeries & { fy_end: Date; supplier_id: string; document_type: DocumentType }) | undefined> {
  const rows = await tx.$queryRaw<(LockedSeries & { fy_end: Date; supplier_id: string; document_type: DocumentType })[]>`
    SELECT "id", "prefix", "pad_width", "next_number", "max_number", "status", "fy_code", "fy_end", "supplier_id", "document_type"
      FROM "invoice_series" WHERE "id" = ${seriesId}::uuid FOR UPDATE`;
  return rows[0];
}

/** End of the reservation containing `seq` in this series, regardless of reservation state. */
export async function reservationEndCovering(tx: Tx, seriesId: string, seq: number): Promise<number | null> {
  const rows = await tx.$queryRaw<{ end_no: number }[]>`
    SELECT "end_no" FROM "invoice_reservation"
     WHERE "series_id" = ${seriesId}::uuid AND "start_no" <= ${seq} AND "end_no" >= ${seq}
     LIMIT 1`;
  return rows[0]?.end_no ?? null;
}

export async function advanceCounter(tx: Tx, seriesId: string, nextNumber: number): Promise<void> {
  await tx.$executeRaw`UPDATE "invoice_series" SET "next_number" = ${nextNumber} WHERE "id" = ${seriesId}::uuid`;
}
