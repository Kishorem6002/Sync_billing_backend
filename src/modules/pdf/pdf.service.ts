import type { Db } from "../../infrastructure/database/prisma";
import { withTransaction } from "../../infrastructure/database/transaction";
import { AppError } from "../../shared/errors/app.error";
import { sha256Hex } from "../../shared/security/hmac";
import { toIsoDate } from "../../shared/utils/time";
import { createCallbackInTx } from "../callbacks/callback.repository";
import type { CustomerSnapshot, PaymentSnapshot, SupplierSnapshot } from "../invoices/invoice.types";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { audit } from "../audit/audit.service";
import { DocumentConsistencyError, DocumentTooLargeError, type DocumentStorage, type StoredObject } from "../storage/storage.types";
import { pinPdfTimestamps } from "./pdf-normalize";
import type { PdfRenderer } from "./pdf-renderer.service";
import { renderDocumentHtml, type DocumentView } from "./templates/document.template";
import { designFromSnapshot } from "./templates/template-design";
import { assetDataUri } from "../catalog/branding.service";

export interface PdfDeps {
  db: Db;
  renderer: PdfRenderer;
  storage: DocumentStorage;
  appEnv: string;
  /** PDF_MAX_BYTES. Defaults to 5 MiB. */
  maxPdfBytes?: number;
}

export const DEFAULT_MAX_PDF_BYTES = 5 * 1024 * 1024;
/**
 * Template input bound. Requests are at most 256 KiB and 100 lines; up to three embedded branding
 * images (1 MiB each, about 1.37 MiB as base64) account for the rest.
 */
export const MAX_HTML_BYTES = 6 * 1024 * 1024;

/**
 * The snapshot's logo, stamp and signature as data: URLs. Only the references frozen at issue are
 * read (content-addressed, write-once objects, SHA-256 verified), never the supplier's current
 * settings, so re-rendering an issued document always produces the same images.
 */
export async function snapshotImages(storage: DocumentStorage, supplier: SupplierSnapshot): Promise<DocumentView["images"]> {
  const a = supplier.assets;
  if (!a) return {};
  const [logo, stamp, signature] = await Promise.all([assetDataUri(storage, a.logo), assetDataUri(storage, a.stamp), assetDataUri(storage, a.signature)]);
  return { ...(logo && { logo }), ...(stamp && { stamp }), ...(signature && { signature }) };
}

/** Invoice date plus the snapshotted payment terms (days), as "YYYY-MM-DD". */
export function dueDateOf(invoiceDate: Date, supplier: SupplierSnapshot): string {
  const d = new Date(invoiceDate.getTime());
  d.setUTCDate(d.getUTCDate() + (supplier.paymentDueDays ?? 0));
  return toIsoDate(d);
}

/**
 * Render -> size check -> deterministic bytes -> hash -> write-once store. Nothing here touches
 * the database; the caller records the result. Throws DocumentTooLargeError (permanent) or
 * DocumentConsistencyError (permanent, operator action) or transient renderer/S3 errors.
 *
 * Memory: one full-size PDF buffer per document. The renderer hands over a buffer it no longer
 * references, timestamps are pinned in that buffer (no copy), and the same bytes are hashed and
 * uploaded. The HTML is hashed before rendering so the string is not kept alive during upload.
 */
export async function renderAndStore(
  deps: Pick<PdfDeps, "renderer" | "storage" | "maxPdfBytes">,
  key: string,
  view: DocumentView,
  issuedAt: Date,
): Promise<StoredObject> {
  const limit = deps.maxPdfBytes ?? DEFAULT_MAX_PDF_BYTES;
  let html: string | undefined = renderDocumentHtml(view);
  const htmlBytes = Buffer.byteLength(html);
  if (htmlBytes > MAX_HTML_BYTES) throw new DocumentTooLargeError(htmlBytes, MAX_HTML_BYTES);
  const sourceSha256 = sha256Hex(html);
  const rendering = deps.renderer.render(html);
  html = undefined;
  let pdf: Buffer | undefined = await rendering;
  metrics.observe("pdf_size_bytes", pdf.length);
  if (pdf.length > limit) {
    metrics.inc("pdf_oversized_total");
    const size = pdf.length;
    pdf = undefined; // release the buffer before failing
    throw new DocumentTooLargeError(size, limit);
  }
  const pinned = pinPdfTimestamps(pdf, issuedAt, { inPlace: true });
  if (!pinned.pinned) metrics.inc("pdf_timestamp_pin_skipped_total");
  return deps.storage.putPdfOnce(key, pinned.pdf, sha256Hex(pinned.pdf), { sourceSha256 });
}

/**
 * Records a document's first transition to GENERATED (the guarded update matched): the completed-PDF
 * throughput counter and its latency from issue and, for event-driven documents, from acceptance.
 * Duplicate jobs and reconciliations of an already GENERATED document never reach this. The accept
 * timestamp costs one primary-key read after commit; a failure there only skips the sample.
 */
async function recordDocumentCompleted(db: Db, type: "invoice" | "credit_note", issuedAt: Date, eventId: string | null): Promise<void> {
  const now = Date.now();
  metrics.inc("pdf_documents_completed_total", { type });
  metrics.observe("document_issue_to_generated_ms", now - issuedAt.getTime(), { type });
  if (!eventId) return;
  try {
    const event = await db.integrationEvent.findUnique({ where: { id: eventId }, select: { createdAt: true } });
    if (event) metrics.observe("document_accept_to_generated_ms", now - event.createdAt.getTime(), { type });
  } catch {
    metrics.inc("metrics_sample_skipped_total", { metric: "document_accept_to_generated_ms" });
  }
}

