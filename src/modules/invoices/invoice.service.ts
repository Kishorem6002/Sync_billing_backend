import { isTemplateKey, resolveDesign, type ResolvedDesign, type TemplateKey } from "../pdf/templates/template-design";
import { z } from "zod";
import type { Prisma } from "../../generated/prisma/client";
import type { Db } from "../../infrastructure/database/prisma";
import { isUniqueViolation, withTransaction, type Tx } from "../../infrastructure/database/transaction";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { IDEMPOTENCY_KEY_PATTERN } from "../../shared/config/constants";
import { AppError, isAppError } from "../../shared/errors/app.error";
import { parseMoney } from "../../shared/utils/money";
import { financialYearOf, istDateOnly } from "../../shared/utils/time";
import { customerSchema, invoiceRequestSchema, itemSchema, type InvoiceRequest } from "../../shared/validators/invoice-request.schema";
import { audit, adminAudit, type AdminActor } from "../audit/audit.service";
import { createCallbackInTx } from "../callbacks/callback.repository";
import { allocateNumber, formatDocumentNumber, type AllocatedNumber } from "../invoice-series/number-allocator.service";
import { markReservedUsed, takeNextReservedNumber } from "../invoice-series/reservation.service";
import { insertOutbox } from "../outbox/outbox.repository";
import { calculateInvoice } from "./invoice-calculator.service";
import { loadProducts, lockEvent } from "./invoice.repository";
import type { BrandingAssetRef, CalculatedInvoice, CustomerAddress, CustomerSnapshot, PaymentSnapshot, SupplierSnapshot } from "./invoice.types";

export interface IssuanceDeps {
  db: Db;
  invoicePrefix: string;
  creditNotePrefix: string;
  /** INVOICE_MULTI_SERIES_ENABLED: issue app invoices from every configured stream (default off). */
  multiSeries?: boolean;
}

export type ProcessOutcome = { kind: "ISSUED"; documentId: string; number: string } | { kind: "ALREADY_DONE" } | { kind: "FAILED"; code: string };

type CustomerInput = z.infer<typeof customerSchema>;

type AddressInput = CustomerInput["billing_address"];

const addressSnapshot = (a: AddressInput): CustomerAddress => ({
  addressLine1: a.address_line_1,
  addressLine2: a.address_line_2 ?? null,
  city: a.city,
  state: a.state,
  stateCode: a.state_code,
  postalCode: a.postal_code,
  country: a.country,
});

export function customerSnapshot(c: CustomerInput): CustomerSnapshot {
  return {
    externalCustomerId: c.external_customer_id,
    name: c.name,
    email: c.email,
    phone: c.phone ?? null,
    gstin: c.gstin ?? null,
    billingAddress: addressSnapshot(c.billing_address),
    shippingAddress: c.shipping_address ? addressSnapshot(c.shipping_address) : null,
  };
}

/** Prisma include that loads the supplier's current branding assets for the snapshot. */
/** Supplier relations needed for the invoice snapshot: current images and saved designs. */
export const SUPPLIER_WITH_ASSETS = { logoAsset: true, stampAsset: true, signatureAsset: true, templateConfigs: true, defaultCustomTemplate: true } as const;

interface AssetRow {
  id: string;
  sha256: string;
  contentType: string;
  storageKey: string;
  width: number;
  height: number;
}

const assetRef = (a: AssetRow | null | undefined): BrandingAssetRef | null =>
  a ? { id: a.id, sha256: a.sha256, contentType: a.contentType, storageKey: a.storageKey, width: a.width, height: a.height } : null;

/**
 * Company details and branding frozen onto the invoice at issue. Asset references point at
 * content-addressed, never-deleted objects (verified by SHA-256 when rendered), so later settings
 * changes, replaced images or removed images never alter an issued invoice's PDF.
 */
