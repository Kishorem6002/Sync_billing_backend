import type { DocumentType } from "../../generated/prisma/enums";
import type { Tx } from "../../infrastructure/database/transaction";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { AppError } from "../../shared/errors/app.error";
import type { FinancialYear } from "../../shared/utils/time";
import { advanceCounter, claimNextSequence, createDefaultSeries, firstUnreservedFrom, seriesAvailability, type ClaimedSequence } from "./series.repository";

export interface AllocatedNumber {
  seriesId: string;
  seq: number;
  number: string;
  /** performance.now() when the series row lock was granted; the lock is held until commit. */
  lockedAt?: number;
}

/**
 * Numbering rules (enforced again by database constraints, migration 20261207000000):
 * the sequence is printed with a MINIMUM width of 5 and never exceeds 6 digits, and a complete
 * document number never exceeds 16 characters (CGST Rule 46(b)).
 */
export const SEQUENCE_MIN_WIDTH = 5;
export const SEQUENCE_MAX = 999_999;
export const DOCUMENT_NUMBER_MAX_LENGTH = 16;

/**
 * Prefix + sequence at minimum width: 42 -> "EFIQ/2627/00042", 100000 -> "EFIQ/2627/100000".
 * Never truncates or wraps: an out-of-range sequence or an over-long result throws.
 */
export function formatDocumentNumber(prefix: string, padWidth: number, seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 1 || seq > SEQUENCE_MAX) throw new RangeError(`Sequence ${seq} is outside 1..${SEQUENCE_MAX}`);
  const number = `${prefix}${String(seq).padStart(padWidth, "0")}`;
  if (number.length > DOCUMENT_NUMBER_MAX_LENGTH) throw new RangeError(`Document number ${number} exceeds ${DOCUMENT_NUMBER_MAX_LENGTH} characters`);
  return number;
}

/** "EFIQ" + FY "2627" -> "EFIQ/2627/" (10 characters, leaving room for 6 digits within 16). */
export const seriesPrefix = (brand: string, fyCode: string) => `${brand}/${fyCode}/`;

/**
 * Largest sequence a series with this prefix may use: at most 999999 and never more digits than
 * the 16-character limit leaves. 0 when not even a 5-digit sequence fits (a configuration error).
 */
export function maxSequenceForPrefix(prefix: string): number {
  const room = DOCUMENT_NUMBER_MAX_LENGTH - prefix.length;
  if (room < SEQUENCE_MIN_WIDTH) return 0;
  return Math.min(SEQUENCE_MAX, 10 ** room - 1);
}

/** Defaults for a default stream created on first use; throws if the prefix leaves no room for 5 digits. */
export function defaultSeriesShape(prefix: string): { padWidth: number; maxNumber: number } {
  const maxNumber = maxSequenceForPrefix(prefix);
  if (maxNumber === 0) {
    throw new AppError(
      "SERIES_CONFLICT",
      `Series prefix ${prefix} leaves no room for a ${SEQUENCE_MIN_WIDTH}-digit sequence within ${DOCUMENT_NUMBER_MAX_LENGTH} characters`,
    );
  }
  return { padWidth: SEQUENCE_MIN_WIDTH, maxNumber };
}

export interface AllocateOptions {
  /**
   * Use every ACTIVE operator-configured stream of (supplier, type, FY) instead of the default
   * stream only. Off unless INVOICE_MULTI_SERIES_ENABLED (pending business/legal approval).
   * Applies to invoices only; credit notes always use their default stream.
   */
  multiSeries?: boolean;
}

/** Skips reserved numbers after the claim; the row is already locked by this transaction. */
async function finishClaim(tx: Tx, claimed: ClaimedSequence, lockedAt: number): Promise<AllocatedNumber> {
  const seq = await firstUnreservedFrom(tx, claimed.id, claimed.seq);
  if (seq !== claimed.seq) {
    // Exhaustion is checked BEFORE moving past the reservation; throwing rolls back the claim.
    if (seq > claimed.max_number) {
      throw new AppError("SERIES_EXHAUSTED", `Series ${claimed.prefix} has no numbers left (max ${claimed.max_number})`);
    }
    await advanceCounter(tx, claimed.id, seq + 1);
  }
  return { seriesId: claimed.id, seq, number: formatDocumentNumber(claimed.prefix, claimed.pad_width, seq), lockedAt };
}

/**
 * Allocates the next document number inside the caller's transaction (which inserts the document),
 * so a rollback releases the number with no gap. PostgreSQL is the only authority.
 *
 * Fast path: one UPDATE ... RETURNING takes the lock and advances the counter, then one statement
 * skips reserved numbers (2 round trips with the lock held; previously SELECT FOR UPDATE +
 * reservation probe(s) + UPDATE, plus an INSERT attempt on every call).
 * Slow paths (rare): create the default stream on first use, wait for a busy stream, or report
 * exhaustion. Streams other than the default are never created here.
 */
export async function allocateNumber(
  tx: Tx,
  supplierId: string,
  documentType: DocumentType,
  fy: FinancialYear,
  brandPrefix: string,
  opts: AllocateOptions = {},
): Promise<AllocatedNumber> {
  const prefix = seriesPrefix(brandPrefix, fy.code);
  const multi = documentType === "INVOICE" && !!opts.multiSeries;
  const waitStarted = performance.now();
  let created = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const claimed = await claimNextSequence(tx, supplierId, documentType, fy.code, { multi, wait: !multi || attempt > 0 });
    if (claimed) {
      const lockedAt = performance.now();
      metrics.observe("series_lock_wait_ms", lockedAt - waitStarted, { doc: documentType });
      return finishClaim(tx, claimed, lockedAt);
    }
    const { total, available } = await seriesAvailability(tx, supplierId, documentType, fy.code, multi);
    if (total === 0) {
      if (created) break;
      created = true;
      // First use of this FY: only the default stream is ever created automatically.
      const shape = defaultSeriesShape(prefix);
      const inserted = await createDefaultSeries(tx, supplierId, documentType, fy, prefix, shape.padWidth, shape.maxNumber);
      if (!inserted && (await seriesAvailability(tx, supplierId, documentType, fy.code, multi)).total === 0) break;
      continue;
    }
    if (available === 0) {
      throw new AppError("SERIES_EXHAUSTED", `Series ${prefix} has no numbers left in financial year ${fy.code}`);
    }
    // Multi-stream: every available stream was busy (SKIP LOCKED); the next attempt waits.
  }
  if ((await seriesAvailability(tx, supplierId, documentType, fy.code, multi)).total === 0) {
    // Nothing was inserted and no series exists for this supplier: the prefix belongs to another
    // supplier's series. A second supplier must never open a parallel counter on the same prefix.
    metrics.inc("series_conflict_total", { doc: documentType });
    throw new AppError("SERIES_CONFLICT", `Series prefix ${prefix} already belongs to another supplier's series`);
  }
  // Streams exist and have numbers but could not be claimed repeatedly: transient contention.
  throw new AppError("SERIES_BUSY", `Series ${prefix} is busy; retry`);
}