/** Errors no retry can fix: fail the document now and alert, instead of burning BullMQ attempts. */
export const isPermanentDocumentError = (e: unknown) => e instanceof DocumentConsistencyError || e instanceof DocumentTooLargeError;

export type PdfOutcome = "GENERATED" | "ALREADY_DONE" | "NOT_FOUND";

/** The one storage-key rule for invoice and credit-note PDFs (also used to validate purge keys). */
export const objectKey = (appEnv: string, folder: "invoices" | "credit-notes", fyCode: string, number: string) =>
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
    const supplier = invoice.supplierSnapshot as unknown as SupplierSnapshot;
    const view: DocumentView = {
      title: "Tax Invoice",
      number: invoice.number,
      date: toIsoDate(invoice.invoiceDate),
      dueDate: dueDateOf(invoice.invoiceDate, supplier),
      supplier,
      // The design frozen at issue; later template edits never reach an issued invoice.
      design: designFromSnapshot(supplier.template, (invoice.brandingSnapshot as DocumentView["branding"] | null)?.accentColor),
      images: await snapshotImages(deps.storage, supplier),
      // State at issue: a paid invoice owes nothing; an unpaid one owes its total.
      balanceDue: invoice.paymentStatus === "PAID" ? 0n : invoice.totalAmount,
      customer: invoice.customer as unknown as CustomerSnapshot,
      branding: invoice.brandingSnapshot as DocumentView["branding"],
      placeOfSupply: invoice.placeOfSupply,
      supplyType: invoice.supplyType,
      lines: invoice.lines,
      totals: { taxable: invoice.taxableValue, cgst: invoice.cgstAmount, sgst: invoice.sgstAmount, igst: invoice.igstAmount, total: invoice.totalAmount },
      payment: invoice.payment as PaymentSnapshot | null,
    };
    const stored = await renderAndStore(deps, objectKey(deps.appEnv, "invoices", invoice.series.fyCode, invoice.number), view, invoice.issuedAt);
    if (!stored.created) metrics.inc("pdf_reconciled_existing_total");
    // Reconciliation is safe to repeat: the guarded update matches at most once, so the
    // document callback below is created exactly once even with duplicate jobs or retries.
    const transitioned = await withTransaction(
      deps.db,
      async (tx) => {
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
        return res.count === 1;
      },
      { name: "record_document" },
    );
    metrics.inc("documents_generated_total", { type: "invoice" });
    if (transitioned) await recordDocumentCompleted(deps.db, "invoice", invoice.issuedAt, invoice.eventId);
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
    images: await snapshotImages(deps.storage, inv.supplierSnapshot as unknown as SupplierSnapshot),
    // A credit note uses the design its invoice was issued with.
    design: designFromSnapshot((inv.supplierSnapshot as unknown as SupplierSnapshot).template, (inv.brandingSnapshot as DocumentView["branding"] | null)?.accentColor),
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
  const stored = await renderAndStore(deps, objectKey(deps.appEnv, "credit-notes", note.series.fyCode, note.number), view, note.issuedAt);
  if (!stored.created) metrics.inc("pdf_reconciled_existing_total");
  const noteRes = await deps.db.creditNote.updateMany({
    where: { id: note.id, documentStatus: { not: "GENERATED" } },
    data: { documentStatus: "GENERATED", pdfS3Key: stored.key, pdfSha256: stored.sha256, pdfGeneratedAt: new Date() },
  });
  metrics.inc("documents_generated_total", { type: "credit_note" });
  if (noteRes.count === 1) await recordDocumentCompleted(deps.db, "credit_note", note.issuedAt, note.eventId);
  return "GENERATED";
}

/**
 * Marks a PENDING document FAILED (the invoice itself is untouched) and, for a permanent
 * document error, records an audit event so the inconsistency is traceable. A FAILED document
 * can be regenerated (POST /api/admin/documents/:id/regenerate) after the cause is resolved.
 */
export async function markDocumentFailed(db: Db, documentId: string, cause?: unknown): Promise<void> {
  await withTransaction(
    db,
    async (tx) => {
      const inv = await tx.invoice.updateMany({ where: { id: documentId, documentStatus: "PENDING" }, data: { documentStatus: "FAILED" } });
      const cn = await tx.creditNote.updateMany({ where: { id: documentId, documentStatus: "PENDING" }, data: { documentStatus: "FAILED" } });
      if (inv.count + cn.count === 0) return;
      metrics.inc("documents_failed_total", { reason: cause instanceof Error ? cause.name : "unknown" });
      await audit(tx, {
        actorType: "SYSTEM",
        action: "DOCUMENT_FAILED",
        entityType: inv.count ? "invoice" : "credit_note",
        entityId: documentId,
        details: documentFailureDetails(cause),
      });
    },
    { name: "fail_document" },
  );
}

function documentFailureDetails(cause: unknown): Record<string, string> {
  if (cause instanceof DocumentConsistencyError) {
    const d = cause.details;
    return {
      error: cause.name,
      kind: cause.kind,
      key: d.key,
      ...(d.expectedSha256 && { expectedSha256: d.expectedSha256 }),
      ...(d.existingSha256 && { existingSha256: d.existingSha256 }),
      ...(d.existingSourceSha256 && { existingSourceSha256: d.existingSourceSha256 }),
      ...(d.newSourceSha256 && { newSourceSha256: d.newSourceSha256 }),
    };
  }
  if (cause instanceof DocumentTooLargeError) return { error: cause.name, bytes: String(cause.bytes), limit: String(cause.limit) };
  return { error: cause instanceof Error ? cause.name : "unknown", message: String((cause as Error)?.message ?? "").slice(0, 300) };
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