export function supplierSnapshot(s: {
  legalName: string;
  tradeName: string | null;
  gstin: string;
  stateCode: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  email: string | null;
  phone: string | null;
  website?: string | null;
  msmeNumber?: string | null;
  bankAccountName?: string | null;
  bankAccountNumber?: string | null;
  bankIfsc?: string | null;
  bankName?: string | null;
  bankBranch?: string | null;
  invoiceNotes?: string | null;
  paymentTerms?: string | null;
  paymentDueDays?: number;
  signatoryName?: string | null;
  logoAsset?: AssetRow | null;
  stampAsset?: AssetRow | null;
  signatureAsset?: AssetRow | null;
  invoiceTemplateKey?: string;
  templateConfigs?: Array<{ templateKey: string; options: unknown }>;
  defaultCustomTemplate?: { id: string; name: string; baseKey: string; options: unknown } | null;
}): SupplierSnapshot {
  const bank = [s.bankAccountName, s.bankAccountNumber, s.bankIfsc, s.bankName, s.bankBranch].some(Boolean)
    ? {
        accountName: s.bankAccountName ?? null,
        accountNumber: s.bankAccountNumber ?? null,
        ifsc: s.bankIfsc ?? null,
        bankName: s.bankName ?? null,
        branch: s.bankBranch ?? null,
      }
    : null;
  return {
    legalName: s.legalName,
    tradeName: s.tradeName,
    gstin: s.gstin,
    stateCode: s.stateCode,
    addressLine1: s.addressLine1,
    addressLine2: s.addressLine2,
    city: s.city,
    state: s.state,
    postalCode: s.postalCode,
    country: s.country,
    email: s.email,
    phone: s.phone,
    website: s.website ?? null,
    msmeNumber: s.msmeNumber ?? null,
    bank,
    invoiceNotes: s.invoiceNotes ?? null,
    paymentTerms: s.paymentTerms ?? null,
    paymentDueDays: s.paymentDueDays ?? 0,
    signatoryName: s.signatoryName ?? null,
    assets: { logo: assetRef(s.logoAsset), stamp: assetRef(s.stampAsset), signature: assetRef(s.signatureAsset) },
    template: supplierDesign(s),
  };
}

/** The supplier's default design with its saved customisation, fully resolved (frozen at issue). */
export function supplierDesign(s: {
  invoiceTemplateKey?: string;
  templateConfigs?: Array<{ templateKey: string; options: unknown }>;
  defaultCustomTemplate?: { id: string; name: string; baseKey: string; options: unknown } | null;
}): ResolvedDesign {
  if (s.defaultCustomTemplate) {
    const baseKey: TemplateKey = isTemplateKey(s.defaultCustomTemplate.baseKey) ? s.defaultCustomTemplate.baseKey : "classic";
    const resolved = resolveDesign(baseKey, s.defaultCustomTemplate.options);
    return { ...resolved, customId: s.defaultCustomTemplate.id, customName: s.defaultCustomTemplate.name };
  }
  const key: TemplateKey = isTemplateKey(s.invoiceTemplateKey) ? s.invoiceTemplateKey : "classic";
  return resolveDesign(key, s.templateConfigs?.find((c) => c.templateKey === key)?.options);
}

const json = (v: unknown) => v as Prisma.InputJsonValue;

function invoiceData(
  calc: CalculatedInvoice,
  alloc: AllocatedNumber,
  extra: {
    supplierId: string;
    integrationId: string | null;
    eventId: string | null;
    adminRequestKey: string | null;
    sourceTransactionId: string | null;
    issuedAt: Date;
    paymentStatus: "PAID" | "UNPAID";
    customer: CustomerSnapshot;
    supplier: SupplierSnapshot;
    branding: unknown;
    payment: PaymentSnapshot | null;
    createdById: string | null;
  },
): Prisma.InvoiceCreateInput {
  return {
    series: { connect: { id: alloc.seriesId } },
    seq: alloc.seq,
    number: alloc.number,
    supplier: { connect: { id: extra.supplierId } },
    ...(extra.integrationId && { integration: { connect: { id: extra.integrationId } } }),
    eventId: extra.eventId,
    adminRequestKey: extra.adminRequestKey,
    sourceTransactionId: extra.sourceTransactionId,
    invoiceDate: istDateOnly(extra.issuedAt),
    issuedAt: extra.issuedAt,
    paymentStatus: extra.paymentStatus,
    supplyType: calc.supplyType,
    placeOfSupply: calc.placeOfSupply,
    taxableValue: calc.taxableValue,
    cgstAmount: calc.cgstAmount,
    sgstAmount: calc.sgstAmount,
    igstAmount: calc.igstAmount,
    totalAmount: calc.totalAmount,
    customer: json(extra.customer),
    supplierSnapshot: json(extra.supplier),
    brandingSnapshot: json(extra.branding),
    payment: extra.payment ? json(extra.payment) : undefined,
    createdById: extra.createdById,
    lines: { create: calc.lines.map((l) => ({ ...l })) },
  };
}

/**
 * Issues the invoice for an accepted INVOICE_REQUEST event, atomically:
 * lock event -> idempotency check -> resolve integration, supplier, catalogue -> compute GST
 * -> lock series & take number (last, to keep the lock short) -> insert invoice + lines
 * -> complete event -> outbox (PDF, callback) -> audit -> commit.
 * No network I/O happens inside the transaction.
 */
