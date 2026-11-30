import type { Db } from "../../infrastructure/database/prisma";
import { withTransaction } from "../../infrastructure/database/transaction";
import { AppError } from "../../shared/errors/app.error";
import { sha256Hex } from "../../shared/security/hmac";
import { toIsoDate } from "../../shared/utils/time";
import { createCallbackInTx } from "../callbacks/callback.repository";
import type { CustomerSnapshot, PaymentSnapshot, SupplierSnapshot } from "../invoices/invoice.types";
import type { DocumentStorage } from "../storage/storage.types";
import type { PdfRenderer } from "./pdf-renderer.service";
import { renderDocumentHtml, type DocumentView } from "./templates/document.template";

export interface PdfDeps {
  db: Db;
  renderer: PdfRenderer;
  storage: DocumentStorage;
  appEnv: string;
}

export type PdfOutcome = "GENERATED" | "ALREADY_DONE" | "NOT_FOUND";

const objectKey = (appEnv: string, folder: string, fyCode: string, number: string) =>
  `${appEnv}/${folder}/${fyCode}/${number.replace(/[^A-Za-z0-9]+/g, "-")}.pdf`;

/**
 * Renders and stores the PDF for an invoice or credit note. Order: render (no DB locks) ->
 * write-once upload -> short transaction recording the hash and enqueueing the
 * invoice.document.generated callback. Failure here never touches invoice numbering.
 */
export async function generateDocument(deps: PdfDeps, documentId: string): Promise<PdfOutcome> {
  const invoice = await deps.db.invoice.findUnique({ where: { id: documentId }, include: { lines: { orderBy: { lineNo: "asc" } }, series: true } });
  if (invoice) {
    if (invoice.documentStatus === "GENERATED") return "ALREADY_DONE";
    const view: DocumentView = {
      title: "Tax Invoice",
      number: invoice.number,
      date: toIsoDate(invoice.invoiceDate),
      supplier: invoice.supplierSnapshot as unknown as SupplierSnapshot,
      customer: invoice.customer as unknown as CustomerSnapshot,
      branding: invoice.brandingSnapshot as DocumentView["branding"],
      placeOfSupply: invoice.placeOfSupply,
      supplyType: invoice.supplyType,
      lines: invoice.lines,
      totals: { taxable: invoice.taxableValue, cgst: invoice.cgstAmount, sgst: invoice.sgstAmount, igst: invoice.igstAmount, total: invoice.totalAmount },
      payment: invoice.payment as PaymentSnapshot | null,
    };
    const pdf = await deps.renderer.render(renderDocumentHtml(view));
    const stored = await deps.storage.putPdfOnce(objectKey(deps.appEnv, "invoices", invoice.series.fyCode, invoice.number), pdf, sha256Hex(pdf));
    await withTransaction(deps.db, async (tx) => {
      const res = await tx.invoice.updateMany({
        where: { id: invoice.id, documentStatus: { not: "GENERATED" } },
        data: { documentStatus: "GENERATED", pdfS3Key: stored.key, pdfSha256: stored.sha256, pdfGeneratedAt: new Date() },
      });
      if (res.count === 1 && invoice.integrationId && invoice.sourceTransactionId) {
        await createCallbackInTx(tx, invoice.integrationId, "invoice.document.generated", {
          source_transaction_id: invoice.sourceTransactionId,
          invoice_id: invoice.id,
          invoice_number: invoice.number,
          invoice_status: invoice.status,
          document_status: "GENERATED",
        });
      }
    });
    return "GENERATED";
  }

  const note = await deps.db.creditNote.findUnique({
    where: { id: documentId },
    include: { lines: { include: { invoiceLine: true } }, invoice: true, series: true },
  });
  if (!note) return "NOT_FOUND";
  if (note.documentStatus === "GENERATED") return "ALREADY_DONE";
  const inv = note.invoice;
  const view: DocumentView = {
    title: "Credit Note",
    number: note.number,
    date: toIsoDate(note.noteDate),
    reference: { label: "Against invoice", value: `${inv.number} dated ${toIsoDate(inv.invoiceDate)}` },
    supplier: inv.supplierSnapshot as unknown as SupplierSnapshot,
    customer: inv.customer as unknown as CustomerSnapshot,
    branding: inv.brandingSnapshot as DocumentView["branding"],
    placeOfSupply: inv.placeOfSupply,
    supplyType: inv.supplyType,
    lines: note.lines
      .sort((a, b) => a.invoiceLine.lineNo - b.invoiceLine.lineNo)
      .map((l) => ({
        lineNo: l.invoiceLine.lineNo,
        name: l.invoiceLine.name,
        description: l.invoiceLine.description,
        hsnSac: l.invoiceLine.hsnSac,
        quantityMilli: null,
        unitPrice: null,
        discount: null,
        taxableValue: l.taxableValue,
        gstRateBp: l.gstRateBp,
        cgstAmount: l.cgstAmount,
        sgstAmount: l.sgstAmount,
        igstAmount: l.igstAmount,
        totalAmount: l.totalAmount,
      })),
    totals: { taxable: note.taxableValue, cgst: note.cgstAmount, sgst: note.sgstAmount, igst: note.igstAmount, total: note.totalAmount },
    note: note.reason,
  };
  const pdf = await deps.renderer.render(renderDocumentHtml(view));
  const stored = await deps.storage.putPdfOnce(objectKey(deps.appEnv, "credit-notes", note.series.fyCode, note.number), pdf, sha256Hex(pdf));
  await deps.db.creditNote.updateMany({
    where: { id: note.id, documentStatus: { not: "GENERATED" } },
    data: { documentStatus: "GENERATED", pdfS3Key: stored.key, pdfSha256: stored.sha256, pdfGeneratedAt: new Date() },
  });
  return "GENERATED";
}

export async function markDocumentFailed(db: Db, documentId: string): Promise<void> {
  await db.invoice.updateMany({ where: { id: documentId, documentStatus: "PENDING" }, data: { documentStatus: "FAILED" } });
  await db.creditNote.updateMany({ where: { id: documentId, documentStatus: "PENDING" }, data: { documentStatus: "FAILED" } });
}

/** Short-lived link for an integration's own invoice. */
export async function documentUrlForIntegration(deps: { db: Db; storage: DocumentStorage; ttlSeconds: number }, integrationId: string, invoiceId: string) {
  const invoice = await deps.db.invoice.findFirst({
    where: { id: invoiceId, integrationId },
    select: { number: true, documentStatus: true, pdfS3Key: true },
  });
  if (!invoice) throw new AppError("NOT_FOUND", "Invoice not found");
  if (invoice.documentStatus !== "GENERATED" || !invoice.pdfS3Key) throw new AppError("DOCUMENT_NOT_READY", "The PDF is not ready yet");
  const { url, expiresAt } = await deps.storage.presignedGetUrl(invoice.pdfS3Key, `${invoice.number}.pdf`, deps.ttlSeconds);
  return { url, expires_at: expiresAt.toISOString() };
}
