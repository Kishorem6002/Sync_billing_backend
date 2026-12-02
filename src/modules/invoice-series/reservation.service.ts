import { z } from "zod";
import type { Db } from "../../infrastructure/database/prisma";
import { isExclusionViolation, withTransaction, type Tx } from "../../infrastructure/database/transaction";
import { AppError } from "../../shared/errors/app.error";
import { financialYearOf, parseFyCode, toIsoDate } from "../../shared/utils/time";
import { adminAudit, audit, type AdminActor } from "../audit/audit.service";
import { defaultSeriesShape, SEQUENCE_MAX, seriesPrefix } from "./number-allocator.service";
import { lockSeries } from "./series.repository";

/** Upper bound per reservation keeps the per-number register small and intentional. */
export const MAX_RESERVATION_SIZE = 1000;

export const createReservationSchema = z
  .strictObject({
    fyCode: z
      .string()
      .regex(/^\d{4}$/)
      .optional(),
    supplierId: z.uuid().optional(),
    startNo: z.number().int().min(1).max(SEQUENCE_MAX),
    endNo: z.number().int().min(1).max(SEQUENCE_MAX),
    purpose: z.string().trim().min(3).max(200),
  })
  .refine((v) => v.endNo >= v.startNo, { message: "endNo must be >= startNo", path: ["endNo"] })
  .refine((v) => v.endNo - v.startNo + 1 <= MAX_RESERVATION_SIZE, { message: `at most ${MAX_RESERVATION_SIZE} numbers`, path: ["endNo"] });

export const voidReservedSchema = z.strictObject({
  seqs: z.array(z.number().int().min(1)).min(1).max(MAX_RESERVATION_SIZE).optional(),
  note: z.string().trim().min(3).max(300),
});

async function defaultSupplier(db: Db | Tx): Promise<string> {
  const s = await db.supplier.findFirst({ where: { isDefault: true }, select: { id: true } });
  if (!s) throw new AppError("SUPPLIER_NOT_CONFIGURED", "No default supplier is configured");
  return s.id;
}

/**
 * Reserves future invoice numbers. Under the series lock: the range must start at or after
 * the next number apps would get (so nothing in it can have been issued). Overlaps are
 * rejected by the database exclusion constraint.
 */
export async function createReservation(db: Db, actor: AdminActor, brandPrefix: string, input: z.infer<typeof createReservationSchema>, now = new Date()) {
  const fy = input.fyCode ? parseFyCode(input.fyCode) : financialYearOf(now);
  if (fy.end < financialYearOf(now).start) throw new AppError("RESERVATION_NOT_FUTURE", "Cannot reserve in a past financial year");
  const supplierId = input.supplierId ?? (await defaultSupplier(db));
  try {
    return await withTransaction(db, async (tx) => {
      // Reservations always live in the default stream (0) of the FY.
      const prefix = seriesPrefix(brandPrefix, fy.code);
      const series = await lockSeries(tx, supplierId, "INVOICE", fy, prefix, defaultSeriesShape(prefix));
      if (series.status !== "ACTIVE") throw new AppError("CONFLICT", "Series is closed");
      if (input.startNo < series.next_number) {
        throw new AppError("RESERVATION_NOT_FUTURE", `Only future numbers can be reserved; the next number is ${series.next_number}`);
      }
      if (input.endNo > series.max_number) throw new AppError("VALIDATION_FAILED", `Series maximum is ${series.max_number}`);
      const reservation = await tx.invoiceReservation.create({
        data: { seriesId: series.id, startNo: input.startNo, endNo: input.endNo, purpose: input.purpose, createdById: actor.adminId },
      });
      await tx.reservedNumber.createMany({
        data: Array.from({ length: input.endNo - input.startNo + 1 }, (_, i) => ({
          reservationId: reservation.id,
          seriesId: series.id,
          seq: input.startNo + i,
        })),
      });
      await adminAudit(tx, actor, "RESERVATION_CREATED", "invoice_reservation", reservation.id, {
        fyCode: fy.code,
        startNo: input.startNo,
        endNo: input.endNo,
        purpose: input.purpose,
      });
      return reservation;
    });
  } catch (e) {
    if (isExclusionViolation(e)) throw new AppError("RESERVATION_OVERLAP", "The range overlaps an existing reservation");
    throw e;
  }
}

/**
 * Locks the reservation (serialising concurrent uses of it) and returns its lowest
 * still-RESERVED number. The caller issues the invoice in the same transaction.
 */