export async function issueInvoiceForEvent(deps: IssuanceDeps, eventId: string, now = new Date()): Promise<ProcessOutcome> {
  let lockedAt: number | undefined;
  try {
    const outcome = await withTransaction<ProcessOutcome>(
      deps.db,
      async (tx) => {
        const event = await lockEvent(tx, eventId);
        if (!event || event.type !== "INVOICE_REQUEST") return { kind: "ALREADY_DONE" };
        if (event.status === "COMPLETED" || event.status === "FAILED") return { kind: "ALREADY_DONE" };
        // Defence in depth: the unique event_id on invoice also prevents a second invoice.
        const existing = await tx.invoice.findUnique({ where: { eventId }, select: { id: true } });
        if (existing) return { kind: "ALREADY_DONE" };

        const req: InvoiceRequest = invoiceRequestSchema.parse(event.payload);
        const integration = await tx.integration.findUniqueOrThrow({
          where: { id: event.integration_id },
          include: { supplier: { include: SUPPLIER_WITH_ASSETS } },
        });
        // An app may be registered without a supplier; it then issues as the default supplier.
        const supplier = integration.supplier ?? (await tx.supplier.findFirst({ where: { isDefault: true }, include: SUPPLIER_WITH_ASSETS }));
        if (!supplier) throw new AppError("SUPPLIER_NOT_CONFIGURED", "No supplier is set for this app and no default supplier is configured");
        const products = await loadProducts(
          tx,
          req.items.map((i) => i.product_code),
        );
        const customer = customerSnapshot(req.customer);
        const calc = calculateInvoice({
          supplierStateCode: supplier.stateCode,
          customer: { gstin: customer.gstin, billingAddress: customer.billingAddress },
          items: req.items,
          products,
        });
        if (req.payment.amount !== undefined && parseMoney(req.payment.amount) !== calc.totalAmount) {
          throw new AppError("AMOUNT_MISMATCH", "payment.amount does not equal the computed invoice total");
        }

        const alloc = await allocateNumber(tx, supplier.id, "INVOICE", financialYearOf(now), deps.invoicePrefix, { multiSeries: deps.multiSeries });
        lockedAt = alloc.lockedAt;
        const branding = { integrationCode: integration.code, integrationName: integration.name, ...(integration.branding as object) };
        const invoice = await tx.invoice.create({
          data: invoiceData(calc, alloc, {
            supplierId: supplier.id,
            integrationId: integration.id,
            eventId,
            adminRequestKey: null,
            sourceTransactionId: req.source_transaction_id,
            issuedAt: now,
            paymentStatus: "PAID",
            customer,
            supplier: supplierSnapshot(supplier),
            branding,
            payment: {
              status: "PAID",
              method: req.payment.method,
              transactionReference: req.payment.transaction_reference,
              orderReference: req.payment.order_reference ?? null,
              paidAt: req.payment.paid_at,
            },
            createdById: null,
          }),
          select: { id: true, number: true, status: true },
        });

        await tx.integrationEvent.update({
          where: { id: eventId },
          data: { status: "COMPLETED", invoiceId: invoice.id, completedAt: now, errorCode: null, errorMessage: null },
        });
        await insertOutbox(tx, "RENDER_PDF", invoice.id);
        await createCallbackInTx(tx, integration.id, "invoice.generated", {
          source_transaction_id: req.source_transaction_id,
          invoice_id: invoice.id,
          invoice_number: invoice.number,
          invoice_status: invoice.status,
          document_status: "PENDING",
        });
        await audit(tx, {
          actorType: "SYSTEM",
          action: "INVOICE_ISSUED",
          entityType: "invoice",
          entityId: invoice.id,
          requestId: event.request_id,
          details: { number: invoice.number, eventId, integration: integration.code, total: calc.totalAmount.toString() },
        });
        return { kind: "ISSUED", documentId: invoice.id, number: invoice.number } as ProcessOutcome;
      },
      { timeoutMs: 15_000, name: "issue_invoice" },
    );
    if (outcome.kind === "ISSUED") {
      metrics.inc("invoices_issued_total");
      // Series row lock is held from grant until commit: this bounds per-series throughput.
      if (lockedAt !== undefined) metrics.observe("series_lock_hold_ms", performance.now() - lockedAt, { doc: "INVOICE" });
    }
    return outcome;
  } catch (e) {
    if (e instanceof z.ZodError) return failEvent(deps.db, eventId, "VALIDATION_FAILED", "Stored payload failed validation");
    if (isAppError(e) && !e.retryable) return failEvent(deps.db, eventId, e.code, e.message);
    throw e;
  }
}

/** Marks a PROCESSING attempt (separate short transaction, before the issuing transaction). */
export async function markEventProcessing(db: Db, eventId: string): Promise<void> {
  await db.integrationEvent.updateMany({
    where: { id: eventId, status: { in: ["ACCEPTED", "PROCESSING"] } },
    data: { status: "PROCESSING", attempts: { increment: 1 } },
  });
}

