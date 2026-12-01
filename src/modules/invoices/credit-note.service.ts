import { z } from "zod";
import type { Db } from "../../infrastructure/database/prisma";
import { isUniqueViolation, withTransaction, type Tx } from "../../infrastructure/database/transaction";
import { IDEMPOTENCY_KEY_PATTERN } from "../../shared/config/constants";
import { AppError, isAppError } from "../../shared/errors/app.error";
import { isMoneyString, parseMoney } from "../../shared/utils/money";
import { financialYearOf, istDateOnly } from "../../shared/utils/time";
import { creditNoteRequestSchema } from "../../shared/validators/invoice-request.schema";
import { adminAudit, audit, type AdminActor } from "../audit/audit.service";
import { createCallbackInTx } from "../callbacks/callback.repository";
import { allocateNumber } from "../invoice-series/number-allocator.service";
import { insertOutbox } from "../outbox/outbox.repository";
import { lineTax } from "./invoice-calculator.service";
import { lockEvent, lockInvoice } from "./invoice.repository";
import { failEvent, type IssuanceDeps, type ProcessOutcome } from "./invoice.service";

/**
 * Credit notes reverse all or part of an issued invoice. The original invoice keeps its
 * number; once fully credited it becomes CANCELLED.
 *
 * ASSUMED pending decision B-05:
 *  - credit notes use their own consecutive series per supplier and FY: "<CN prefix>/<FY>/00001"
 *  - PARTIAL credit notes name the taxable value to credit per original line; tax is computed
 *    at that line's original rate and supply type, capped at what remains uncredited
 *  - the note is dated and numbered in the FY of issue
 */

export interface CreditRequest {
  invoiceId: string;
  kind: "FULL" | "PARTIAL";
  reason: string;
  lines?: Array<{ line_no: number; taxable_value: string }>;
  refundReference?: string | null;
  expectedTotal?: string;
  eventId?: string | null;
  adminRequestKey?: string | null;
  actorId?: string | null;
}

interface CreditLineCalc {
  invoiceLineId: string;
  taxableValue: bigint;
  gstRateBp: number;
  cgstAmount: bigint;
  sgstAmount: bigint;
  igstAmount: bigint;
  totalAmount: bigint;
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);

async function creditedPerLine(tx: Tx, invoiceId: string) {
  const rows = await tx.creditNoteLine.groupBy({
    by: ["invoiceLineId"],
    where: { creditNote: { invoiceId } },
    _sum: { taxableValue: true, cgstAmount: true, sgstAmount: true, igstAmount: true },
  });
  return new Map(
    rows.map((r) => [
      r.invoiceLineId,
      { taxable: r._sum.taxableValue ?? 0n, cgst: r._sum.cgstAmount ?? 0n, sgst: r._sum.sgstAmount ?? 0n, igst: r._sum.igstAmount ?? 0n },
    ]),
  );
}

