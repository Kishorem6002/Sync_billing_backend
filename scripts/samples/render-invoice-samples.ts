/**
 * Renders sample invoices with the production template and renderer, for visual review:
 *   (a) intra-state (CGST + SGST), (b) inter-state (IGST), (c) many long lines over several pages.
 *
 *   npx tsx scripts/samples/render-invoice-samples.ts [outDir]
 *
 * Amounts come from the real invoice calculator. Company, customer and artwork are synthetic
 * (generated geometric images; no third-party branding). Nothing touches a database or storage.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { calculateInvoice, type CalculationItem } from "../../src/modules/invoices/invoice-calculator.service";
import type { CustomerSnapshot, ProductRate, SupplierSnapshot } from "../../src/modules/invoices/invoice.types";
import { PuppeteerPdfRenderer } from "../../src/modules/pdf/pdf-renderer.service";
import { renderDocumentHtml, type DocumentView } from "../../src/modules/pdf/templates/document.template";
import { resolveDesign, TEMPLATE_KEYS } from "../../src/modules/pdf/templates/template-design";
import { makePng } from "../../tests/helpers/png";

const outDir = resolve(process.argv[2] ?? "../samples/invoice-template");

// ---- synthetic artwork ----
const dataUri = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;
const logo = makePng(240, 96, (x, y) => {
  // Two overlapping rounded blocks as an abstract mark, transparent elsewhere.
  const inA = Math.hypot(Math.max(Math.abs(x - 60) - 26, 0), Math.max(Math.abs(y - 48) - 26, 0)) < 14;
  const inB = Math.hypot(Math.max(Math.abs(x - 100) - 18, 0), Math.max(Math.abs(y - 58) - 18, 0)) < 12;
  if (inB) return [14, 116, 144, 255];
  if (inA) return [67, 56, 202, 255];
  return [0, 0, 0, 0];
});
const stamp = makePng(200, 200, (x, y) => {
  const r = Math.hypot(x - 100, y - 100);
  const ring = (r > 88 && r < 96) || (r > 62 && r < 66);
  const star = r < 22 && Math.abs(((Math.atan2(y - 100, x - 100) * 5) / Math.PI) % 2) < 1 + (22 - r) / 22;
  const dots = r > 70 && r < 84 && Math.round((Math.atan2(y - 100, x - 100) * 24) / Math.PI) % 2 === 0 && Math.abs(r - 77) < 3;
  return ring || star || dots ? [30, 64, 175, 215] : [0, 0, 0, 0];
});
const signature = makePng(300, 100, (x, y) => {
  const cy = 55 + 22 * Math.sin(x / 17) * Math.exp(-x / 260) + 8 * Math.sin(x / 5.3);
  const loop = Math.abs(Math.hypot(x - 70, y - 45) - 18) < 1.6 && x < 85;
  return Math.abs(y - cy) < 1.8 || loop ? [17, 24, 39, 255] : [0, 0, 0, 0];
});

/** Completes a synthetic 14-character GSTIN body with its mod-36 check digit. */
function gstin(body14: string): string {
  const cs = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = cs.indexOf(body14[i]!) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return body14 + cs[(36 - (sum % 36)) % 36];
}

// ---- synthetic company and customers ----
const supplier: SupplierSnapshot = {
  legalName: "Northwind Cloud Services Private Limited",
  tradeName: "Northwind Cloud",
  gstin: gstin("33AABCN1234F1Z"),
  stateCode: "33",
  addressLine1: "Plot 14, 3rd Floor, Ascent Tech Park, Rajiv Gandhi Salai",
  addressLine2: "Thoraipakkam",
  city: "Chennai",
  state: "Tamil Nadu",
  postalCode: "600097",
  country: "India",
  email: "billing@northwind.example",
  phone: "+91 44 4000 1234",
  website: "www.northwind.example",
  msmeNumber: "UDYAM-TN-02-0012345",
  bank: {
    accountName: "Northwind Cloud Services Pvt Ltd",
    accountNumber: "50200012345678",
    ifsc: "HDFC0001234",
    bankName: "HDFC Bank",
    branch: "Thoraipakkam, Chennai",
  },
  invoiceNotes: "Thank you for your business.\nPlease quote the invoice number with your payment. Payments by NEFT/RTGS/UPI to the account below.",
  paymentTerms: "Net 15",
  paymentDueDays: 15,
  signatoryName: "Priya Raman",
};

