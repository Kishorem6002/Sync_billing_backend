/** Copy of the worst-case fixture in tests/unit/pdf-renderer.chrome.test.ts (importing the test file would run its suite). */
import type { DocumentView } from "../../src/modules/pdf/templates/document.template";

const long = (n: number, ch = "W") => ch.repeat(n);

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