/** Core issuance inside the caller's transaction. */
export async function issueCreditNoteInTx(tx: Tx, deps: IssuanceDeps, req: CreditRequest, now: Date) {
  const invoice = await lockInvoice(tx, req.invoiceId);
  if (!invoice) throw new AppError("NOT_FOUND", "Invoice not found");
  if (invoice.status === "CANCELLED") throw new AppError("INVOICE_CANCELLED", "Invoice is already fully credited or cancelled");

  const credited = await creditedPerLine(tx, invoice.id);
  const zero = { taxable: 0n, cgst: 0n, sgst: 0n, igst: 0n };
  const intra = invoice.supplyType === "INTRA_STATE";
  const lines: CreditLineCalc[] = [];

  const remainingOf = (l: (typeof invoice.lines)[number]) => {
    const c = credited.get(l.id) ?? zero;
    return { taxable: l.taxableValue - c.taxable, cgst: l.cgstAmount - c.cgst, sgst: l.sgstAmount - c.sgst, igst: l.igstAmount - c.igst };
  };
  const push = (l: (typeof invoice.lines)[number], taxable: bigint, cgst: bigint, sgst: bigint, igst: bigint) =>
    lines.push({
      invoiceLineId: l.id,
      taxableValue: taxable,
      gstRateBp: l.gstRateBp,
      cgstAmount: cgst,
      sgstAmount: sgst,
      igstAmount: igst,
      totalAmount: taxable + cgst + sgst + igst,
    });

  if (req.kind === "FULL") {
    for (const l of invoice.lines) {
      const r = remainingOf(l);
      if (r.taxable > 0n || r.cgst > 0n || r.sgst > 0n || r.igst > 0n) push(l, r.taxable, r.cgst, r.sgst, r.igst);
    }
  } else {
    const seen = new Set<number>();
    for (const item of req.lines ?? []) {
      if (seen.has(item.line_no)) throw new AppError("VALIDATION_FAILED", `Line ${item.line_no} is listed twice`);
      seen.add(item.line_no);
      const l = invoice.lines.find((x) => x.lineNo === item.line_no);
      if (!l) throw new AppError("VALIDATION_FAILED", `Invoice has no line ${item.line_no}`);
      const amount = parseMoney(item.taxable_value);
      const r = remainingOf(l);
      if (amount <= 0n) throw new AppError("VALIDATION_FAILED", `Credit on line ${item.line_no} must be positive`);
      if (amount > r.taxable) throw new AppError("CREDIT_EXCEEDS_INVOICE", `Credit on line ${item.line_no} exceeds the uncredited value`);
      if (amount === r.taxable) {
        push(l, r.taxable, r.cgst, r.sgst, r.igst); // closes the line exactly, absorbing earlier rounding
      } else {
        const t = lineTax(amount, l.gstRateBp, intra);
        push(l, amount, min(t.cgstAmount, r.cgst), min(t.sgstAmount, r.sgst), min(t.igstAmount, r.igst));
      }
    }
  }

  const sum = (f: (l: CreditLineCalc) => bigint) => lines.reduce((a, l) => a + f(l), 0n);
  const total = sum((l) => l.totalAmount);
  if (lines.length === 0 || total === 0n) throw new AppError("VALIDATION_FAILED", "Nothing left to credit on this invoice");
  if (invoice.creditedAmount + total > invoice.totalAmount) throw new AppError("CREDIT_EXCEEDS_INVOICE", "Credit exceeds the invoice total");
  if (req.expectedTotal !== undefined && parseMoney(req.expectedTotal) !== total) {
    throw new AppError("AMOUNT_MISMATCH", "Refund amount does not equal the computed credit note total");
  }

  const alloc = await allocateNumber(tx, invoice.supplierId, "CREDIT_NOTE", financialYearOf(now), deps.creditNotePrefix);
  const note = await tx.creditNote.create({
    data: {
      seriesId: alloc.seriesId,
      seq: alloc.seq,
      number: alloc.number,
      invoiceId: invoice.id,
      eventId: req.eventId ?? null,
      adminRequestKey: req.adminRequestKey ?? null,
      kind: req.kind,
      reason: req.reason,
      refundReference: req.refundReference ?? null,
      noteDate: istDateOnly(now),
      issuedAt: now,
      taxableValue: sum((l) => l.taxableValue),
      cgstAmount: sum((l) => l.cgstAmount),
      sgstAmount: sum((l) => l.sgstAmount),
      igstAmount: sum((l) => l.igstAmount),
      totalAmount: total,
      createdById: req.actorId ?? null,
      lines: { create: lines },
    },
    select: { id: true, number: true, totalAmount: true },
  });

  const creditedAmount = invoice.creditedAmount + total;
  const fullyCredited = creditedAmount === invoice.totalAmount;
  await tx.invoice.update({
    where: { id: invoice.id },
    data: { creditedAmount, ...(fullyCredited && { status: "CANCELLED", cancelledAt: now }) },
  });
  await insertOutbox(tx, "RENDER_PDF", note.id);

  if (invoice.integrationId && invoice.sourceTransactionId) {
    const base = { source_transaction_id: invoice.sourceTransactionId, invoice_id: invoice.id, invoice_number: invoice.number };
    await createCallbackInTx(tx, invoice.integrationId, "credit_note.issued", {
      ...base,
      credit_note_number: note.number,
      invoice_status: fullyCredited ? "CANCELLED" : "ISSUED",
    });
    if (fullyCredited) await createCallbackInTx(tx, invoice.integrationId, "invoice.cancelled", { ...base, invoice_status: "CANCELLED" });
  }
  return { creditNote: note, invoiceNumber: invoice.number, invoiceStatus: fullyCredited ? "CANCELLED" : "ISSUED" };
}

