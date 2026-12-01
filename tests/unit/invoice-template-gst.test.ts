import { describe, expect, it } from "vitest";
import { productSchema } from "../../src/modules/catalog/catalog.service";
import { calculateInvoice, type CalculationItem } from "../../src/modules/invoices/invoice-calculator.service";
import type { ProductRate } from "../../src/modules/invoices/invoice.types";
import { amountInWords, renderDocumentHtml, type DocumentView } from "../../src/modules/pdf/templates/document.template";
import { stateNameMatchesCode } from "../../src/shared/utils/gst-state";
import { invoiceRequestSchema } from "../../src/shared/validators/invoice-request.schema";

/**
 * GST rules for the invoice template (supplier registered in Tamil Nadu, 33), the SaaS item model,
 * and the template's rendering of stored values. All amounts are integer paise.
 */
const products = new Map<string, ProductRate>([
  ["SAAS", { code: "SAAS", hsnSac: "998314", gstRateBp: 1800, isActive: true }],
  ["LAPTOP", { code: "LAPTOP", hsnSac: "847130", gstRateBp: 1800, isActive: true }],
  ["BOOK", { code: "BOOK", hsnSac: "490199", gstRateBp: 500, isActive: true }],
]);

const billing = (stateCode: string, state?: string) => ({
  gstin: null,
  billingAddress: { stateCode, country: "India", ...(state !== undefined && { state }) },
});
const item = (over: Partial<CalculationItem> = {}): CalculationItem => ({ product_code: "SAAS", name: "Plan", quantity: "1", unit_price: "1000.00", ...over });
const calc = (stateCode: string, items: CalculationItem[], state?: string, supplierStateCode = "33") =>
  calculateInvoice({ supplierStateCode, customer: billing(stateCode, state), items, products });

describe("GST: supplier state vs place of supply", () => {
  it("same state (Tamil Nadu -> Tamil Nadu) is CGST 9% + SGST 9%", () => {
    const r = calc("33", [item()], "Tamil Nadu");
    expect(r.supplyType).toBe("INTRA_STATE");
    expect([r.taxableValue, r.cgstAmount, r.sgstAmount, r.igstAmount, r.totalAmount]).toEqual([100000n, 9000n, 9000n, 0n, 118000n]);
    expect(r.lines[0]).toMatchObject({ gstRateBp: 1800, cgstAmount: 9000n, sgstAmount: 9000n, igstAmount: 0n });
  });

  it("different state (Tamil Nadu -> Karnataka) is IGST 18% only", () => {
    const r = calc("29", [item()], "Karnataka");
    expect(r.supplyType).toBe("INTER_STATE");
    expect([r.cgstAmount, r.sgstAmount, r.igstAmount, r.totalAmount]).toEqual([0n, 0n, 18000n, 118000n]);
  });

  it("rejects a missing or unknown billing state code instead of defaulting", () => {
    for (const code of ["", "00", "39", "XX"]) {
      expect(() => calc(code, [item()])).toThrow(expect.objectContaining({ code: "PLACE_OF_SUPPLY_INVALID" }));
    }
  });

  it("rejects a billing state name that names a different state than its code", () => {
    expect(() => calc("33", [item()], "Karnataka")).toThrow(expect.objectContaining({ code: "PLACE_OF_SUPPLY_INVALID" }));
    expect(() => calc("33", [item()], "Atlantis")).toThrow(expect.objectContaining({ code: "PLACE_OF_SUPPLY_INVALID" }));
  });

  it("accepts normalized spellings and ISO codes of the same state", () => {
    for (const name of ["Tamil Nadu", "TAMIL NADU", "Tamilnadu", "tamil-nadu", "TN"]) expect(stateNameMatchesCode(name, "33")).toBe(true);
    expect(stateNameMatchesCode("Orissa", "21")).toBe(true);
    expect(stateNameMatchesCode("Jammu & Kashmir", "01")).toBe(true);
    expect(stateNameMatchesCode("Kerala", "33")).toBe(false);
  });

  it("rejects an invalid supplier registered state", () => {
    expect(() => calc("33", [item()], "Tamil Nadu", "00")).toThrow(expect.objectContaining({ code: "SUPPLIER_NOT_CONFIGURED" }));
  });

  it("new catalogue products default to 18%", () => {
    expect(productSchema.parse({ code: "NEW", name: "New", hsnSac: "998314" }).gstRateBp).toBe(1800);
  });
});

