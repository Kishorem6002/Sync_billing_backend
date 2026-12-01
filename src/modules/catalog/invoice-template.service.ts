import { z } from "zod";
import type { Db } from "../../infrastructure/database/prisma";
import { withTransaction } from "../../infrastructure/database/transaction";
import { AppError } from "../../shared/errors/app.error";
import { GST_STATE_NAMES } from "../../shared/utils/gst-state";
import { adminAudit, type AdminActor } from "../audit/audit.service";
import { calculateInvoice, type CalculationItem } from "../invoices/invoice-calculator.service";
import { SUPPLIER_WITH_ASSETS, supplierSnapshot } from "../invoices/invoice.service";
import type { CustomerSnapshot, ProductRate, SupplierSnapshot } from "../invoices/invoice.types";
import { renderDocumentHtml, type DocumentView } from "../pdf/templates/document.template";
import {
  designOptionsSchema,
  designPatchSchema,
  isTemplateKey,
  resolveDesign,
  TEMPLATE_CATALOG,
  TEMPLATE_KEYS,
  type TemplateKey,
} from "../pdf/templates/template-design";
import type { DocumentStorage } from "../storage/storage.types";
import { readVerifiedAsset } from "./branding.service";

/**
 * Invoice template gallery: per-supplier default template, saved customisation per template,
 * and a live preview rendered by the same function that renders the PDF.
 */

export function parseTemplateKey(v: string | undefined): TemplateKey {
  if (!isTemplateKey(v)) throw new AppError("NOT_FOUND", "Unknown invoice template");
  return v;
}

async function requireSupplier(db: Db, id: string) {
  const s = await db.supplier.findUnique({ where: { id }, select: { id: true, invoiceTemplateKey: true, defaultCustomTemplateId: true } });
  if (!s) throw new AppError("NOT_FOUND", "Supplier not found");
  return s;
}

export async function listTemplates(db: Db, supplierId: string) {
  const s = await requireSupplier(db, supplierId);
  const [saved, customRows] = await Promise.all([
    db.invoiceTemplateConfig.findMany({ where: { supplierId } }),
    db.customInvoiceTemplate.findMany({ where: { supplierId }, orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }] }),
  ]);
  return {
    defaultKey: isTemplateKey(s.invoiceTemplateKey) ? s.invoiceTemplateKey : "classic",
    defaultCustomId: s.defaultCustomTemplateId ?? null,
    templates: TEMPLATE_KEYS.map((key) => {
      const row = key === "classic" ? undefined : saved.find((r) => r.templateKey === key);
      return {
        key,
        name: TEMPLATE_CATALOG[key].name,
        description: TEMPLATE_CATALOG[key].description,
        defaults: TEMPLATE_CATALOG[key].defaults,
        options: resolveDesign(key, row?.options).options,
        customized: !!row,
        protected: key === "classic",
        updatedAt: row?.updatedAt ?? null,
      };
    }),
    customTemplates: customRows.map((c) => {
      const baseKey: TemplateKey = isTemplateKey(c.baseKey) ? c.baseKey : "classic";
      return {
        id: c.id,
        name: c.name,
        baseKey,
        options: resolveDesign(baseKey, c.options).options,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      };
    }),
  };
}

export const saveTemplateSchema = z.object({ options: designPatchSchema }).strict();

/** Saves the full resolved options, so a later change to built-in defaults never alters them. */
export async function saveTemplate(db: Db, actor: AdminActor, supplierId: string, key: TemplateKey, input: z.infer<typeof saveTemplateSchema>) {
  if (key === "classic") {
    throw new AppError("CONFLICT", "Default Template is protected and cannot be overwritten. Customize a copy instead.");
  }
  await requireSupplier(db, supplierId);
  const options = designOptionsSchema.parse(resolveDesign(key, input.options).options);
  return withTransaction(db, async (tx) => {
    const row = await tx.invoiceTemplateConfig.upsert({
      where: { supplierId_templateKey: { supplierId, templateKey: key } },
      create: { supplierId, templateKey: key, options, updatedById: actor.adminId },
      update: { options, updatedById: actor.adminId },
    });
    await adminAudit(tx, actor, "INVOICE_TEMPLATE_SAVED", "supplier", supplierId, { template: key });
    return { key, options, customized: true, updatedAt: row.updatedAt };
  });
}

