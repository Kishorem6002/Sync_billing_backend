import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listTemplates, previewTemplate, resetTemplate, saveTemplate, setDefaultTemplate } from "../../src/modules/catalog/invoice-template.service";
import { acceptEvent } from "../../src/modules/events/event.service";
import { issueInvoiceForEvent, type IssuanceDeps } from "../../src/modules/invoices/invoice.service";
import type { SupplierSnapshot } from "../../src/modules/invoices/invoice.types";
import { generateDocument } from "../../src/modules/pdf/pdf.service";
import { FilesystemDocumentStorage } from "../../src/modules/storage/filesystem-storage.service";
import { hasDb, invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier, systemActor, testDb } from "../helpers/db";

/**
 * Template gallery persistence and the guarantee that the template an invoice was issued with is
 * the one its PDF uses, whatever happens to the template settings afterwards.
 */
describe.skipIf(!hasDb)("invoice template gallery (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  const deps: IssuanceDeps = { db, invoicePrefix: "TEST", creditNotePrefix: "TCN" };
  const dir = mkdtempSync(join(tmpdir(), "sb-templates-"));
  const storage = new FilesystemDocumentStorage(dir);
  let supplierId: string;
  let integrationId: string;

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

  async function issue() {
    const p = invoiceRequest();
    const { eventId } = await acceptEvent(db, {
      integrationId,
      type: "INVOICE_REQUEST",
      idempotencyKey: `K-${p.source_transaction_id}`,
      sourceTransactionId: p.source_transaction_id,
      payload: p,
    });
    const out = await issueInvoiceForEvent(deps, eventId, new Date("2026-12-01T06:00:00Z"));
    expect(out.kind).toBe("ISSUED");
    return db.invoice.findFirstOrThrow({ where: { sourceTransactionId: p.source_transaction_id } });
  }
  async function renderHtml(invoiceId: string) {
    const renderer = { render: vi.fn(async (_html: string) => Buffer.from("%PDF-fake")), close: vi.fn() };
    await generateDocument({ db, renderer, storage, appEnv: "test" }, invoiceId);
    return renderer.render.mock.calls[0]![0];
  }

  it("new suppliers default to Classic with no saved customisation", async () => {
    const t = await listTemplates(db, supplierId);
    expect(t.defaultKey).toBe("classic");
    expect(t.templates.map((x) => x.key)).toEqual(["classic", "modern", "corporate", "elegant", "bold"]);
    expect(t.templates.every((x) => !x.customized)).toBe(true);
  });

  it("saves, reloads, resets customisation and changes the default", async () => {
    await saveTemplate(db, systemActor, supplierId, "modern", { options: { primaryColor: "#be123c", sections: { stamp: false } } });
    let t = await listTemplates(db, supplierId);
    const modern = t.templates.find((x) => x.key === "modern")!;
    expect(modern.customized).toBe(true);
    expect(modern.options.primaryColor).toBe("#be123c");
    expect(modern.options.sections.stamp).toBe(false);
    expect(modern.options.fontFamily).toBe("trebuchet"); // untouched options keep template defaults

    await setDefaultTemplate(db, systemActor, supplierId, "modern");
    expect((await listTemplates(db, supplierId)).defaultKey).toBe("modern");

    await resetTemplate(db, systemActor, supplierId, "modern");
    t = await listTemplates(db, supplierId);
    expect(t.templates.find((x) => x.key === "modern")!.customized).toBe(false);
    expect(t.defaultKey).toBe("modern");
    const actions = (await db.auditLog.findMany({ where: { entityId: supplierId }, orderBy: { createdAt: "asc" } })).map((a) => a.action);
    expect(actions).toEqual(["INVOICE_TEMPLATE_SAVED", "INVOICE_TEMPLATE_DEFAULT_SET", "INVOICE_TEMPLATE_RESET"]);
  });

  it("issued invoices use the default template at issue, and later template changes never alter them", async () => {
    await saveTemplate(db, systemActor, supplierId, "corporate", { options: { primaryColor: "#14532d", footerText: "Corporate footer v1" } });
    await setDefaultTemplate(db, systemActor, supplierId, "corporate");
    const first = await issue();
    expect((first.supplierSnapshot as unknown as SupplierSnapshot).template).toMatchObject({
      key: "corporate",
      options: { primaryColor: "#14532d", footerText: "Corporate footer v1" },
    });

    // Edit that template and switch the default; issue a second invoice.
    await saveTemplate(db, systemActor, supplierId, "corporate", { options: { primaryColor: "#7f1d1d", footerText: "Corporate footer v2" } });
    await setDefaultTemplate(db, systemActor, supplierId, "elegant");
    const second = await issue();
    expect((second.supplierSnapshot as unknown as SupplierSnapshot).template?.key).toBe("elegant");

    const html1 = await renderHtml(first.id);
    expect(html1).toContain("t-corporate");
    expect(html1).toContain("#14532d");
    expect(html1).toContain("Corporate footer v1");
    expect(html1).not.toContain("Corporate footer v2");
    expect(html1).not.toContain("#7f1d1d");

    const html2 = await renderHtml(second.id);
    expect(html2).toContain("t-elegant");
    expect(html2).toContain("Palatino");
  });

  it("preview uses the supplier's real details with sample customer and lines", async () => {
    const p = await previewTemplate({ db, storage }, { supplierId, key: "bold", options: { primaryColor: "#0e7490" }, scenario: "inter" });
    const supplier = await db.supplier.findUniqueOrThrow({ where: { id: supplierId } });
    expect(p.html).toContain(supplier.gstin);
    expect(p.html).toContain("t-bold");
    expect(p.html).toContain("#0e7490");
    expect(p.html).toContain(">IGST</th>");
    expect(p.placeholders).toEqual(["logo", "stamp", "signature"]);
    const sample = await previewTemplate({ db, storage }, { supplierId: null, key: "classic", options: {}, scenario: "long" });
    expect(sample.sampleCompany).toBe(true);
    expect((sample.html.match(/<tr>/g) ?? []).length).toBeGreaterThan(20);
  });
});