/** Worker path for CREDIT_NOTE_REQUEST events (refunds forwarded by apps). */
export async function issueCreditNoteForEvent(deps: IssuanceDeps, eventId: string, now = new Date()): Promise<ProcessOutcome> {
  try {
    return await withTransaction(
      deps.db,
      async (tx) => {
        const event = await lockEvent(tx, eventId);
        if (!event || event.type !== "CREDIT_NOTE_REQUEST") return { kind: "ALREADY_DONE" } as ProcessOutcome;
        if (event.status === "COMPLETED" || event.status === "FAILED") return { kind: "ALREADY_DONE" } as ProcessOutcome;
        const req = creditNoteRequestSchema.parse(event.payload);
        const original = await tx.integrationEvent.findUnique({
          where: {
            integrationId_type_sourceTransactionId: {
              integrationId: event.integration_id,
              type: "INVOICE_REQUEST",
              sourceTransactionId: req.original_source_transaction_id,
            },
          },
          select: { status: true, invoiceId: true },
        });
        if (!original) throw new AppError("NOT_FOUND", "No invoice request exists for original_source_transaction_id");
        // Invoice not issued yet (refund raced the invoice): retry later rather than fail.
        if (!original.invoiceId) {
          if (original.status === "FAILED") throw new AppError("NOT_FOUND", "The original invoice request failed; nothing to credit");
          throw new AppError("INTERNAL", "Original invoice not issued yet");
        }
        const result = await issueCreditNoteInTx(
          tx,
          deps,
          {
            invoiceId: original.invoiceId,
            kind: req.kind,
            reason: req.reason,
            lines: req.lines,
            refundReference: req.refund.reference,
            expectedTotal: req.refund.amount,
            eventId,
          },
          now,
        );
        await tx.integrationEvent.update({
          where: { id: eventId },
          data: { status: "COMPLETED", creditNoteId: result.creditNote.id, completedAt: now, errorCode: null, errorMessage: null },
        });
        await audit(tx, {
          actorType: "SYSTEM",
          action: "CREDIT_NOTE_ISSUED",
          entityType: "credit_note",
          entityId: result.creditNote.id,
          requestId: event.request_id,
          details: { number: result.creditNote.number, invoice: result.invoiceNumber, eventId },
        });
        return { kind: "ISSUED", documentId: result.creditNote.id, number: result.creditNote.number } as ProcessOutcome;
      },
      { timeoutMs: 15_000 },
    );
  } catch (e) {
    if (e instanceof z.ZodError) return failEvent(deps.db, eventId, "VALIDATION_FAILED", "Stored payload failed validation");
    if (isAppError(e) && !e.retryable) return failEvent(deps.db, eventId, e.code, e.message);
    throw e;
  }
}

export const adminCreditSchema = z
  .strictObject({
    kind: z.enum(["FULL", "PARTIAL"]),
    reason: z.string().trim().min(3).max(300),
    lines: z
      .array(z.strictObject({ line_no: z.number().int().min(1), taxable_value: z.string().refine(isMoneyString) }))
      .min(1)
      .max(100)
      .optional(),
  })
  .refine((v) => (v.kind === "PARTIAL") === (v.lines !== undefined), { message: "lines are required for PARTIAL only", path: ["lines"] });

/** Admin cancellation (FULL) or partial credit. Idempotent on the request key. */
export async function issueAdminCreditNote(
  deps: IssuanceDeps,
  actor: AdminActor,
  invoiceId: string,
  requestKey: string,
  input: z.infer<typeof adminCreditSchema>,
  now = new Date(),
) {
  if (!IDEMPOTENCY_KEY_PATTERN.test(requestKey)) throw new AppError("VALIDATION_FAILED", "Idempotency-Key header is required");
  const prior = await deps.db.creditNote.findUnique({ where: { adminRequestKey: requestKey }, select: { id: true, number: true, invoiceId: true } });
  if (prior) {
    if (prior.invoiceId !== invoiceId) throw new AppError("IDEMPOTENCY_KEY_REUSED", "Idempotency key was used for another invoice");
    return { creditNote: prior, replayed: true };
  }
  try {
    return await withTransaction(deps.db, async (tx) => {
      const result = await issueCreditNoteInTx(
        tx,
        deps,
        { invoiceId, kind: input.kind, reason: input.reason, lines: input.lines, adminRequestKey: requestKey, actorId: actor.adminId },
        now,
      );
      await adminAudit(tx, actor, input.kind === "FULL" ? "INVOICE_CANCELLED" : "CREDIT_NOTE_ISSUED", "credit_note", result.creditNote.id, {
        invoice: result.invoiceNumber,
        number: result.creditNote.number,
        reason: input.reason,
        total: result.creditNote.totalAmount,
      });
      return { ...result, replayed: false };
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      const again = await deps.db.creditNote.findUnique({ where: { adminRequestKey: requestKey }, select: { id: true, number: true, invoiceId: true } });
      if (again) return { creditNote: again, replayed: true };
    }
    throw e;
  }
}
