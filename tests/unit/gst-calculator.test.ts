import { describe, expect, it } from "vitest";
import { calculateInvoice, lineTax } from "../../src/modules/invoices/invoice-calculator.service";
import type { ProductRate } from "../../src/modules/invoices/invoice.types";

const products = new Map<string, ProductRate>([
  ["SAAS", { code: "SAAS", hsnSac: "998314", gstRateBp: 1800, isActive: true }],
  ["ZERO", { code: "ZERO", hsnSac: "999999", gstRateBp: 0, isActive: true }],
  ["OLD", { code: "OLD", hsnSac: "998314", gstRateBp: 1800, isActive: false }],
]);
const customer = (stateCode: string, extra: { gstin?: string; country?: string } = {}) => ({
  gstin: extra.gstin ?? null,
  billingAddress: { stateCode, country: extra.country ?? "India" },
});
const item = (over: Partial<{ product_code: string; quantity: string; unit_price: string; discount: string }> = {}) => ({
  product_code: "SAAS",
  name: "Plan",
  quantity: "1",
  unit_price: "1000.00",
  ...over,
});

describe("GST calculation", () => {
  it("intra-state supply splits into CGST + SGST", () => {
    const r = calculateInvoice({ supplierStateCode: "33", customer: customer("33"), items: [item()], products });
    expect(r.supplyType).toBe("INTRA_STATE");
    expect(r.placeOfSupply).toBe("33");
    expect(r.taxableValue).toBe(100000n);
    expect(r.cgstAmount).toBe(9000n);
    expect(r.sgstAmount).toBe(9000n);
    expect(r.igstAmount).toBe(0n);
    expect(r.totalAmount).toBe(118000n);
  });

  it("inter-state supply uses IGST", () => {
    const r = calculateInvoice({ supplierStateCode: "33", customer: customer("29"), items: [item()], products });
    expect(r.supplyType).toBe("INTER_STATE");
    expect(r.igstAmount).toBe(18000n);
    expect(r.cgstAmount + r.sgstAmount).toBe(0n);
    expect(r.totalAmount).toBe(118000n);
  });

  it("applies quantity, discount and per-line half-up rounding exactly", () => {
    // 3 x 333.33 = 999.99 - 0.99 discount = 999.00 taxable; IGST 18% = 179.82
    const r = calculateInvoice({
      supplierStateCode: "33",
      customer: customer("29"),
      items: [item({ quantity: "3", unit_price: "333.33", discount: "0.99" })],
      products,
    });
    expect(r.lines[0]!.taxableValue).toBe(99900n);
    expect(r.igstAmount).toBe(17982n);
    // Half-up at the paisa: taxable 0.25 at 9% CGST = 0.0225 -> 0.02; at 18% IGST 0.045 -> 0.05
    expect(lineTax(25n, 1800, true)).toEqual({ cgstAmount: 2n, sgstAmount: 2n, igstAmount: 0n });
    expect(lineTax(25n, 1800, false)).toEqual({ cgstAmount: 0n, sgstAmount: 0n, igstAmount: 5n });
  });

  it("totals equal the sum of lines (no hidden round-off)", () => {
    const r = calculateInvoice({
      supplierStateCode: "33",
      customer: customer("33"),
      items: [item({ unit_price: "10.01" }), item({ product_code: "ZERO", unit_price: "5.55", quantity: "2" })],
      products,
    });
    const sum = r.lines.reduce((a, l) => a + l.totalAmount, 0n);
    expect(r.totalAmount).toBe(sum);
    expect(r.lines[1]!.cgstAmount).toBe(0n);
  });

  it("rejects unknown or inactive products instead of guessing a rate", () => {
    expect(() => calculateInvoice({ supplierStateCode: "33", customer: customer("33"), items: [item({ product_code: "NOPE" })], products })).toThrow(
      /not configured/,
    );
    expect(() => calculateInvoice({ supplierStateCode: "33", customer: customer("33"), items: [item({ product_code: "OLD" })], products })).toThrow(
      /not configured/,
    );
  });

  it("rejects a discount larger than the line", () => {
    expect(() => calculateInvoice({ supplierStateCode: "33", customer: customer("33"), items: [item({ discount: "1000.01" })], products })).toThrow(/Discount/);
  });

  it("rejects exports and GSTIN/state mismatches (pending decision B-04)", () => {
    expect(() => calculateInvoice({ supplierStateCode: "33", customer: customer("33", { country: "Singapore" }), items: [item()], products })).toThrow(
      /outside India/,
    );
    expect(() => calculateInvoice({ supplierStateCode: "33", customer: customer("33", { gstin: "29AAACE1234F1Z2" }), items: [item()], products })).toThrow(
      /does not match/,
    );
    expect(() => calculateInvoice({ supplierStateCode: "33", customer: customer("29", { gstin: "29AAACE1234F1Z3" }), items: [item()], products })).toThrow(
      /invalid/,
    );
  });

  it("accepts a B2B customer whose GSTIN matches the billing state", () => {
    const r = calculateInvoice({ supplierStateCode: "33", customer: customer("29", { gstin: "29AAACE1234F1Z2" }), items: [item()], products });
    expect(r.igstAmount).toBe(18000n);
  });
});
