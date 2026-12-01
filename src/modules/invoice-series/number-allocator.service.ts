import type { DocumentType } from "../../generated/prisma/enums";
import type { Tx } from "../../infrastructure/database/transaction";
import { AppError } from "../../shared/errors/app.error";
import type { FinancialYear } from "../../shared/utils/time";
import { advanceCounter, lockSeries, reservationEndCovering, type LockedSeries } from "./series.repository";

export interface AllocatedNumber {
  seriesId: string;
  seq: number;
  number: string;
  /** performance.now() when the series row lock was granted; the lock is held until commit. */
  lockedAt?: number;
}

export const formatDocumentNumber = (prefix: string, padWidth: number, seq: number) => `${prefix}${String(seq).padStart(padWidth, "0")}`;

/** "EFIQ" + FY "2627" -> "EFIQ/2627/" (15 chars with a 5-digit counter, within the 16-char GST limit). */
export const seriesPrefix = (brand: string, fyCode: string) => `${brand}/${fyCode}/`;

/**
 * Takes the next free number of an already-locked series: skips any number inside a
 * reservation (open, used or voided: reserved numbers never return to apps), then moves
 * the counter past it. Must run in the transaction that inserts the document, so a
 * rollback releases the number with no gap.
 */
export async function allocateFromLocked(tx: Tx, series: LockedSeries): Promise<AllocatedNumber> {
  if (series.status !== "ACTIVE") throw new AppError("SERIES_EXHAUSTED", `Series ${series.prefix} is closed`);
  let candidate = series.next_number;
  // Bounded: each iteration jumps past a whole reservation.
  for (;;) {
    const end = await reservationEndCovering(tx, series.id, candidate);
    if (end === null) break;
    candidate = end + 1;
  }
  if (candidate > series.max_number) {
    throw new AppError("SERIES_EXHAUSTED", `Series ${series.prefix} has no numbers left (max ${series.max_number})`);
  }
  await advanceCounter(tx, series.id, candidate + 1);
  return { seriesId: series.id, seq: candidate, number: formatDocumentNumber(series.prefix, series.pad_width, candidate), lockedAt: series.locked_at };
}

export async function allocateNumber(tx: Tx, supplierId: string, documentType: DocumentType, fy: FinancialYear, brandPrefix: string): Promise<AllocatedNumber> {
  const series = await lockSeries(tx, supplierId, documentType, fy, seriesPrefix(brandPrefix, fy.code));
  return allocateFromLocked(tx, series);
}
