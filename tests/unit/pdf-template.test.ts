import { describe, expect, it } from "vitest";
import { renderDocumentHtml, type DocumentView } from "../../src/modules/pdf/templates/document.template";

const view = (over: Partial<DocumentView> = {}): DocumentView => ({
  title: "Tax Invoice",
  number: "TEST/2627/00001",
  date: "2026-12-01",
  supplier: {
    legalName: "EFIQ Solutions",
    tradeName: null,
    gstin: "33AAACE1234F1ZD",
    stateCode: "33",
    addressLine1: "1 St",
    addressLine2: null,
    city: "Chennai",
    state: "Tamil Nadu",
    postalCode: "600001",
    country: "India",
    email: null,
    phone: null,
  },
  customer: {
    externalCustomerId: "c1",
    name: "Asha",
    email: "a@example.com",
    phone: null,
    gstin: null,
    billingAddress: { addressLine1: "x", addressLine2: null, city: "Chennai", state: "Tamil Nadu", stateCode: "33", postalCode: "600002", country: "India" },
  },
  branding: { integrationName: "EFIQ ATS", accentColor: "#0e9f6e" },
  placeOfSupply: "33",
  supplyType: "INTRA_STATE",
  lines: [
    {
      lineNo: 1,
      name: "ATS Pro",
      description: null,
      hsnSac: "998314",
      quantityMilli: 1000n,
      unitPrice: 100000n,
      discount: 0n,
      taxableValue: 100000n,
      gstRateBp: 1800,
      cgstAmount: 9000n,
      sgstAmount: 9000n,
      igstAmount: 0n,
      totalAmount: 118000n,
    },
  ],
  totals: { taxable: 100000n, cgst: 9000n, sgst: 9000n, igst: 0n, total: 118000n },
  ...over,
});

describe("document template", () => {
  it("renders the legal identifiers and amounts", () => {
    const html = renderDocumentHtml(view());
    expect(html).toContain("TEST/2627/00001");
    expect(html).toContain("33AAACE1234F1ZD");
    expect(html).toContain("998314");
    expect(html).toContain("1,180.00");
    expect(html).toContain("CGST");
    expect(html).not.toContain("IGST</td>");
  });

  it("escapes every snapshot value (no HTML/JS injection from customer data)", () => {
    const html = renderDocumentHtml(
      view({
        customer: { ...view().customer, name: `<script>alert(1)</script>"'&` },
        branding: { integrationName: "<img src=x onerror=alert(1)>", accentColor: "red;}</style><script>" },
      }),
    );
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;");
    expect(html).not.toContain("red;}</style>"); // invalid accent colour falls back
  });
});