/** Drops the saved customisation; the template goes back to its built-in defaults. */
export async function resetTemplate(db: Db, actor: AdminActor, supplierId: string, key: TemplateKey) {
  await requireSupplier(db, supplierId);
  return withTransaction(db, async (tx) => {
    const { count } = await tx.invoiceTemplateConfig.deleteMany({ where: { supplierId, templateKey: key } });
    if (count) await adminAudit(tx, actor, "INVOICE_TEMPLATE_RESET", "supplier", supplierId, { template: key });
    return { key, options: TEMPLATE_CATALOG[key].defaults, customized: false, updatedAt: null };
  });
}

/** The template new invoices from this supplier are issued with (clears any custom default). */
export async function setDefaultTemplate(db: Db, actor: AdminActor, supplierId: string, key: TemplateKey) {
  const before = await requireSupplier(db, supplierId);
  return withTransaction(db, async (tx) => {
    await tx.supplier.update({ where: { id: supplierId }, data: { invoiceTemplateKey: key, defaultCustomTemplateId: null } });
    if (before.invoiceTemplateKey !== key || before.defaultCustomTemplateId !== null) {
      await adminAudit(tx, actor, "INVOICE_TEMPLATE_DEFAULT_SET", "supplier", supplierId, {
        template: key,
        previous: before.invoiceTemplateKey,
        previousCustomId: before.defaultCustomTemplateId,
      });
    }
    return { defaultKey: key, defaultCustomId: null };
  });
}

export const createCustomTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    baseKey: z.enum(TEMPLATE_KEYS).default("classic"),
    options: designPatchSchema.default({}),
    makeDefault: z.boolean().default(false),
  })
  .strict();

export async function createCustomTemplate(db: Db, actor: AdminActor, supplierId: string, input: z.infer<typeof createCustomTemplateSchema>) {
  await requireSupplier(db, supplierId);
  const options = designOptionsSchema.parse(resolveDesign(input.baseKey, input.options).options);
  return withTransaction(db, async (tx) => {
    const row = await tx.customInvoiceTemplate.create({
      data: {
        supplierId,
        name: input.name,
        baseKey: input.baseKey,
        options,
        createdById: actor.adminId,
        updatedById: actor.adminId,
      },
    });
    if (input.makeDefault) {
      await tx.supplier.update({ where: { id: supplierId }, data: { defaultCustomTemplateId: row.id } });
    }
    await adminAudit(tx, actor, "INVOICE_TEMPLATE_CREATED", "supplier", supplierId, { templateId: row.id, name: row.name, baseKey: row.baseKey });
    return { id: row.id, name: row.name, baseKey: row.baseKey as TemplateKey, options, createdAt: row.createdAt, updatedAt: row.updatedAt };
  });
}

export const updateCustomTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    options: designPatchSchema.optional(),
    resetToDefaults: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.options !== undefined || v.resetToDefaults === true, "At least one update field is required");

export async function updateCustomTemplate(db: Db, actor: AdminActor, supplierId: string, templateId: string, input: z.infer<typeof updateCustomTemplateSchema>) {
  await requireSupplier(db, supplierId);
  return withTransaction(db, async (tx) => {
    const existing = await tx.customInvoiceTemplate.findFirst({ where: { id: templateId, supplierId } });
    if (!existing) throw new AppError("NOT_FOUND", "Custom invoice template not found");
    const baseKey: TemplateKey = isTemplateKey(existing.baseKey) ? existing.baseKey : "classic";
    const nextOptions = input.resetToDefaults
      ? designOptionsSchema.parse(TEMPLATE_CATALOG[baseKey].defaults)
      : input.options
        ? designOptionsSchema.parse(resolveDesign(baseKey, input.options).options)
        : undefined;
    const updated = await tx.customInvoiceTemplate.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined && { name: input.name }),
        ...(nextOptions !== undefined && { options: nextOptions }),
        updatedById: actor.adminId,
      },
    });
    await adminAudit(tx, actor, input.resetToDefaults ? "INVOICE_TEMPLATE_RESET" : "INVOICE_TEMPLATE_UPDATED", "supplier", supplierId, {
      templateId: updated.id,
      name: updated.name,
    });
    return {
      id: updated.id,
      name: updated.name,
      baseKey,
      options: resolveDesign(baseKey, updated.options).options,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  });
}

