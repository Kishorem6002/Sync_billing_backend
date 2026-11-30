import { formatInr, formatQuantity } from "../../../shared/utils/money";
import type { CustomerSnapshot, PaymentSnapshot, SupplierSnapshot } from "../../invoices/invoice.types";

/**
 * Invoice / credit note HTML, rendered only from immutable snapshots stored at issue.
 * Every interpolated value is escaped. No external resources: the renderer blocks the network.
 *
 * DECISION B-09: the final legal layout (reverse-charge declaration, signature block,
 * amount in words, logo) must be confirmed by EFIQ finance / CA before go-live.
 */

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const pct = (bp: number) => `${(bp / 100).toFixed(bp % 100 === 0 ? 0 : 2)}%`;

export interface TemplateLine {
  lineNo: number;
  name: string;
  description: string | null;
  hsnSac: string;
  quantityMilli: bigint | null;
  unitPrice: bigint | null;
  discount: bigint | null;
  taxableValue: bigint;
  gstRateBp: number;
  cgstAmount: bigint;
  sgstAmount: bigint;
  igstAmount: bigint;
  totalAmount: bigint;
}

export interface DocumentView {
  title: "Tax Invoice" | "Credit Note";
  number: string;
  date: string;
  reference?: { label: string; value: string };
  supplier: SupplierSnapshot;
  customer: CustomerSnapshot;
  branding: { integrationName?: string; displayName?: string; accentColor?: string; supportEmail?: string; supportPhone?: string };
  placeOfSupply: string;
  supplyType: "INTRA_STATE" | "INTER_STATE";
  lines: TemplateLine[];
  totals: { taxable: bigint; cgst: bigint; sgst: bigint; igst: bigint; total: bigint };
  payment?: PaymentSnapshot | null;
  note?: string;
}

export function renderDocumentHtml(v: DocumentView): string {
  const intra = v.supplyType === "INTRA_STATE";
  const accent = /^#[0-9a-fA-F]{6}$/.test(v.branding.accentColor ?? "") ? v.branding.accentColor! : "#1f2937";
  const brand = v.branding.displayName ?? v.branding.integrationName ?? v.supplier.tradeName ?? v.supplier.legalName;
  const addr = (a: { addressLine1: string; addressLine2: string | null; city: string; state: string; postalCode: string }) =>
    [a.addressLine1, a.addressLine2, `${a.city}, ${a.state} ${a.postalCode}`].filter(Boolean).map(esc).join("<br>");

  const taxHeads = intra ? "<th>CGST</th><th>SGST</th>" : "<th>IGST</th>";
  const rows = v.lines
    .map((l) => {
      const half = pct(l.gstRateBp / 2);
      const taxCells = intra
        ? `<td>${half}<br>${formatInr(l.cgstAmount)}</td><td>${half}<br>${formatInr(l.sgstAmount)}</td>`
        : `<td>${pct(l.gstRateBp)}<br>${formatInr(l.igstAmount)}</td>`;
      return `<tr>
        <td>${l.lineNo}</td>
        <td><strong>${esc(l.name)}</strong>${l.description ? `<br><span class="muted">${esc(l.description)}</span>` : ""}</td>
        <td>${esc(l.hsnSac)}</td>
        <td class="num">${l.quantityMilli !== null ? formatQuantity(l.quantityMilli) : ""}</td>
        <td class="num">${l.unitPrice !== null ? formatInr(l.unitPrice) : ""}</td>
        <td class="num">${l.discount ? formatInr(l.discount) : ""}</td>
        <td class="num">${formatInr(l.taxableValue)}</td>
        ${taxCells}
        <td class="num">${formatInr(l.totalAmount)}</td>
      </tr>`;
    })
    .join("");

  const c = v.customer;
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${esc(v.number)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 10.5px; color: #111827; margin: 0; }
  .bar { height: 6px; background: ${accent}; }
  header { display: flex; justify-content: space-between; padding: 18px 0 10px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  .brand { font-size: 14px; font-weight: bold; color: ${accent}; }
  .muted { color: #6b7280; }
  .grid { display: flex; gap: 24px; margin: 10px 0 14px; }
  .grid > div { flex: 1; }
  .label { font-size: 9px; text-transform: uppercase; color: #6b7280; letter-spacing: .04em; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border-bottom: 1px solid #e5e7eb; padding: 5px 4px; text-align: left; vertical-align: top; }
  th { background: #f9fafb; font-size: 9px; text-transform: uppercase; }
  .num { text-align: right; white-space: nowrap; }
  .totals { margin-left: auto; width: 45%; margin-top: 10px; }
  .totals td { border: none; padding: 3px 4px; }
  .grand td { font-weight: bold; font-size: 12px; border-top: 2px solid #111827; }
  footer { margin-top: 18px; font-size: 9px; color: #6b7280; }
</style></head>
<body>
<div class="bar"></div>
<header>
  <div>
    <div class="brand">${esc(brand)}</div>
    <div><strong>${esc(v.supplier.legalName)}</strong></div>
    <div>${addr(v.supplier)}</div>
    <div>GSTIN: <strong>${esc(v.supplier.gstin)}</strong></div>
  </div>
  <div style="text-align:right">
    <h1>${esc(v.title)}</h1>
    <div>No. <strong>${esc(v.number)}</strong></div>
    <div>Date: ${esc(v.date)}</div>
    ${v.reference ? `<div>${esc(v.reference.label)}: ${esc(v.reference.value)}</div>` : ""}
  </div>
</header>
<div class="grid">
  <div>
    <div class="label">Billed to</div>
    <div><strong>${esc(c.name)}</strong></div>
    <div>${addr(c.billingAddress)}</div>
    ${c.gstin ? `<div>GSTIN: ${esc(c.gstin)}</div>` : ""}
  </div>
  <div>
    <div class="label">Place of supply</div>
    <div>${esc(c.billingAddress.state)} (${esc(v.placeOfSupply)})</div>
    ${
      v.payment
        ? `<div class="label" style="margin-top:8px">Payment</div>
    <div>${esc(v.payment.method)} · ${esc(v.payment.transactionReference)}${v.payment.orderReference ? ` · Order ${esc(v.payment.orderReference)}` : ""}</div>`
        : ""
    }
  </div>
</div>
<table>
  <thead><tr><th>#</th><th>Description</th><th>HSN/SAC</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Discount</th><th class="num">Taxable</th>${taxHeads}<th class="num">Amount</th></tr></thead>
  <tbody>${rows}</tbody>
</table>
<table class="totals">
  <tr><td>Taxable value</td><td class="num">₹ ${formatInr(v.totals.taxable)}</td></tr>
  ${intra ? `<tr><td>CGST</td><td class="num">₹ ${formatInr(v.totals.cgst)}</td></tr><tr><td>SGST</td><td class="num">₹ ${formatInr(v.totals.sgst)}</td></tr>` : `<tr><td>IGST</td><td class="num">₹ ${formatInr(v.totals.igst)}</td></tr>`}
  <tr class="grand"><td>Total (INR)</td><td class="num">₹ ${formatInr(v.totals.total)}</td></tr>
</table>
${v.note ? `<p><strong>Reason:</strong> ${esc(v.note)}</p>` : ""}
<footer>
  ${v.branding.supportEmail || v.branding.supportPhone ? `Support: ${esc([v.branding.supportEmail, v.branding.supportPhone].filter(Boolean).join(" · "))}<br>` : ""}
  This is a computer-generated document.
</footer>
</body></html>`;
}
