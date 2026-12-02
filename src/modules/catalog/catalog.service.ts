import { z } from "zod";
import type { Db } from "../../infrastructure/database/prisma";
import { isUniqueViolation, withTransaction } from "../../infrastructure/database/transaction";
import { GST_STATE_CODES } from "../../shared/config/constants";
import { AppError } from "../../shared/errors/app.error";
import { stateNameMatchesCode } from "../../shared/utils/gst-state";
import { gstinStateCode, isValidGstin } from "../../shared/utils/gstin";
import { assetSummary } from "./branding.service";
import { adminAudit, type AdminActor } from "../audit/audit.service";

/**
 * Finance-managed GST catalogue. Sync Billing never hardcodes a tax rate or HSN/SAC code:
 * each product_code an app sends must be configured here by finance.
 */
export const productSchema = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9_.\-]{1,64}$/),
  name: z.string().trim().min(1).max(200),
  hsnSac: z.string().regex(/^\d{4,8}$/, "HSN/SAC must be 4 to 8 digits"),
  /** Basis points: 1800 = 18%. Defaults to the standard 18% rate. */
  gstRateBp: z.number().int().min(0).max(10000).default(1800),
  isActive: z.boolean().default(true),
});
export const productUpdateSchema = productSchema.omit({ code: true }).partial();

export const supplierSchema = z.strictObject({
  legalName: z.string().trim().min(1).max(200),
  tradeName: z.string().trim().max(200).optional(),
  gstin: z.string().trim().toUpperCase().refine(isValidGstin, "invalid GSTIN"),
  addressLine1: z.string().trim().min(1).max(200),
  addressLine2: z.string().trim().max(200).optional(),
  city: z.string().trim().min(1).max(100),
  state: z.string().trim().min(1).max(100),
  postalCode: z.string().regex(/^\d{6}$/),
  email: z.email().optional(),
  phone: z.string().trim().max(20).optional(),
  // Invoice template details. Empty strings clear a value; omitted fields are left unchanged.
  website: optionalText(200),
  msmeNumber: optionalText(40),
  bankAccountName: optionalText(200),
  bankAccountNumber: optionalText(34, /^[0-9A-Za-z]{6,34}$/, "account number must be 6 to 34 letters or digits"),
  bankIfsc: optionalText(11, /^[A-Z]{4}0[A-Z0-9]{6}$/, "IFSC must look like ABCD0123456", true),
  bankName: optionalText(100),
  bankBranch: optionalText(100),
  invoiceNotes: optionalText(1000),
  paymentTerms: optionalText(100),
  paymentDueDays: z.number().int().min(0).max(365).optional(),
  signatoryName: optionalText(100),
});

/** Optional, clearable text: "" or null clears, undefined leaves unchanged. */
function optionalText(max: number, pattern?: RegExp, message?: string, upper = false) {
  return z
    .string()
    .trim()
    .max(max)
    .transform((v) => (upper ? v.toUpperCase() : v))
    .refine((v) => v === "" || !pattern || pattern.test(v), message ?? "invalid value")
    .transform((v) => (v === "" ? null : v))
    .nullish();
}

export function listProducts(db: Db) {
  return db.product.findMany({ orderBy: { code: "asc" }, take: 1000 });
}

export async function createProduct(db: Db, actor: AdminActor, input: z.infer<typeof productSchema>) {
  try {
    return await withTransaction(db, async (tx) => {
      const p = await tx.product.create({ data: input });
      await adminAudit(tx, actor, "PRODUCT_CREATED", "product", p.id, input);
      return p;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("CONFLICT", `Product ${input.code} already exists`);
    throw e;
  }
}

/** Rate changes apply to invoices issued afterwards; issued invoices keep their snapshot. */
export async function updateProduct(db: Db, actor: AdminActor, id: string, input: z.infer<typeof productUpdateSchema>) {
  return withTransaction(db, async (tx) => {
    const before = await tx.product.findUnique({ where: { id } });
    if (!before) throw new AppError("NOT_FOUND", "Product not found");
    const p = await tx.product.update({ where: { id }, data: input });
    await adminAudit(tx, actor, "PRODUCT_UPDATED", "product", id, {
      before: { hsnSac: before.hsnSac, gstRateBp: before.gstRateBp, isActive: before.isActive },
      after: input,
    });
    return p;
  });
}

export async function listSuppliers(db: Db) {
  const rows = await db.supplier.findMany({
    orderBy: { createdAt: "asc" },
    take: 100,
    include: { logoAsset: true, stampAsset: true, signatureAsset: true },
  });
  // Storage keys stay server-side; the portal previews images through the asset endpoint.
  return rows.map(({ logoAsset, stampAsset, signatureAsset, ...s }) => ({
    ...s,
    logo: assetSummary(logoAsset),
    stamp: assetSummary(stampAsset),
    signature: assetSummary(signatureAsset),
  }));
}

/**
 * Creates or updates a supplier. The state code is derived from the GSTIN.
 * Changes affect only invoices issued afterwards (supplier details are snapshotted at issue).
 */
export async function upsertSupplier(db: Db, actor: AdminActor, input: z.infer<typeof supplierSchema>, opts: { id?: string; makeDefault?: boolean }) {
  const stateCode = gstinStateCode(input.gstin);
  if (!GST_STATE_CODES.has(stateCode)) throw new AppError("GSTIN_INVALID", "GSTIN state code is invalid");
  // The registered state decides CGST+SGST versus IGST, so the address must agree with the GSTIN.
  if (!stateNameMatchesCode(input.state, stateCode)) {
    throw new AppError("VALIDATION_FAILED", `State must be the GSTIN's registered state (code ${stateCode})`, {
      issues: [{ path: "state", message: `Must be the state for GST code ${stateCode}` }],
    });
  }
  try {
    return await withTransaction(db, async (tx) => {
      if (opts.id) {
        const existing = await tx.supplier.findUnique({ where: { id: opts.id }, select: { gstin: true } });
        if (!existing) throw new AppError("NOT_FOUND", "Supplier not found");
        // A GSTIN identifies the legal entity and its invoice series; a new GSTIN is a new supplier.
        if (existing.gstin !== input.gstin) throw new AppError("CONFLICT", "GSTIN cannot be changed; create a new supplier");
      }
      if (opts.makeDefault) await tx.supplier.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
      const data = { ...input, stateCode, ...(opts.makeDefault !== undefined && { isDefault: opts.makeDefault }) };
      const s = opts.id
        ? await tx.supplier.update({ where: { id: opts.id }, data })
        : await tx.supplier.create({ data: { ...data, isDefault: opts.makeDefault ?? false } });
      await adminAudit(tx, actor, opts.id ? "SUPPLIER_UPDATED" : "SUPPLIER_CREATED", "supplier", s.id, { gstin: input.gstin });
      return s;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("CONFLICT", `A supplier with GSTIN ${input.gstin} already exists`);
    throw e;
  }
}