export const duplicateTemplateSchema = z
  .object({
    baseKey: z.enum(TEMPLATE_KEYS).optional(),
    customId: z.uuid().optional(),
    name: z.string().trim().min(1).max(100).optional(),
    makeDefault: z.boolean().default(false),
  })
  .strict()
  .refine((v) => Boolean(v.baseKey) !== Boolean(v.customId), "Provide either baseKey or customId");

export async function duplicateTemplate(db: Db, actor: AdminActor, supplierId: string, input: z.infer<typeof duplicateTemplateSchema>) {
  await requireSupplier(db, supplierId);
  let baseKey: TemplateKey = "classic";
  let sourceName = TEMPLATE_CATALOG.classic.name;
  let sourceOptions: unknown = TEMPLATE_CATALOG.classic.defaults;

  if (input.customId) {
    const src = await db.customInvoiceTemplate.findFirst({ where: { id: input.customId, supplierId } });
    if (!src) throw new AppError("NOT_FOUND", "Source template not found");
    baseKey = isTemplateKey(src.baseKey) ? src.baseKey : "classic";
    sourceName = src.name;
    sourceOptions = src.options;
  } else if (input.baseKey) {
    baseKey = input.baseKey;
    sourceName = TEMPLATE_CATALOG[baseKey].name;
    const saved = baseKey === "classic" ? null : await db.invoiceTemplateConfig.findUnique({ where: { supplierId_templateKey: { supplierId, templateKey: baseKey } } });
    sourceOptions = saved?.options ?? TEMPLATE_CATALOG[baseKey].defaults;
  }

  const name = (input.name || `${sourceName} (Copy)`).slice(0, 100);
  return createCustomTemplate(db, actor, supplierId, {
    name,
    baseKey,
    options: resolveDesign(baseKey, sourceOptions).options,
    makeDefault: input.makeDefault,
  });
}

export async function setDefaultCustomTemplate(db: Db, actor: AdminActor, supplierId: string, templateId: string) {
  const before = await requireSupplier(db, supplierId);
  const custom = await db.customInvoiceTemplate.findFirst({ where: { id: templateId, supplierId } });
  if (!custom) throw new AppError("NOT_FOUND", "Custom invoice template not found");
  return withTransaction(db, async (tx) => {
    await tx.supplier.update({ where: { id: supplierId }, data: { defaultCustomTemplateId: custom.id } });
    if (before.defaultCustomTemplateId !== custom.id) {
      await adminAudit(tx, actor, "INVOICE_TEMPLATE_DEFAULT_SET", "supplier", supplierId, {
        templateId: custom.id,
        name: custom.name,
        previousCustomId: before.defaultCustomTemplateId,
      });
    }
    return { defaultKey: isTemplateKey(custom.baseKey) ? custom.baseKey : "classic", defaultCustomId: custom.id };
  });
}