const addr = (line1: string, line2: string | null, city: string, state: string, stateCode: string, postalCode: string) => ({
  addressLine1: line1,
  addressLine2: line2,
  city,
  state,
  stateCode,
  postalCode,
  country: "India",
});

const products = new Map<string, ProductRate>([
  ["SAAS", { code: "SAAS", hsnSac: "998314", gstRateBp: 1800, isActive: true }],
  ["LAPTOP", { code: "LAPTOP", hsnSac: "847130", gstRateBp: 1800, isActive: true }],
  ["TRAINING", { code: "TRAINING", hsnSac: "999293", gstRateBp: 1800, isActive: true }],
]);

function view(number: string, customer: CustomerSnapshot, items: CalculationItem[], opts: { paid?: boolean } = {}): DocumentView {
  const c = calculateInvoice({
    supplierStateCode: supplier.stateCode,
    customer: { gstin: customer.gstin, billingAddress: customer.billingAddress },
    items,
    products,
  });
  return {
    title: "Tax Invoice",
    number,
    date: "2026-12-01",
    dueDate: "2026-12-16",
    supplier,
    customer,
    branding: { displayName: "Northwind Cloud", supportEmail: "support@northwind.example" },
    placeOfSupply: c.placeOfSupply,
    supplyType: c.supplyType,
    lines: c.lines,
    totals: { taxable: c.taxableValue, cgst: c.cgstAmount, sgst: c.sgstAmount, igst: c.igstAmount, total: c.totalAmount },
    balanceDue: opts.paid ? 0n : c.totalAmount,
    ...(opts.paid && {
      payment: { status: "PAID", method: "UPI", transactionReference: "UPI-334455667788", orderReference: "ORD-10042", paidAt: "2026-12-01T10:30:00+05:30" },
    }),
    images: { logo: dataUri(logo), stamp: dataUri(stamp), signature: dataUri(signature) },
  };
}

const intraCustomer: CustomerSnapshot = {
  externalCustomerId: "cust_tn_001",
  name: "Kaveri Textiles LLP",
  email: "accounts@kaveri.example",
  phone: "+91 422 400 5566",
  gstin: gstin("33AAKFK5678L1Z"),
  billingAddress: addr("22 Avinashi Road", "Peelamedu", "Coimbatore", "Tamil Nadu", "33", "641004"),
  shippingAddress: addr("Unit 4, SIDCO Industrial Estate", "Kurichi", "Coimbatore", "Tamil Nadu", "33", "641021"),
};

const interCustomer: CustomerSnapshot = {
  externalCustomerId: "cust_ka_002",
  name: "Brightpath Learning Pvt Ltd",
  email: "finance@brightpath.example",
  phone: null,
  gstin: gstin("29AAGCB4321K1Z"),
  billingAddress: addr("No. 7, 2nd Cross, Indiranagar 1st Stage", null, "Bengaluru", "Karnataka", "29", "560038"),
};

const longCustomer: CustomerSnapshot = {
  externalCustomerId: "cust_mh_003",
  name: "Sahyadri Agro Processing and Cold Chain Logistics Cooperative Society Limited",
  email: "procurement@sahyadri.example",
  phone: "+91 20 2600 7788",
  gstin: gstin("27AAAAS9876C1Z"),
  billingAddress: addr(
    "Survey No. 112/3B, Gat No. 45, Near Old Railway Crossing, Opposite Krishi Utpanna Bazar Samiti Godown",
    "Hadapsar Industrial Estate Extension, Phase II, Building C, Wing 2, Fourth Floor",
    "Pune",
    "Maharashtra",
    "27",
    "411013",
  ),
  shippingAddress: addr(
    "Cold Storage Complex 3, MIDC Plot A-77/1, Ranjangaon Industrial Area, Taluka Shirur",
    "Attention: Stores In-charge, Gate No. 4 (receiving hours 9:00 to 17:00, Monday to Saturday)",
    "Ranjangaon",
    "Maharashtra",
    "27",
    "412220",
  ),
};

