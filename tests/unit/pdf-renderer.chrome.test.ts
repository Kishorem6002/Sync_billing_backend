import { existsSync } from "node:fs";
import puppeteer from "puppeteer";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { metrics } from "../../src/infrastructure/monitoring/metrics";
import { pinPdfTimestamps } from "../../src/modules/pdf/pdf-normalize";
import { PdfRenderTimeoutError, PuppeteerPdfRenderer } from "../../src/modules/pdf/pdf-renderer.service";
import { renderDocumentHtml, type DocumentView } from "../../src/modules/pdf/templates/document.template";

/** REAL headless Chrome (Puppeteer's bundled build). Each test skips itself when Chrome is not installed. */
let chrome = false;

const long = (n: number, ch = "W") => ch.repeat(n);

/** Worst case allowed by the request schema: 100 lines, maximum-length names and descriptions. */
export function maxSizeInvoiceView(): DocumentView {
  return {
    title: "Tax Invoice",
    number: "TEST/2627/99999",
    date: "2026-12-01",
    supplier: {
      legalName: long(200),
      tradeName: long(200),
      gstin: "33AAACE1234F1ZD",
      stateCode: "33",
      addressLine1: long(200),
      addressLine2: long(200),
      city: long(100),
      state: "Tamil Nadu",
      postalCode: "600001",
      country: "India",
      email: "billing@example.com",
      phone: "+91 44 0000 0000",
    },
    customer: {
      externalCustomerId: long(100),
      name: long(200),
      email: "a@example.com",
      phone: "+91 90000 00000",
      gstin: "33AAACE1234F1ZD",
      billingAddress: { addressLine1: long(200), addressLine2: long(200), city: long(100), state: long(100), stateCode: "33", postalCode: "600002", country: long(60) },
    },
    branding: { integrationName: long(100), accentColor: "#0e9f6e" },
    placeOfSupply: "33",
    supplyType: "INTRA_STATE",
    lines: Array.from({ length: 100 }, (_, i) => ({
      lineNo: i + 1,
      name: long(200, "Ж"),
      description: long(300, "₹"),
      hsnSac: "998314",
      quantityMilli: 999_999_000n,
      unitPrice: 99_999_999_99n,
      discount: 0n,
      taxableValue: 99_999_999_99n,
      gstRateBp: 1800,
      cgstAmount: 9_000_000_00n,
      sgstAmount: 9_000_000_00n,
      igstAmount: 0n,
      totalAmount: 117_999_999_99n,
    })),
    totals: { taxable: 9_999_999_999_00n, cgst: 900_000_000_00n, sgst: 900_000_000_00n, igst: 0n, total: 11_799_999_999_00n },
    payment: { status: "PAID", method: "upi", transactionReference: long(100), orderReference: long(100), paidAt: "2026-12-01T10:00:00.000Z" },
  } as DocumentView;
}

describe("Puppeteer renderer with real Chrome", () => {
  beforeAll(async () => {
    chrome = await Promise.resolve(puppeteer.executablePath())
      .then((p) => existsSync(p))
      .catch(() => false);
  });
  beforeEach((ctx) => {
    if (!chrome) ctx.skip();
  });
  const renderers: PuppeteerPdfRenderer[] = [];
  const make = (timeoutMs = 30_000, maxRenders = 500) => {
    const r = new PuppeteerPdfRenderer(timeoutMs, { maxRendersPerBrowser: maxRenders });
    renderers.push(r);
    return r;
  };
  afterAll(async () => {
    await Promise.all(renderers.map((r) => r.close()));
  });

  it("re-rendering the same document is byte-identical after timestamp pinning", async () => {
    const r = make();
    const html = renderDocumentHtml(maxSizeInvoiceView());
    const a = await r.render(html);
    await new Promise((res) => setTimeout(res, 1100)); // cross a second boundary
    const b = await r.render(html);
    expect(a.equals(b)).toBe(false); // raw Chrome output embeds the render time
    const issued = new Date("2026-12-01T10:00:00Z");
    const pa = pinPdfTimestamps(a, issued);
    const pb = pinPdfTimestamps(b, issued);
    expect(pa.pinned).toBe(true);
    expect(pa.pdf.equals(pb.pdf)).toBe(true);
  }, 60_000);

  it("measures the largest invoice the schema allows (evidence for PDF_MAX_BYTES)", async () => {
    const r = make();
    const pdf = await r.render(renderDocumentHtml(maxSizeInvoiceView()));
    // Printed so the measured value is visible in the test log and can be cited.
    process.stdout.write(`
[measure] max-size 100-line invoice PDF: ${pdf.length} bytes
`);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.length).toBeLessThan(5 * 1024 * 1024);
  }, 60_000);

  it("a render exceeding its deadline fails, kills the browser, and the next render recovers", async () => {
    metrics.reset();
    const r = make(1_000);
    const huge = `<html><body><table>${"<tr><td>row</td><td>value</td><td>more</td></tr>".repeat(300_000)}</table></body></html>`;
    const started = Date.now();
    await expect(r.render(huge)).rejects.toSatisfy((e: unknown) => e instanceof PdfRenderTimeoutError || /timed? ?out/i.test(String((e as Error).message)));
    expect(Date.now() - started).toBeLessThan(15_000);
    const ok = await r.render("<html><body>after timeout</body></html>");
    expect(ok.subarray(0, 5).toString()).toBe("%PDF-");
  }, 60_000);

  it("a crashed browser is relaunched on the next render and counted", async () => {
    metrics.reset();
    const r = make();
    await r.render("<p>one</p>");
    const browser = await (r as unknown as { slot: { browser: Promise<import("puppeteer").Browser> } }).slot.browser;
    browser.process()!.kill("SIGKILL");
    // At most one render may fail transiently (BullMQ retries it); the next one must recover.
    const first = await r.render("<p>two</p>").then(
      (b) => b,
      (e: Error) => e,
    );
    const pdf = first instanceof Buffer ? first : await r.render("<p>three</p>");
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(metrics.counter("pdf_browser_crashes_total")).toBe(1);
    expect(metrics.counter("pdf_browser_launches_total")).toBe(2);
  }, 60_000);

  it("recycles the browser after the configured number of renders, never mid-render", async () => {
    metrics.reset();
    const r = make(30_000, 2);
    await Promise.all([r.render("<p>1</p>"), r.render("<p>2</p>")]);
    await r.render("<p>3</p>");
    expect(metrics.counter("pdf_browser_launches_total")).toBe(2);
    expect(metrics.counter("pdf_browser_crashes_total")).toBe(0);
  }, 60_000);
});
