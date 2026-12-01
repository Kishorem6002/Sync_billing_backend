import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { removeBrandingAsset, uploadBrandingAsset } from "../../src/modules/catalog/branding.service";
import { listSuppliers, supplierSchema, upsertSupplier } from "../../src/modules/catalog/catalog.service";
import { acceptEvent } from "../../src/modules/events/event.service";
import { issueInvoiceForEvent, type IssuanceDeps } from "../../src/modules/invoices/invoice.service";
import type { SupplierSnapshot } from "../../src/modules/invoices/invoice.types";
import { generateDocument } from "../../src/modules/pdf/pdf.service";
import { FilesystemDocumentStorage } from "../../src/modules/storage/filesystem-storage.service";
import { sha256Hex } from "../../src/shared/security/hmac";
import { hasDb, invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier, systemActor, testDb } from "../helpers/db";
import { solidPng } from "../helpers/png";

/**
 * Company details and branding are frozen onto the invoice at issue. The PDF is rendered later
 * (asynchronously, and possibly again after a failure); whatever happens to the live settings in
 * between must not change what the issued invoice shows.
 */
describe.skipIf(!hasDb)("invoice snapshot immutability (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  const deps: IssuanceDeps = { db, invoicePrefix: "TEST", creditNotePrefix: "TCN" };
  const dir = mkdtempSync(join(tmpdir(), "sb-branding-"));
  const storage = new FilesystemDocumentStorage(dir);
  const branding = { db, storage, appEnv: "test" };
  const now = new Date("2026-12-01T06:00:00Z");
  let supplierId: string;
  let integrationId: string;

  const settings = (over: Record<string, unknown> = {}) =>
    supplierSchema.parse({
      legalName: "EFIQ Solutions",
      tradeName: "EFIQ",
      gstin: "33AAACE1234F1ZD",
      addressLine1: "1 Test Street",
      city: "Chennai",
      state: "Tamil Nadu",
      postalCode: "600001",
      website: "efiq.example",
      msmeNumber: "UDYAM-TN-02-0000001",
      bankAccountName: "EFIQ Solutions",
      bankAccountNumber: "000111222333",
      bankIfsc: "abcd0123456",
      bankName: "Test Bank",
      bankBranch: "Anna Nagar",
      invoiceNotes: "Original notes",
      paymentTerms: "Net 15",
      paymentDueDays: 15,
      signatoryName: "Original Signatory",
      ...over,
    });

  beforeEach(async () => {
    await resetDb(db);
    supplierId = (await seedSupplier(db)).id;
    await seedProduct(db);
    integrationId = (await seedIntegration(db)).id;
  });
  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    if (hasDb) await db.$disconnect();
  });

  it("re-rendering uses only the snapshot after settings, logo and stamp change", async () => {
    await upsertSupplier(db, systemActor, settings(), { id: supplierId });
    const logoV1 = solidPng(120, 40, [10, 20, 200, 255]);
    const stamp = solidPng(80, 80, [200, 20, 20, 255]);
    await uploadBrandingAsset(branding, systemActor, supplierId, "LOGO", logoV1, "image/png");
    await uploadBrandingAsset(branding, systemActor, supplierId, "STAMP", stamp, "image/png");

    const p = invoiceRequest();
    const { eventId } = await acceptEvent(db, {
      integrationId,
      type: "INVOICE_REQUEST",
      idempotencyKey: `K-${p.source_transaction_id}`,
      sourceTransactionId: p.source_transaction_id,
      payload: p,
    });
    const out = await issueInvoiceForEvent(deps, eventId, now);
    expect(out.kind).toBe("ISSUED");
    const issued = await db.invoice.findFirstOrThrow();
    const snap = issued.supplierSnapshot as unknown as SupplierSnapshot;
    expect(snap).toMatchObject({ website: "efiq.example", invoiceNotes: "Original notes", signatoryName: "Original Signatory", paymentDueDays: 15 });
    expect(snap.bank).toMatchObject({ ifsc: "ABCD0123456", accountNumber: "000111222333" });
    expect(snap.assets?.logo?.sha256).toBe(sha256Hex(logoV1));
    expect(snap.assets?.stamp?.sha256).toBe(sha256Hex(stamp));
    expect(snap.assets?.signature).toBeNull();

    // Everything changes after issue: details, a new logo, the stamp removed, a signature added.
    await upsertSupplier(
      db,
      systemActor,
      settings({ tradeName: "Renamed Co", invoiceNotes: "New notes", bankIfsc: "WXYZ0999999", signatoryName: "New Signatory", paymentDueDays: 30 }),
      { id: supplierId },
    );
    const logoV2 = solidPng(120, 40, [0, 160, 0, 255]);
    await uploadBrandingAsset(branding, systemActor, supplierId, "LOGO", logoV2, "image/png");
    await removeBrandingAsset(db, systemActor, supplierId, "STAMP");
    await uploadBrandingAsset(branding, systemActor, supplierId, "SIGNATURE", solidPng(150, 50), "image/png");
    const live = (await listSuppliers(db))[0]!;
    expect(live.logo?.sha256).toBe(sha256Hex(logoV2));
    expect(live.stamp).toBeNull();

    // The stored snapshot is untouched...
    const again = await db.invoice.findFirstOrThrow();
    expect(again.supplierSnapshot).toEqual(issued.supplierSnapshot);

    // ...and the PDF (rendered only now) shows the issue-time details and images.
    const renderer = { render: vi.fn(async (html: string) => Buffer.from(`%PDF-fake ${sha256Hex(html)}`)), close: vi.fn() };
    expect(await generateDocument({ db, renderer, storage, appEnv: "test" }, issued.id)).toBe("GENERATED");
    const html = renderer.render.mock.calls[0]![0];
    expect(html).toContain("Original notes");
    expect(html).toContain("Original Signatory");
    expect(html).toContain("ABCD0123456");
    expect(html).toContain("16 Dec 2026"); // due date from the snapshotted 15 days
    expect(html).not.toContain("Renamed Co");
    expect(html).not.toContain("New notes");
    expect(html).not.toContain("WXYZ0999999");
    expect(html).toContain(`data:image/png;base64,${logoV1.toString("base64")}`);
    expect(html).not.toContain(logoV2.toString("base64"));
    expect(html).toContain(stamp.toString("base64")); // removed from settings, still on this invoice
    expect(html.match(/<img /g)).toHaveLength(2); // logo + stamp; the later signature is not on it
  });

  it("branding assets are immutable in the database", async () => {
    const a = await uploadBrandingAsset(branding, systemActor, supplierId, "LOGO", solidPng(64, 64), "image/png");
    await expect(db.brandingAsset.update({ where: { id: a!.id }, data: { width: 1 } })).rejects.toThrow(/SB_IMMUTABLE/);
    await expect(db.brandingAsset.delete({ where: { id: a!.id } })).rejects.toThrow(/SB_IMMUTABLE/);
  });

  it("uploading the same image twice reuses the write-once object", async () => {
    const img = solidPng(64, 64);
    const a = await uploadBrandingAsset(branding, systemActor, supplierId, "LOGO", img, "image/png");
    const b = await uploadBrandingAsset(branding, systemActor, supplierId, "LOGO", img, "image/png");
    expect(a!.sha256).toBe(b!.sha256);
    const rows = await db.brandingAsset.findMany({ where: { supplierId } });
    expect(new Set(rows.map((r) => r.storageKey)).size).toBe(1);
  });

  it("rejects a supplier whose state does not match its GSTIN", async () => {
    await expect(upsertSupplier(db, systemActor, settings({ state: "Karnataka" }), { id: supplierId })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});