describe("GST: rounding and aggregation", () => {
  it("line taxes are rounded half-up per component and the invoice totals are their exact sums", () => {
    const items = [
      item({ unit_price: "333.33" }),
      item({ unit_price: "0.05" }),
      item({ quantity: "3", unit_price: "16.67" }),
      item({ product_code: "BOOK", unit_price: "99.99" }),
    ];
    for (const [code, state] of [
      ["33", "Tamil Nadu"],
      ["29", "Karnataka"],
    ] as const) {
      const r = calc(code, items, state);
      const sum = (f: (l: (typeof r.lines)[number]) => bigint) => r.lines.reduce((a, l) => a + f(l), 0n);
      expect(r.taxableValue).toBe(sum((l) => l.taxableValue));
      expect(r.cgstAmount).toBe(sum((l) => l.cgstAmount));
      expect(r.sgstAmount).toBe(sum((l) => l.sgstAmount));
      expect(r.igstAmount).toBe(sum((l) => l.igstAmount));
      expect(r.totalAmount).toBe(r.taxableValue + r.cgstAmount + r.sgstAmount + r.igstAmount);
      for (const l of r.lines) expect(l.totalAmount).toBe(l.taxableValue + l.cgstAmount + l.sgstAmount + l.igstAmount);
    }
    // 5 paise at 9%: 0.45 paise rounds to 0 per component; 333.33 at 9%: 2999.97 -> 3000.
    const intra = calc("33", [item({ unit_price: "0.05" }), item({ unit_price: "333.33" })], "Tamil Nadu");
    expect(intra.lines.map((l) => l.cgstAmount)).toEqual([0n, 3000n]);
  });

  it("decimal quantities are exact (1.5 x 999.99 = 1499.985 -> 1499.99)", () => {
    const r = calc("29", [item({ quantity: "1.5", unit_price: "999.99", unit: "hours" })], "Karnataka");
    expect(r.lines[0]).toMatchObject({ quantityMilli: 1500n, taxableValue: 149999n, igstAmount: 27000n, unit: "hours" });
  });
});

