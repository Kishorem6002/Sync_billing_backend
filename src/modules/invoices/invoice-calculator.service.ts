import type { BillingFrequency } from "../../generated/prisma/enums";
import { AppError } from "../../shared/errors/app.error";
import { isGstStateCode, stateNameMatchesCode } from "../../shared/utils/gst-state";
import { gstinStateCode, isValidGstin } from "../../shared/utils/gstin";
import { divRoundHalfUp, parseMoney, parseQuantity } from "../../shared/utils/money";
import type { CalculatedInvoice, CalculatedLine, ProductRate } from "./invoice.types";

export interface CalculationItem {
  product_code: string;
  name: string;
  description?: string;
  quantity: string;
  unit_price: string;
  discount?: string;
  unit?: string;
  billing_frequency?: "monthly" | "quarterly" | "annually" | "one_time" | "none";
  service_period?: { start: string; end: string };
}

export interface CalculationInput {
  supplierStateCode: string;
  /** `state` (the name) is optional for callers that only hold the code; when given it must match. */
  customer: { gstin?: string | null; billingAddress: { stateCode: string; country: string; state?: string } };
  items: CalculationItem[];
  products: Map<string, ProductRate>;
}

const FREQUENCY: Record<NonNullable<CalculationItem["billing_frequency"]>, BillingFrequency> = {
  monthly: "MONTHLY",
  quarterly: "QUARTERLY",
  annually: "ANNUALLY",
  one_time: "ONE_TIME",
  none: "NONE",
};

const dateOnly = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const INDIA = new Set(["india", "in", "ind"]);

/**
 * GST computation. Pure and deterministic; all amounts are integer paise.
 *
 * Rules implemented from the company documents:
 *  - place of supply = customer billing state_code; same state as supplier -> CGST+SGST, else IGST
 *  - rate and HSN/SAC come only from the finance-managed product catalogue
 *
 * ASSUMED pending decision B-04 (each isolated here so it can be changed in one place):
 *  - discount is an absolute amount off the line's gross value (qty x unit price)
 *  - rounding is per line, per tax component, half-up to the paisa; no invoice round-off
 *  - CGST and SGST are each computed at half the rate on the line's taxable value
 *  - supplies outside India (exports) are rejected until the export policy is decided
 *  - a customer GSTIN whose state differs from the billing state_code is rejected
 *
 * Rounding (documented contract): every tax component is rounded half-up to the paisa on each
 * line; invoice totals are exact sums of the rounded line values, so the line taxes always add
 * up to the invoice taxes and total = taxable + CGST + SGST + IGST exactly. There is no round-off
 * line. (Intra-state CGST and SGST are each rounded, so on odd half-paise they may total one
 * paisa more than the same supply taxed as IGST.)
 *
 * Place of supply is never guessed: a missing or unknown state code on either side, or a billing
 * state name that names a different state than its code, is rejected with
 * PLACE_OF_SUPPLY_INVALID (or SUPPLIER_NOT_CONFIGURED for the supplier side).
 */
export function calculateInvoice(input: CalculationInput): CalculatedInvoice {
  const { billingAddress } = input.customer;
  if (!INDIA.has(billingAddress.country.trim().toLowerCase())) {
    throw new AppError("UNSUPPORTED_SUPPLY", "Supplies to customers outside India are not supported yet");
  }
  if (!isGstStateCode(input.supplierStateCode)) {
    throw new AppError("SUPPLIER_NOT_CONFIGURED", "The supplier's registered state is not a valid GST state code");
  }
  if (!isGstStateCode(billingAddress.stateCode)) {
    throw new AppError("PLACE_OF_SUPPLY_INVALID", "Billing address state_code is missing or not a GST state code");
  }
  if (billingAddress.state !== undefined && !stateNameMatchesCode(billingAddress.state, billingAddress.stateCode)) {
    throw new AppError("PLACE_OF_SUPPLY_INVALID", `Billing state "${billingAddress.state.slice(0, 60)}" does not match state_code ${billingAddress.stateCode}`);
  }
  if (input.customer.gstin) {
    if (!isValidGstin(input.customer.gstin)) throw new AppError("GSTIN_INVALID", "Customer GSTIN is invalid");
    if (gstinStateCode(input.customer.gstin) !== billingAddress.stateCode) {
      throw new AppError("GSTIN_INVALID", "Customer GSTIN state does not match billing state_code");
    }
  }
  const placeOfSupply = billingAddress.stateCode;
  const intra = placeOfSupply === input.supplierStateCode;

  const lines: CalculatedLine[] = input.items.map((item, idx) => {
    const product = input.products.get(item.product_code);
    if (!product || !product.isActive) {
      throw new AppError("PRODUCT_NOT_CONFIGURED", `Product ${item.product_code} is not configured for GST`, { product_code: item.product_code });
    }
    const quantityMilli = parseQuantity(item.quantity);
    const unitPrice = parseMoney(item.unit_price);
    const discount = item.discount ? parseMoney(item.discount) : 0n;
    const gross = divRoundHalfUp(quantityMilli * unitPrice, 1000n);
    if (discount > gross) {
      throw new AppError("VALIDATION_FAILED", `Discount exceeds the line value on item ${idx + 1}`);
    }
    const taxableValue = gross - discount;
    const tax = lineTax(taxableValue, product.gstRateBp, intra);
    return {
      lineNo: idx + 1,
      productCode: product.code,
      name: item.name,
      description: item.description ?? null,
      hsnSac: product.hsnSac,
      quantityMilli,
      unitPrice,
      discount,
      taxableValue,
      gstRateBp: product.gstRateBp,
      ...tax,
      totalAmount: taxableValue + tax.cgstAmount + tax.sgstAmount + tax.igstAmount,
      unit: item.unit ?? null,
      billingFrequency: item.billing_frequency ? FREQUENCY[item.billing_frequency] : null,
      servicePeriodStart: item.service_period ? dateOnly(item.service_period.start) : null,
      servicePeriodEnd: item.service_period ? dateOnly(item.service_period.end) : null,
    };
  });

  const sum = (f: (l: CalculatedLine) => bigint) => lines.reduce((a, l) => a + f(l), 0n);
  return {
    supplyType: intra ? "INTRA_STATE" : "INTER_STATE",
    placeOfSupply,
    lines,
    taxableValue: sum((l) => l.taxableValue),
    cgstAmount: sum((l) => l.cgstAmount),
    sgstAmount: sum((l) => l.sgstAmount),
    igstAmount: sum((l) => l.igstAmount),
    totalAmount: sum((l) => l.totalAmount),
  };
}

/** Tax on a taxable value at `rateBp` basis points, split for intra-state supply. */
export function lineTax(taxableValue: bigint, rateBp: number, intra: boolean) {
  const rate = BigInt(rateBp);
  if (intra) {
    const half = divRoundHalfUp(taxableValue * rate, 20_000n);
    return { cgstAmount: half, sgstAmount: half, igstAmount: 0n };
  }
  return { cgstAmount: 0n, sgstAmount: 0n, igstAmount: divRoundHalfUp(taxableValue * rate, 10_000n) };
}
