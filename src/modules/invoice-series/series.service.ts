import type { Db } from "../../infrastructure/database/prisma";
import { AppError } from "../../shared/errors/app.error";
import { toIsoDate } from "../../shared/utils/time";
import { formatDocumentNumber } from "./number-allocator.service";

export function listSeries(db: Db) {
  return db.invoiceSeries.findMany({
    orderBy: [{ fyCode: "desc" }, { documentType: "asc" }],
    take: 100,
    include: { reservations: { orderBy: { startNo: "asc" }, take: 200 } },
  });
}

export type RegisterEntry =
  | { seq: number; number: string; kind: "INVOICE" | "CREDIT_NOTE"; documentId: string; status: string; source: string; date: string; reservationId?: string }
  | { seq: number; number: string; kind: "RESERVED" | "VOIDED"; reservationId: string; note?: string | null }
  | { seq: number; number: string; kind: "UNACCOUNTED" };

/**
 * Every number of a series in order, with where it went. Paged by seq (keyset).
 * An UNACCOUNTED entry below the counter would indicate a numbering defect and is surfaced, not hidden.
 */
export async function seriesRegister(db: Db, seriesId: string, afterSeq: number, limit: number) {
  const series = await db.invoiceSeries.findUnique({ where: { id: seriesId } });
  if (!series) throw new AppError("NOT_FOUND", "Series not found");
  // A stream's range may start above 1 (operator-configured streams); nothing below it belongs to it.
  const from = Math.max(afterSeq + 1, series.startNumber);
  const to = Math.min(from - 1 + limit, series.nextNumber - 1);
  if (to < from) return { series, entries: [] as RegisterEntry[], nextCursor: null };

  const [invoices, creditNotes, reserved] = await Promise.all([
    series.documentType === "INVOICE"
      ? db.invoice.findMany({
          where: { seriesId, seq: { gte: from, lte: to } },
          select: { id: true, seq: true, number: true, status: true, invoiceDate: true, integration: { select: { code: true } } },
        })
      : Promise.resolve([]),
    series.documentType === "CREDIT_NOTE"
      ? db.creditNote.findMany({ where: { seriesId, seq: { gte: from, lte: to } }, select: { id: true, seq: true, number: true, noteDate: true, kind: true } })
      : Promise.resolve([]),
    db.reservedNumber.findMany({
      where: { seriesId, seq: { gte: from, lte: to } },
      select: { seq: true, state: true, reservationId: true, voidNote: true, invoiceId: true },
    }),
  ]);

  const bySeq = new Map<number, RegisterEntry>();
  const reservedBySeq = new Map(reserved.map((r) => [r.seq, r]));
  for (const i of invoices) {
    bySeq.set(i.seq, {
      seq: i.seq,
      number: i.number,
      kind: "INVOICE",
      documentId: i.id,
      status: i.status,
      source: i.integration?.code ?? "ADMIN",
      date: toIsoDate(i.invoiceDate),
      reservationId: reservedBySeq.get(i.seq)?.reservationId,
    });
  }
  for (const c of creditNotes) {
    bySeq.set(c.seq, {
      seq: c.seq,
      number: c.number,
      kind: "CREDIT_NOTE",
      documentId: c.id,
      status: c.kind,
      source: "CREDIT_NOTE",
      date: toIsoDate(c.noteDate),
    });
  }
  const entries: RegisterEntry[] = [];
  for (let seq = from; seq <= to; seq++) {
    const number = formatDocumentNumber(series.prefix, series.padWidth, seq);
    const doc = bySeq.get(seq);
    const r = reservedBySeq.get(seq);
    if (doc) entries.push(doc);
    else if (r && r.state === "VOIDED") entries.push({ seq, number, kind: "VOIDED", reservationId: r.reservationId, note: r.voidNote });
    else if (r) entries.push({ seq, number, kind: "RESERVED", reservationId: r.reservationId });
    else entries.push({ seq, number, kind: "UNACCOUNTED" });
  }
  // Reserved numbers at or beyond the counter are listed separately by the reservation endpoints.
  return { series, entries, nextCursor: to < series.nextNumber - 1 ? String(to) : null };
}
