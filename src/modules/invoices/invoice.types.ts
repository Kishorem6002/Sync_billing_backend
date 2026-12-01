import type { ResolvedDesign } from "../pdf/templates/template-design";
import type { BillingFrequency, SupplyType } from "../../generated/prisma/enums";

export interface ProductRate {
  code: string;
  hsnSac: string;
  gstRateBp: number;
  isActive: boolean;
}

export interface CalculatedLine {
  lineNo: number;
  productCode: string;
  name: string;
  description: string | null;
  hsnSac: string;
  quantityMilli: bigint;
  unitPrice: bigint;
  discount: bigint;
  taxableValue: bigint;
  gstRateBp: number;
  cgstAmount: bigint;
  sgstAmount: bigint;
  igstAmount: bigint;
  totalAmount: bigint;
  /** Display unit (pcs, hours, users, seats, subscription...). Never changes the arithmetic. */
  unit: string | null;
  billingFrequency: BillingFrequency | null;
  servicePeriodStart: Date | null;
  servicePeriodEnd: Date | null;
}

export interface CalculatedInvoice {
  supplyType: SupplyType;
  placeOfSupply: string;
  lines: CalculatedLine[];
  taxableValue: bigint;
  cgstAmount: bigint;
  sgstAmount: bigint;
  igstAmount: bigint;
  totalAmount: bigint;
}

/** Customer snapshot stored on the invoice (from the request; never re-read later). */
export interface CustomerSnapshot {
  externalCustomerId: string;
  name: string;
  email: string;
  phone: string | null;
  gstin: string | null;
  billingAddress: {
    addressLine1: string;
    addressLine2: string | null;
    city: string;
    state: string;
    stateCode: string;
    postalCode: string;
    country: string;
  };
  /** Optional delivery address (display only; place of supply follows the billing address). */
  shippingAddress?: CustomerAddress | null;
}

export type CustomerAddress = CustomerSnapshot["billingAddress"];

/** Immutable reference to an uploaded image, frozen onto the invoice at issue. */
export interface BrandingAssetRef {
  id: string;
  sha256: string;
  contentType: string;
  storageKey: string;
  width: number;
  height: number;
}

export interface SupplierBankSnapshot {
  accountName: string | null;
  accountNumber: string | null;
  ifsc: string | null;
  bankName: string | null;
  branch: string | null;
}

export interface SupplierSnapshot {
  legalName: string;
  tradeName: string | null;
  gstin: string;
  stateCode: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  email: string | null;
  phone: string | null;
  /* Added with the invoice template; absent on invoices issued before it (rendered as empty). */
  website?: string | null;
  msmeNumber?: string | null;
  bank?: SupplierBankSnapshot | null;
  invoiceNotes?: string | null;
  paymentTerms?: string | null;
  paymentDueDays?: number;
  signatoryName?: string | null;
  assets?: { logo?: BrandingAssetRef | null; stamp?: BrandingAssetRef | null; signature?: BrandingAssetRef | null };
  /** Invoice design (template + fully resolved options) frozen at issue. Absent before designs existed. */
  template?: ResolvedDesign;
}

export interface PaymentSnapshot {
  status: "PAID";
  method: string;
  transactionReference: string;
  orderReference: string | null;
  paidAt: string;
}