export async function deleteCustomTemplate(db: Db, actor: AdminActor, supplierId: string, templateId: string) {
  await requireSupplier(db, supplierId);
  return withTransaction(db, async (tx) => {
    const existing = await tx.customInvoiceTemplate.findFirst({ where: { id: templateId, supplierId } });
    if (!existing) throw new AppError("NOT_FOUND", "Custom invoice template not found");
    await tx.supplier.updateMany({ where: { id: supplierId, defaultCustomTemplateId: existing.id }, data: { defaultCustomTemplateId: null } });
    await tx.customInvoiceTemplate.delete({ where: { id: existing.id } });
    await adminAudit(tx, actor, "INVOICE_TEMPLATE_DELETED", "supplier", supplierId, { templateId: existing.id, name: existing.name });
    return { deleted: true };
  });
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

export const previewSchema = z
  .object({
    supplierId: z.uuid().nullish(),
    key: z.enum(TEMPLATE_KEYS),
    options: designPatchSchema.default({}),
    /** intra: same-state customer (CGST+SGST); inter: other state (IGST); long: many lines over pages. */
    scenario: z.enum(["intra", "inter", "long"]).default("intra"),
  })
  .strict();

/** Completes a 14-character GSTIN body with its mod-36 check digit (sample data only). */
function withCheckDigit(body14: string): string {
  const cs = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = cs.indexOf(body14[i]!) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return body14 + cs[(36 - (sum % 36)) % 36];
}

const SAMPLE_SUPPLIER: SupplierSnapshot = {
  legalName: "Your Company Private Limited",
  tradeName: "Your Company",
  gstin: withCheckDigit("33AABCY1234F1Z"),
  stateCode: "33",
  addressLine1: "Plot 14, 3rd Floor, Business Park, Rajiv Gandhi Salai",
  addressLine2: "Thoraipakkam",
  city: "Chennai",
  state: "Tamil Nadu",
  postalCode: "600097",
  country: "India",
  email: "billing@yourcompany.example",
  phone: "+91 44 4000 1234",
  website: "www.yourcompany.example",
  msmeNumber: "UDYAM-TN-02-0012345",
  bank: { accountName: "Your Company Pvt Ltd", accountNumber: "50200012345678", ifsc: "ABCD0001234", bankName: "Sample Bank", branch: "Thoraipakkam, Chennai" },
  invoiceNotes: "Thank you for your business.\nPlease quote the invoice number with your payment.",
  paymentTerms: "Net 15",
  paymentDueDays: 15,
  signatoryName: "Authorised Person",
};

const SAMPLE_PRODUCTS = new Map<string, ProductRate>([
  ["SAMPLE_SAAS", { code: "SAMPLE_SAAS", hsnSac: "998314", gstRateBp: 1800, isActive: true }],
  ["SAMPLE_GOODS", { code: "SAMPLE_GOODS", hsnSac: "847130", gstRateBp: 1800, isActive: true }],
  ["SAMPLE_SERVICE", { code: "SAMPLE_SERVICE", hsnSac: "999293", gstRateBp: 1800, isActive: true }],
]);

function sampleItems(scenario: "intra" | "inter" | "long"): CalculationItem[] {
  const base: CalculationItem[] = [
    {
      product_code: "SAMPLE_SAAS",
      name: "Business plan subscription",
      description: "Annual subscription, up to 25 users",
      quantity: "1",
      unit: "subscription",
      unit_price: "12000.00",
      billing_frequency: "annually",
      service_period: { start: "2026-12-01", end: "2027-11-30" },
    },
    {
      product_code: "SAMPLE_SAAS",
      name: "Additional user seats",
      quantity: "5",
      unit: "seats",
      unit_price: "2000.00",
      billing_frequency: "monthly",
      service_period: { start: "2026-12-01", end: "2026-12-31" },
    },
    {
      product_code: "SAMPLE_GOODS",
      name: "Laptop, 14-inch, 16 GB RAM",
      description: "With 3-year on-site warranty",
      quantity: "2",
      unit: "pcs",
      unit_price: "50000.00",
    },
    {
      product_code: "SAMPLE_SERVICE",
      name: "Onboarding workshop",
      description: "Remote, half day",
      quantity: "2.5",
      unit: "hours",
      unit_price: "1800.00",
      billing_frequency: "one_time",
    },
  ];
  if (scenario !== "long") return base;
  return Array.from({ length: 22 }, (_, i) => ({
    ...base[i % base.length]!,
    name: `${base[i % base.length]!.name} (${i + 1})`,
    description:
      i % 2 === 0
        ? "Long description sample: covers configuration, data migration from the previous system, user training for every branch, two follow-up review sessions and priority support for the first ninety days after go-live."
        : base[i % base.length]!.description,
  }));
}

function sampleCustomer(supplierStateCode: string, scenario: "intra" | "inter" | "long"): CustomerSnapshot {
  const code = scenario === "inter" ? (supplierStateCode === "29" ? "27" : "29") : supplierStateCode;
  const state = GST_STATE_NAMES[code] ?? "Tamil Nadu";
  const address = (line1: string, city: string, pin: string) => ({
    addressLine1: line1,
    addressLine2: null,
    city,
    state,
    stateCode: code,
    postalCode: pin,
    country: "India",
  });
  return {
    externalCustomerId: "sample",
    name: "Sample Customer Private Limited",
    email: "accounts@customer.example",
    phone: null,
    gstin: withCheckDigit(`${code}AAKCS5678L1Z`),
    billingAddress: address("22 Main Road, Second Floor", "Sample City", "600001"),
    shippingAddress: address("Unit 4, Industrial Estate, Gate 2", "Sample City", "600002"),
  };
}

const svg = (body: string, w: number, h: number) =>
  `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`).toString("base64")}`;
/** Neutral placeholders so the layout shows where images go; never used in issued PDFs. */
const PLACEHOLDER = {
  logo: svg(
    `<rect x="1" y="1" width="238" height="94" rx="10" fill="#f3f4f6" stroke="#9ca3af" stroke-dasharray="6 4"/><text x="120" y="56" font-family="Arial" font-size="20" fill="#6b7280" text-anchor="middle">Your logo</text>`,
    240,
    96,
  ),
  stamp: svg(
    `<circle cx="100" cy="100" r="92" fill="none" stroke="#9ca3af" stroke-width="5"/><circle cx="100" cy="100" r="66" fill="none" stroke="#9ca3af" stroke-width="2" stroke-dasharray="5 4"/><text x="100" y="108" font-family="Arial" font-size="22" fill="#6b7280" text-anchor="middle">Stamp</text>`,
    200,
    200,
  ),
  signature: svg(`<path d="M10 70 C 40 10, 60 100, 90 50 S 140 30, 160 60 S 220 80, 290 40" fill="none" stroke="#6b7280" stroke-width="3"/>`, 300, 100),
};

export async function previewTemplate(deps: { db: Db; storage: DocumentStorage }, input: z.infer<typeof previewSchema>) {
  const design = resolveDesign(input.key, input.options);
  let supplier = SAMPLE_SUPPLIER;
  const images: NonNullable<DocumentView["images"]> = {};
  const placeholders: string[] = [];
  if (input.supplierId) {
    const row = await deps.db.supplier.findUnique({ where: { id: input.supplierId }, include: SUPPLIER_WITH_ASSETS });
    if (!row) throw new AppError("NOT_FOUND", "Supplier not found");
    supplier = supplierSnapshot(row);
    for (const [kind, asset] of [
      ["logo", row.logoAsset],
      ["stamp", row.stampAsset],
      ["signature", row.signatureAsset],
    ] as const) {
      if (!asset) continue;
      try {
        images[kind] = `data:${asset.contentType};base64,${(await readVerifiedAsset(deps.storage, asset)).toString("base64")}`;
      } catch {
        // A preview never fails on an unreadable image; the placeholder below shows instead.
      }
    }
  }
  for (const kind of ["logo", "stamp", "signature"] as const) {
    if (!images[kind]) {
      images[kind] = PLACEHOLDER[kind];
      placeholders.push(kind);
    }
  }

  const customer = sampleCustomer(supplier.stateCode, input.scenario);
  const calc = calculateInvoice({
    supplierStateCode: supplier.stateCode,
    customer: { gstin: customer.gstin, billingAddress: customer.billingAddress },
    items: sampleItems(input.scenario),
    products: SAMPLE_PRODUCTS,
  });
  const view: DocumentView = {
    title: "Tax Invoice",
    number: "INV/2627/00001",
    date: "2026-12-01",
    dueDate: new Date(Date.UTC(2026, 11, 1 + (supplier.paymentDueDays ?? 0))).toISOString().slice(0, 10),
    supplier,
    customer,
    branding: {},
    placeOfSupply: calc.placeOfSupply,
    supplyType: calc.supplyType,
    lines: calc.lines,
    totals: { taxable: calc.taxableValue, cgst: calc.cgstAmount, sgst: calc.sgstAmount, igst: calc.igstAmount, total: calc.totalAmount },
    balanceDue: calc.totalAmount,
    design,
    images,
  };
  return { html: renderDocumentHtml(view), sampleCompany: !input.supplierId, placeholders, design };
}