describe("item model: physical goods and SaaS", () => {
  it("single annual subscription: quantity 1, billed annually, Rs 12,000", () => {
    const r = calc(
      "29",
      [
        item({
          name: "Pro plan",
          unit: "subscription",
          unit_price: "12000.00",
          billing_frequency: "annually",
          service_period: { start: "2026-04-01", end: "2027-03-31" },
        }),
      ],
      "Karnataka",
    );
    const l = r.lines[0]!;
    expect(l).toMatchObject({ quantityMilli: 1000n, unitPrice: 1200000n, taxableValue: 1200000n, igstAmount: 216000n, totalAmount: 1416000n });
    expect(l.billingFrequency).toBe("ANNUALLY");
    expect(l.servicePeriodStart?.toISOString().slice(0, 10)).toBe("2026-04-01");
    expect(l.servicePeriodEnd?.toISOString().slice(0, 10)).toBe("2027-03-31");
  });

  it("5 seats billed monthly at Rs 2,000 = Rs 10,000", () => {
    const r = calc("33", [item({ name: "Team seats", quantity: "5", unit: "seats", unit_price: "2000.00", billing_frequency: "monthly" })], "Tamil Nadu");
    expect(r.lines[0]).toMatchObject({
      quantityMilli: 5000n,
      taxableValue: 1000000n,
      cgstAmount: 90000n,
      sgstAmount: 90000n,
      billingFrequency: "MONTHLY",
      unit: "seats",
    });
    expect(r.totalAmount).toBe(1180000n);
  });

  it("physical goods: 2 laptops at Rs 50,000 = Rs 1,00,000, no subscription fields", () => {
    const r = calc("29", [item({ product_code: "LAPTOP", name: "Laptop", quantity: "2", unit: "pcs", unit_price: "50000.00" })], "Karnataka");
    expect(r.lines[0]).toMatchObject({
      taxableValue: 10000000n,
      igstAmount: 1800000n,
      totalAmount: 11800000n,
      billingFrequency: null,
      servicePeriodStart: null,
    });
  });

  it("request schema: new fields are optional, validated, and old payloads still parse", () => {
    const base = {
      source_transaction_id: "tx_1",
      customer: {
        external_customer_id: "c1",
        name: "Asha",
        email: "a@example.com",
        billing_address: { address_line_1: "1 St", city: "Chennai", state: "Tamil Nadu", state_code: "33", postal_code: "600001", country: "India" },
      },
      transaction: { transaction_date: "2026-12-01T10:00:00+05:30", currency: "INR", description: "Order" },
      items: [{ product_code: "SAAS", name: "Plan", quantity: "1", unit_price: "100.00" }],
      payment: { status: "PAID", method: "UPI", transaction_reference: "r1", paid_at: "2026-12-01T10:00:00+05:30" },
    };
    expect(invoiceRequestSchema.safeParse(base).success).toBe(true);
    const withItem = (extra: object) => ({ ...base, items: [{ ...base.items[0], ...extra }] });
    expect(
      invoiceRequestSchema.safeParse(withItem({ unit: "seats", billing_frequency: "monthly", service_period: { start: "2026-12-01", end: "2026-12-31" } }))
        .success,
    ).toBe(true);
    expect(invoiceRequestSchema.safeParse(withItem({ billing_frequency: "weekly" })).success).toBe(false);
    expect(invoiceRequestSchema.safeParse(withItem({ service_period: { start: "2027-01-01", end: "2026-12-31" } })).success).toBe(false);
  });
});

