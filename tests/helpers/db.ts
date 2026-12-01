import { randomUUID } from "node:crypto";
import { createPrisma, type Db } from "../../src/infrastructure/database/prisma";
import type { AdminActor } from "../../src/modules/audit/audit.service";
import { createAdminUser } from "../../src/modules/auth/auth.service";
import { createIntegration } from "../../src/modules/integrations/integration.service";
import { SecretCipher } from "../../src/shared/security/encryption";
import type { InvoiceRequest } from "../../src/shared/validators/invoice-request.schema";

export const hasDb = !!process.env["TEST_DATABASE_URL"];
export const cipher = new SecretCipher(process.env["INTEGRATION_SECRET_KEY"]!);
export const policy = { privateHostSuffixes: [".railway.internal"] };

let shared: Db | undefined;
export function testDb(poolMax = 10): Db {
  return (shared ??= createPrisma(process.env["TEST_DATABASE_URL"]!, poolMax));
}

const TABLES = [
  "callback_attempt",
  "callback",
  "credit_note_line",
  "credit_note",
  "invoice_line",
  "invoice",
  "reserved_number",
  "invoice_reservation",
  "invoice_series",
  "outbox",
  "integration_event",
  "integration_api_key",
  "integration",
  "product",
  "invoice_template_config",
  "branding_asset",
  "supplier",
  "admin_refresh_token",
  "admin_user",
  "audit_log",
];

/** TRUNCATE bypasses the no-delete triggers (row-level), which is exactly what tests need. */
export async function resetDb(db: Db) {
  await db.$executeRawUnsafe(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);
}

/** Valid sample GSTIN (Tamil Nadu, state 33) with a correct check digit. */
export const SUPPLIER_GSTIN = "33AAACE1234F1ZD";
/** Valid sample GSTIN in Karnataka (state 29). */
export const KA_CUSTOMER_GSTIN = "29AAACE1234F1Z2";

export async function seedSupplier(db: Db) {
  return db.supplier.create({
    data: {
      legalName: "EFIQ Solutions",
      tradeName: "EFIQ",
      gstin: SUPPLIER_GSTIN,
      stateCode: "33",
      addressLine1: "1 Test Street",
      city: "Chennai",
      state: "Tamil Nadu",
      postalCode: "600001",
      isDefault: true,
    },
  });
}

export async function seedProduct(db: Db, code = "ATS_PRO", gstRateBp = 1800) {
  return db.product.create({ data: { code, name: `Product ${code}`, hsnSac: "998314", gstRateBp } });
}

export const systemActor: AdminActor = { adminId: "00000000-0000-4000-8000-000000000001", requestId: "test" };

export async function seedIntegration(db: Db, code = "EFIQ_ATS", opts: { activate?: boolean; permissions?: string[]; callbackUrl?: string } = {}) {
  const { integration, credentials } = await createIntegration({ db, cipher, appEnv: "test", callbackPolicy: policy, rotationOverlapHours: 24 }, systemActor, {
    code,
    name: code,
    permissions: opts.permissions ?? ["invoices:create", "invoices:read", "credit_notes:create"],
    branding: { accentColor: "#0e9f6e", supportEmail: "support@example.com" },
    callbackUrl: opts.callbackUrl ?? "https://ats.example.com/api/webhooks/billing",
  });
  const id = (integration as { id: string }).id;
  if (opts.activate !== false) await db.integration.update({ where: { id }, data: { status: "ACTIVE" } });
  return { id, ...credentials };
}

export async function seedAdmin(db: Db, email = `admin-${randomUUID().slice(0, 6)}@example.com`) {
  const password = "correct horse battery staple";
  const user = await createAdminUser(db, null, { email, name: "Admin", role: "ADMIN", password });
  return { ...user, password };
}

export function invoiceRequest(overrides: Partial<InvoiceRequest> & { stateCode?: string; items?: InvoiceRequest["items"] } = {}): InvoiceRequest {
  const tx = overrides.source_transaction_id ?? `txn_${randomUUID().slice(0, 12)}`;
  const stateCode = overrides.stateCode ?? "33";
  return {
    source_transaction_id: tx,
    customer: {
      external_customer_id: "cust_1",
      name: "Asha Kumar",
      email: "asha@example.com",
      billing_address: {
        address_line_1: "12 Anna Salai",
        city: "Chennai",
        state: stateCode === "33" ? "Tamil Nadu" : "Karnataka",
        state_code: stateCode,
        postal_code: "600002",
        country: "India",
      },
    },
    transaction: { transaction_date: "2026-12-01T10:00:00.000Z", currency: "INR", description: "ATS Pro" },
    items: overrides.items ?? [{ product_code: "ATS_PRO", name: "ATS Pro, December 2026", quantity: "1", unit_price: "1000.00" }],
    payment: {
      status: "PAID",
      method: "upi",
      transaction_reference: `pay_${tx}`,
      order_reference: `order_${tx}`,
      paid_at: "2026-12-01T10:00:00.000Z",
      ...(overrides.payment ?? {}),
    },
  };
}
