import { z } from "zod";
import type { Db } from "../../infrastructure/database/prisma";
import { isUniqueViolation, withTransaction } from "../../infrastructure/database/transaction";
import { GST_STATE_CODES } from "../../shared/config/constants";
import { AppError } from "../../shared/errors/app.error";
import { gstinStateCode, isValidGstin } from "../../shared/utils/gstin";
import { adminAudit, type AdminActor } from "../audit/audit.service";

/**
 * Finance-managed GST catalogue. Sync Billing never hardcodes a tax rate or HSN/SAC code:
 * each product_code an app sends must be configured here by finance.
 */
export const productSchema = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9_.\-]{1,64}$/),
  name: z.string().trim().min(1).max(200),
  hsnSac: z.string().regex(/^\d{4,8}$/, "HSN/SAC must be 4 to 8 digits"),
  /** Basis points: 1800 = 18%. */
  gstRateBp: z.number().int().min(0).max(10000),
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
});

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

export function listSuppliers(db: Db) {
  return db.supplier.findMany({ orderBy: { createdAt: "asc" }, take: 100 });
}

/**
 * Creates or updates a supplier. The state code is derived from the GSTIN.
 * Changes affect only invoices issued afterwards (supplier details are snapshotted at issue).
 */
export async function upsertSupplier(db: Db, actor: AdminActor, input: z.infer<typeof supplierSchema>, opts: { id?: string; makeDefault?: boolean }) {
  const stateCode = gstinStateCode(input.gstin);
  if (!GST_STATE_CODES.has(stateCode)) throw new AppError("GSTIN_INVALID", "GSTIN state code is invalid");
  return withTransaction(db, async (tx) => {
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
}