describe("invoice template renders stored values", () => {
  const view = (over: Partial<DocumentView> = {}): DocumentView => ({
    title: "Tax Invoice",
    number: "TEST/2627/00001",
    date: "2026-12-01",
    dueDate: "2026-12-16",
    supplier: {
      legalName: "Example Labs Private Limited",
      tradeName: "Example Labs",
      gstin: "33AAACE1234F1ZD",
      stateCode: "33",
      addressLine1: "1 Test Street",
      addressLine2: null,
      city: "Chennai",
      state: "Tamil Nadu",
      postalCode: "600001",
      country: "India",
      email: "billing@example.test",
      phone: "+91 44 0000 0000",
      website: "example.test",
      msmeNumber: "UDYAM-TN-02-0000001",
      bank: { accountName: "Example Labs Pvt Ltd", accountNumber: "000111222333", ifsc: "ABCD0123456", bankName: "Test Bank", branch: "Anna Nagar" },
      invoiceNotes: "Thank you for your business.",
      paymentTerms: "Net 15",
      paymentDueDays: 15,
      signatoryName: "R. Kumar",
    },
    customer: {
      externalCustomerId: "c1",
      name: "Acme <Retail>",
      email: "a@example.com",
      phone: null,
      gstin: null,
      billingAddress: {
        addressLine1: "2 Market Road",
        addressLine2: null,
        city: "Bengaluru",
        state: "Karnataka",
        stateCode: "29",
        postalCode: "560001",
        country: "India",
      },
    },
    branding: { integrationName: "EFIQ ATS" },
    placeOfSupply: "29",
    supplyType: "INTER_STATE",
    lines: [
      {
        lineNo: 1,
        name: "Pro plan",
        description: "Annual subscription",
        hsnSac: "998314",
        quantityMilli: 1000n,
        unitPrice: 1200000n,
        discount: 0n,
        taxableValue: 1200000n,
        gstRateBp: 1800,
        cgstAmount: 0n,
        sgstAmount: 0n,
        igstAmount: 216000n,
        totalAmount: 1416000n,
        unit: "subscription",
        billingFrequency: "ANNUALLY",
        servicePeriodStart: new Date("2026-04-01T00:00:00Z"),
        servicePeriodEnd: new Date("2027-03-31T00:00:00Z"),
      },
    ],
    totals: { taxable: 1200000n, cgst: 0n, sgst: 0n, igst: 216000n, total: 1416000n },
    balanceDue: 1416000n,
    ...over,
  });

  it("inter-state shows only the IGST column and summary row", () => {
    const html = renderDocumentHtml(view());
    expect(html).toContain(">IGST</th>");
    expect(html).not.toContain(">CGST</th>");
    expect(html).toContain("IGST (18%)");
    expect(html).not.toMatch(/CGST \(/);
  });

  it("intra-state shows CGST and SGST at half rate and no IGST", () => {
    const html = renderDocumentHtml(
      view({
        supplyType: "INTRA_STATE",
        placeOfSupply: "33",
        lines: [{ ...view().lines[0]!, cgstAmount: 108000n, sgstAmount: 108000n, igstAmount: 0n }],
        totals: { taxable: 1200000n, cgst: 108000n, sgst: 108000n, igst: 0n, total: 1416000n },
      }),
    );
    expect(html).toContain(">CGST</th>");
    expect(html).toContain(">SGST</th>");
    expect(html).not.toContain(">IGST</th>");
    expect(html).toContain("CGST (9%)");
    expect(html).toContain("SGST (9%)");
  });

  it("shows company details, terms, words, red balance due, SaaS line details and the footer", () => {
    const html = renderDocumentHtml(view());
    for (const s of [
      "TAX INVOICE",
      "Example Labs",
      "UDYAM-TN-02-0000001",
      "33AAACE1234F1ZD",
      "Net 15",
      "16 Dec 2026",
      "Karnataka (29)",
      "ABCD0123456",
      "R. Kumar",
      "Authorized Signatory",
      "Generated by Sync Billing",
    ]) {
      expect(html).toContain(s);
    }
    expect(html).toContain("Indian Rupee Fourteen Thousand One Hundred Sixty Only");
    expect(html).toMatch(/class="due"><td>Balance Due<\/td><td class="num">₹14,160\.00/);
    expect(html).toContain("Billed annually");
    expect(html).toContain("Service period 01 Apr 2026 to 31 Mar 2027");
    expect(html).toContain('<div class="sub">subscription</div>'); // unit under the quantity
    expect(html).not.toMatch(/zoho/i);
  });

  it("a paid invoice shows the payment made and a zero balance", () => {
    const html = renderDocumentHtml(view({ balanceDue: 0n }));
    expect(html).toContain("Payment Made");
    expect(html).toMatch(/Balance Due<\/td><td class="num">₹0\.00/);
  });

  it("escapes every interpolated value and renders legacy lines without unit or period", () => {
    const legacy = {
      ...view().lines[0]!,
      unit: undefined,
      billingFrequency: undefined,
      servicePeriodStart: undefined,
      servicePeriodEnd: undefined,
      name: '<img src=x onerror="1">',
    };
    const html = renderDocumentHtml(view({ lines: [legacy] }));
    expect(html).toContain("Acme &lt;Retail&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;1&quot;&gt;");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("Service period");
  });

  it("embeds images only from the provided data URLs and never anything else", () => {
    expect(renderDocumentHtml(view())).not.toContain("<img");
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const html = renderDocumentHtml(view({ images: { logo: png, stamp: png, signature: png } }));
    expect(html.match(/<img /g)).toHaveLength(3);
    expect(html).not.toMatch(/src="(?!data:image\/png;base64,)/);
  });

  it("amount in words uses the Indian system with paise", () => {
    expect(amountInWords(1416000n)).toBe("Indian Rupee Fourteen Thousand One Hundred Sixty Only");
    expect(amountInWords(11800000n)).toBe("Indian Rupee One Lakh Eighteen Thousand Only");
    expect(amountInWords(123456789n)).toBe("Indian Rupee Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven and Eighty Nine Paise Only");
    expect(amountInWords(25000000000n)).toBe("Indian Rupee Twenty Five Crore Only");
    expect(amountInWords(0n)).toBe("Indian Rupee Zero Only");
  });
});