const samples: Array<[string, DocumentView]> = [
  [
    "a-intra-state",
    view("NWC/2627/00042", intraCustomer, [
      {
        product_code: "SAAS",
        name: "Northwind ERP, Business plan",
        description: "Annual subscription, up to 25 users",
        quantity: "1",
        unit: "subscription",
        unit_price: "12000.00",
        billing_frequency: "annually",
        service_period: { start: "2026-12-01", end: "2027-11-30" },
      },
      {
        product_code: "SAAS",
        name: "Additional user seats",
        quantity: "5",
        unit: "seats",
        unit_price: "2000.00",
        billing_frequency: "monthly",
        service_period: { start: "2026-12-01", end: "2026-12-31" },
      },
      {
        product_code: "TRAINING",
        name: "Onboarding workshop",
        description: "Remote, half day",
        quantity: "2.5",
        unit: "hours",
        unit_price: "1800.00",
        billing_frequency: "one_time",
      },
    ]),
  ],
  [
    "b-inter-state",
    view(
      "NWC/2627/00043",
      interCustomer,
      [
        {
          product_code: "LAPTOP",
          name: "Laptop, 14-inch, 16 GB RAM, 512 GB SSD",
          description: "With 3-year on-site warranty",
          quantity: "2",
          unit: "pcs",
          unit_price: "50000.00",
        },
        {
          product_code: "SAAS",
          name: "Northwind LMS, Pro plan",
          quantity: "1",
          unit: "subscription",
          unit_price: "12000.00",
          billing_frequency: "annually",
          service_period: { start: "2026-12-01", end: "2027-11-30" },
        },
      ],
      { paid: true },
    ),
  ],
  [
    "c-mixed-multipage",
    view(
      "NWC/2627/00044",
      longCustomer,
      Array.from({ length: 26 }, (_, i): CalculationItem => {
        const kind = i % 4;
        if (kind === 0)
          return {
            product_code: "SAAS",
            name: `Cold-chain monitoring platform, site ${i + 1}`,
            description: `Real-time temperature and humidity telemetry for chamber ${i + 1}, including alerting by SMS and email, monthly compliance reports, data retention for 24 months and API access for the warehouse management system. Covers up to 40 sensors per chamber.`,
            quantity: "1",
            unit: "subscription",
            unit_price: "4999.00",
            billing_frequency: "monthly",
            service_period: { start: "2026-12-01", end: "2026-12-31" },
          };
        if (kind === 1)
          return {
            product_code: "SAAS",
            name: "Operator seats",
            quantity: String(3 + i),
            unit: "seats",
            unit_price: "349.50",
            billing_frequency: "quarterly",
            service_period: { start: "2026-12-01", end: "2027-02-28" },
          };
        if (kind === 2)
          return {
            product_code: "LAPTOP",
            name: "Rugged handheld scanner",
            description: "IP65, with charging cradle",
            quantity: "2",
            unit: "pcs",
            unit_price: "18750.00",
            discount: "500.00",
          };
        return {
          product_code: "TRAINING",
          name: "Field training visit",
          description: "Includes travel within 50 km of the site",
          quantity: "1.75",
          unit: "days",
          unit_price: "6400.00",
          billing_frequency: "one_time",
        };
      }),
    ),
  ],
];

async function main() {
  mkdirSync(outDir, { recursive: true });
  const renderer = new PuppeteerPdfRenderer(60_000);
  try {
    // Every template x every scenario, through the production renderer.
    for (const key of TEMPLATE_KEYS) {
      for (const [name, base] of samples) {
        const v = { ...base, design: resolveDesign(key) };
        const html = renderDocumentHtml(v);
        writeFileSync(resolve(outDir, `${key}-${name}.html`), html);
        const pdf = await renderer.render(html);
        writeFileSync(resolve(outDir, `${key}-${name}.pdf`), pdf);
        console.log(`${key}-${name}.pdf  ${pdf.length} bytes`);
      }
    }
  } finally {
    await renderer.close();
  }
  console.log(`written to ${outDir}`);
}

void main();
