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
  start_number: number;
  next_number: number;
  max_number: number;
  status: "ACTIVE" | "CLOSED";
  fy_code: string;
  /** performance.now() when the row lock was granted (instrumentation only). */
  locked_at?: number;
}

/** A sequence number taken by an atomic counter update; the series row stays locked until commit. */
export interface ClaimedSequence {
  id: string;
  prefix: string;
  pad_width: number;
  start_number: number;
  max_number: number;
  seq: number;
}

/**
 * Atomically takes the next sequence of an ACTIVE, non-exhausted series and advances its counter
 * in ONE statement. The UPDATE takes the row lock (held until commit). Under READ COMMITTED a
 * waiter re-evaluates the WHERE clause and the SET expression against the newly committed row, so
 * two transactions can never take the same counter value. Exhaustion (next_number > max_number)
 * is excluded before anything is allocated; the counter never wraps or resets.
 *
 *  - single stream: the default stream (0) of (supplier, type, FY); waits for its lock.
 *  - multi stream:  the lowest-numbered available stream no other transaction holds
 *                   (SKIP LOCKED), or with `wait` the lowest available stream, waiting for it.
 * Returns undefined when nothing was claimed (missing, exhausted, closed, or every stream busy).
 */
export async function claimNextSequence(
  tx: Tx,
  supplierId: string,
  documentType: DocumentType,
  fyCode: string,
  mode: { multi: boolean; wait: boolean },
): Promise<ClaimedSequence | undefined> {
  let rows: ClaimedSequence[];
  if (!mode.multi) {
    rows = await tx.$queryRaw<ClaimedSequence[]>`
      UPDATE "invoice_series" SET "next_number" = "next_number" + 1
       WHERE "supplier_id" = ${supplierId}::uuid AND "document_type" = ${documentType}::"DocumentType" AND "fy_code" = ${fyCode}
         AND "stream" = 0 AND "status" = 'ACTIVE' AND "next_number" <= "max_number"
      RETURNING "id", "prefix", "pad_width", "start_number", "max_number", "next_number" - 1 AS "seq"`;
  } else if (mode.wait) {
    rows = await tx.$queryRaw<ClaimedSequence[]>`
      UPDATE "invoice_series" s SET "next_number" = s."next_number" + 1
       WHERE s."id" = (
               SELECT c."id" FROM "invoice_series" c
                WHERE c."supplier_id" = ${supplierId}::uuid AND c."document_type" = ${documentType}::"DocumentType" AND c."fy_code" = ${fyCode}
                  AND c."status" = 'ACTIVE' AND c."next_number" <= c."max_number"
                ORDER BY c."stream" LIMIT 1 FOR UPDATE)
         AND s."status" = 'ACTIVE' AND s."next_number" <= s."max_number"
      RETURNING s."id", s."prefix", s."pad_width", s."start_number", s."max_number", s."next_number" - 1 AS "seq"`;
  } else {
    rows = await tx.$queryRaw<ClaimedSequence[]>`
      UPDATE "invoice_series" s SET "next_number" = s."next_number" + 1
       WHERE s."id" = (
               SELECT c."id" FROM "invoice_series" c
                WHERE c."supplier_id" = ${supplierId}::uuid AND c."document_type" = ${documentType}::"DocumentType" AND c."fy_code" = ${fyCode}
                  AND c."status" = 'ACTIVE' AND c."next_number" <= c."max_number"
                ORDER BY c."stream" LIMIT 1 FOR UPDATE SKIP LOCKED)
         AND s."status" = 'ACTIVE' AND s."next_number" <= s."max_number"
      RETURNING s."id", s."prefix", s."pad_width", s."start_number", s."max_number", s."next_number" - 1 AS "seq"`;
  }
  return rows[0];
}

/**
 * First sequence at or after `seq` that no reservation covers (open, used or voided: reserved
 * numbers never return to apps). One statement however many adjacent reservations there are
 * (reservation ranges never overlap, so the walk strictly advances and terminates).
 * Must run AFTER the series lock is held, as its own statement, so it sees every reservation
 * committed before the lock was granted (reservations are created under the same lock).
 */