export async function takeNextReservedNumber(tx: Tx, reservationId: string, now: Date) {
  const res = await tx.$queryRaw<{ id: string; series_id: string; status: string }[]>`
    SELECT "id", "series_id", "status" FROM "invoice_reservation" WHERE "id" = ${reservationId}::uuid FOR UPDATE`;
  const reservation = res[0];
  if (!reservation) throw new AppError("NOT_FOUND", "Reservation not found");
  const series = await tx.invoiceSeries.findUniqueOrThrow({ where: { id: reservation.series_id } });
  // A reserved number belongs to its financial year; using it later would mis-date the invoice.
  if (series.fyCode !== financialYearOf(now).code) {
    throw new AppError("NO_RESERVED_NUMBER", `Reservation belongs to FY ${series.fyCode}; it can only be used within that year`);
  }
  const next = await tx.reservedNumber.findFirst({
    where: { reservationId, state: "RESERVED" },
    orderBy: { seq: "asc" },
  });
  if (!next) throw new AppError("NO_RESERVED_NUMBER", "No reserved numbers left in this reservation");
  return { reservedNumber: next, series };
}

export async function markReservedUsed(tx: Tx, reservedNumberId: string, reservationId: string, invoiceId: string, actorId: string) {
  await tx.reservedNumber.update({
    where: { id: reservedNumberId },
    data: { state: "USED", invoiceId, closedById: actorId, closedAt: new Date() },
  });
  await closeIfExhausted(tx, reservationId);
}

async function closeIfExhausted(tx: Tx, reservationId: string) {
  const open = await tx.reservedNumber.count({ where: { reservationId, state: "RESERVED" } });
  if (open === 0) await tx.invoiceReservation.update({ where: { id: reservationId }, data: { status: "CLOSED", closedAt: new Date() } });
}

/** Voids reserved numbers that will not be used. Voided numbers never return to apps. */
export async function voidReservedNumbers(db: Db, actor: AdminActor, reservationId: string, input: z.infer<typeof voidReservedSchema>) {
  return withTransaction(db, async (tx) => {
    const res = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "invoice_reservation" WHERE "id" = ${reservationId}::uuid FOR UPDATE`;
    if (!res[0]) throw new AppError("NOT_FOUND", "Reservation not found");
    const where = { reservationId, state: "RESERVED" as const, ...(input.seqs && { seq: { in: input.seqs } }) };
    const targets = await tx.reservedNumber.findMany({ where, select: { seq: true } });
    if (input.seqs && targets.length !== new Set(input.seqs).size) {
      throw new AppError("CONFLICT", "Some numbers are not in this reservation or are already used or voided");
    }
    if (targets.length === 0) throw new AppError("CONFLICT", "No reserved numbers to void");
    await tx.reservedNumber.updateMany({
      where,
      data: { state: "VOIDED", voidNote: input.note, closedById: actor.adminId, closedAt: new Date() },
    });
    await closeIfExhausted(tx, reservationId);
    await adminAudit(tx, actor, "RESERVED_NUMBERS_VOIDED", "invoice_reservation", reservationId, {
      seqs: targets.map((t) => t.seq),
      note: input.note,
    });
    return { voided: targets.map((t) => t.seq) };
  });
}

/**
 * ASSUMED (decision B-06): reservations end with the financial year, so numbers still
 * RESERVED after their FY has ended are voided automatically and audited as SYSTEM.
 */
export async function voidExpiredReservations(db: Db, now = new Date()): Promise<number> {
  const currentFyStart = financialYearOf(now).start;
  const expired = await db.invoiceReservation.findMany({
    where: { status: "OPEN", series: { fyEnd: { lt: currentFyStart } } },
    select: { id: true, series: { select: { fyCode: true } } },
    take: 100,
  });
  let total = 0;
  for (const r of expired) {
    total += await withTransaction(db, async (tx) => {
      const note = `Auto-voided: financial year ${r.series.fyCode} ended (${toIsoDate(currentFyStart)})`;
      const { count } = await tx.reservedNumber.updateMany({
        where: { reservationId: r.id, state: "RESERVED" },
        data: { state: "VOIDED", voidNote: note, closedAt: now },
      });
      await tx.invoiceReservation.update({ where: { id: r.id }, data: { status: "CLOSED", closedAt: now } });
      await audit(tx, { actorType: "SYSTEM", action: "RESERVATION_AUTO_VOIDED", entityType: "invoice_reservation", entityId: r.id, details: { count, note } });
      return count;
    });
  }
  return total;
}