/**
 * Terminal failure. Idempotent: a COMPLETED event is never failed. For invoice requests the
 * app is told via invoice.failed; it can be replayed from the admin portal after the cause
 * (e.g. a missing catalogue product) is fixed.
 */
export async function failEvent(db: Db, eventId: string, code: string, message: string): Promise<ProcessOutcome> {
  await withTransaction(db, async (tx) => {
    const event = await lockEvent(tx, eventId);
    if (!event || event.status === "COMPLETED" || event.status === "FAILED") return;
    await tx.integrationEvent.update({
      where: { id: eventId },
      data: { status: "FAILED", errorCode: code, errorMessage: message.slice(0, 500) },
    });
    if (event.type === "INVOICE_REQUEST") {
      await createCallbackInTx(tx, event.integration_id, "invoice.failed", {
        source_transaction_id: event.source_transaction_id,
        error_code: code,
      });
    }
    await audit(tx, {
      actorType: "SYSTEM",
      action: "EVENT_FAILED",
      entityType: "integration_event",
      entityId: eventId,
      details: { code },
      requestId: event.request_id,
    });
  });
  return { kind: "FAILED", code };
}

// ---------------------------------------------------------------------------
// Admin-raised invoices on reserved numbers ("Use" in the design record)
// ---------------------------------------------------------------------------

export const reservedInvoiceSchema = z.strictObject({
  customer: customerSchema,
  items: z.array(itemSchema).min(1).max(100),
  payment: z
    .strictObject({
      method: z.string().trim().min(1).max(50),
      transaction_reference: z.string().trim().min(1).max(100),
      paid_at: z.iso.datetime({ offset: true }),
    })
    .optional(),
});

/**
 * Issues an invoice on the next free number of a reservation, for its stated purpose.
 * Idempotent on the admin request key.
 */
export async function issueReservedInvoice(
  deps: IssuanceDeps,
  actor: AdminActor,
  reservationId: string,
  requestKey: string,
  input: z.infer<typeof reservedInvoiceSchema>,
  now = new Date(),
) {
  if (!IDEMPOTENCY_KEY_PATTERN.test(requestKey)) throw new AppError("VALIDATION_FAILED", "Idempotency-Key header is required");
  const prior = await deps.db.invoice.findUnique({ where: { adminRequestKey: requestKey }, select: { id: true, number: true } });
  if (prior) return { ...prior, replayed: true };
  try {
    return await withTransaction(deps.db, async (tx: Tx) => {
      const { reservedNumber, series } = await takeNextReservedNumber(tx, reservationId, now);
      const supplier = await tx.supplier.findUniqueOrThrow({ where: { id: series.supplierId }, include: SUPPLIER_WITH_ASSETS });
      const products = await loadProducts(
        tx,
        input.items.map((i) => i.product_code),
      );
      const customer = customerSnapshot(input.customer);
      const calc = calculateInvoice({
        supplierStateCode: supplier.stateCode,
        customer: { gstin: customer.gstin, billingAddress: customer.billingAddress },
        items: input.items,
        products,
      });
      const alloc: AllocatedNumber = {
        seriesId: series.id,
        seq: reservedNumber.seq,
        number: formatDocumentNumber(series.prefix, series.padWidth, reservedNumber.seq),
      };
      const invoice = await tx.invoice.create({
        data: invoiceData(calc, alloc, {
          supplierId: supplier.id,
          integrationId: null,
          eventId: null,
          adminRequestKey: requestKey,
          sourceTransactionId: null,
          issuedAt: now,
          paymentStatus: input.payment ? "PAID" : "UNPAID",
          customer,
          supplier: supplierSnapshot(supplier),
          branding: { integrationCode: "ADMIN", integrationName: supplier.tradeName ?? supplier.legalName },
          payment: input.payment
            ? {
                status: "PAID",
                method: input.payment.method,
                transactionReference: input.payment.transaction_reference,
                orderReference: null,
                paidAt: input.payment.paid_at,
              }
            : null,
          createdById: actor.adminId,
        }),
        select: { id: true, number: true },
      });
      await markReservedUsed(tx, reservedNumber.id, reservationId, invoice.id, actor.adminId);
      await insertOutbox(tx, "RENDER_PDF", invoice.id);
      await adminAudit(tx, actor, "RESERVED_NUMBER_USED", "invoice", invoice.id, { number: invoice.number, reservationId, total: calc.totalAmount });
      return { ...invoice, replayed: false };
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      const again = await deps.db.invoice.findUnique({ where: { adminRequestKey: requestKey }, select: { id: true, number: true } });
      if (again) return { ...again, replayed: true };
    }
    throw e;
  }
}