export async function firstUnreservedFrom(tx: Tx, seriesId: string, seq: number): Promise<number> {
  const rows = await tx.$queryRaw<{ n: number }[]>`
    WITH RECURSIVE c(n) AS (
      SELECT ${seq}::integer
      UNION ALL
      SELECT r."end_no" + 1 FROM c
        JOIN "invoice_reservation" r ON r."series_id" = ${seriesId}::uuid AND c.n BETWEEN r."start_no" AND r."end_no"
    )
    SELECT max(n)::integer AS n FROM c`;
  return rows[0]?.n ?? seq;
}

/** Explains why nothing could be claimed: how many matching series exist and how many still have numbers. */
export async function seriesAvailability(
  tx: Tx,
  supplierId: string,
  documentType: DocumentType,
  fyCode: string,
  multi: boolean,
): Promise<{ total: number; available: number }> {
  const rows = await tx.$queryRaw<{ total: number; available: number }[]>`
    SELECT count(*)::integer AS total,
           (count(*) FILTER (WHERE "status" = 'ACTIVE' AND "next_number" <= "max_number"))::integer AS available
      FROM "invoice_series"
     WHERE "supplier_id" = ${supplierId}::uuid AND "document_type" = ${documentType}::"DocumentType" AND "fy_code" = ${fyCode}
       AND (${multi}::boolean OR "stream" = 0)`;
  return rows[0] ?? { total: 0, available: 0 };
}

/**
 * Creates the DEFAULT stream (0) of (supplier, type, FY) on first use (e.g. the first invoice
 * after 1 April) with explicit values, never column defaults. A pre-created row always wins.
 * With no conflict target every unique index and exclusion constraint is an arbiter: a
 * concurrent creator waits and then does nothing, and a prefix owned by another supplier (or an
 * overlapping operator-configured range) makes this a no-op. Returns true if this call inserted.
 */
export async function createDefaultSeries(
  tx: Tx,
  supplierId: string,
  documentType: DocumentType,
  fy: FinancialYear,
  prefix: string,
  padWidth: number,
  maxNumber: number,
): Promise<boolean> {
  const inserted = await tx.$executeRaw`
    INSERT INTO "invoice_series"
      ("id", "supplier_id", "document_type", "fy_code", "fy_start", "fy_end", "prefix", "stream", "pad_width", "start_number", "next_number", "max_number")
    VALUES (${randomUUID()}::uuid, ${supplierId}::uuid, ${documentType}::"DocumentType", ${fy.code}, ${fy.start}::date, ${fy.end}::date, ${prefix},
            0, ${padWidth}, 1, 1, ${maxNumber})
    ON CONFLICT DO NOTHING`;
  return inserted === 1;
}

/**
 * Locks the DEFAULT stream of (supplier, type, FY) FOR UPDATE, creating it on first use.
 * Used by reservations (which always reserve in the default stream). Issuance uses
 * claimNextSequence instead: one statement instead of lock + read + update.
 */
export async function lockSeries(
  tx: Tx,
  supplierId: string,
  documentType: DocumentType,
  fy: FinancialYear,
  prefix: string,
  defaults: { padWidth: number; maxNumber: number },
): Promise<LockedSeries> {
  const select = () => tx.$queryRaw<LockedSeries[]>`
    SELECT "id", "prefix", "pad_width", "start_number", "next_number", "max_number", "status", "fy_code"
      FROM "invoice_series"
     WHERE "supplier_id" = ${supplierId}::uuid AND "document_type" = ${documentType}::"DocumentType" AND "fy_code" = ${fy.code} AND "stream" = 0
       FOR UPDATE`;
  const waitStarted = performance.now();
  let rows = await select();
  if (!rows[0]) {
    await createDefaultSeries(tx, supplierId, documentType, fy, prefix, defaults.padWidth, defaults.maxNumber);
    rows = await select();
  }
  if (!rows[0]) {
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
    SELECT "id", "prefix", "pad_width", "start_number", "next_number", "max_number", "status", "fy_code", "fy_end", "supplier_id", "document_type"
      FROM "invoice_series" WHERE "id" = ${seriesId}::uuid FOR UPDATE`;
  return rows[0];
}

/** Moves a locked series' counter forward (the series guard trigger forbids moving it back). */
export async function advanceCounter(tx: Tx, seriesId: string, nextNumber: number): Promise<void> {
  await tx.$executeRaw`UPDATE "invoice_series" SET "next_number" = ${nextNumber} WHERE "id" = ${seriesId}::uuid`;
}
