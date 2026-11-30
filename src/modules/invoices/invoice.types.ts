import type { SupplyType } from "../../generated/prisma/enums";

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
}

export interface PaymentSnapshot {
  status: "PAID";
  method: string;
  transactionReference: string;
  orderReference: string | null;
  paidAt: string;
}
