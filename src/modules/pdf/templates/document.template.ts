import { formatInr, formatQuantity } from "../../../shared/utils/money";
import type { CustomerAddress, CustomerSnapshot, PaymentSnapshot, SupplierSnapshot } from "../../invoices/invoice.types";
import { DEFAULT_SECTION_ORDER, designFromSnapshot, FONT_STACKS, type ResolvedDesign, type SectionOrderKey } from "./template-design";

/**
 * Invoice / credit note HTML (fixed A4 template), rendered only from immutable snapshots stored
 * at issue. Every interpolated value is escaped. No external resources: the renderer blocks the
 * network, so images arrive as data: URLs read from the snapshot's verified assets.
 *
 * Nothing is calculated here except presentation: line, tax and invoice amounts are the stored
 * values. The per-rate tax summary only groups stored line amounts by their stored rate.
 *
 * DECISION B-09: the final legal layout (reverse-charge declaration etc.) must be confirmed by
 * EFIQ finance / CA before go-live.
 */

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const pct = (bp: number) => `${(bp / 100).toFixed(bp % 100 === 0 ? 0 : 2)}%`;
const rupees = (paise: bigint) => `₹${formatInr(paise)}`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-01" or a Date (calendar date, UTC) -> "01 Dec 2026". */
export function displayDate(d: string | Date | null | undefined): string {
  if (!d) return "";
  const iso = typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${m[3]} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : esc(iso);
}

const FREQUENCY_LABEL: Record<string, string> = {
  MONTHLY: "Billed monthly",
  QUARTERLY: "Billed quarterly",
  ANNUALLY: "Billed annually",
  ONE_TIME: "One-time charge",
};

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
  /** Absent or null on lines issued before these existed; rendered as nothing. */
  unit?: string | null;
  billingFrequency?: string | null;
  servicePeriodStart?: Date | null;
  servicePeriodEnd?: Date | null;
}

export interface DocumentView {
  title: "Tax Invoice" | "Credit Note";
  number: string;
  date: string;
  dueDate?: string | null;
  reference?: { label: string; value: string };
  supplier: SupplierSnapshot;
  customer: CustomerSnapshot;
  branding: { integrationName?: string; displayName?: string; accentColor?: string; supportEmail?: string; supportPhone?: string };
  placeOfSupply: string;
  supplyType: "INTRA_STATE" | "INTER_STATE";
  lines: TemplateLine[];
  totals: { taxable: bigint; cgst: bigint; sgst: bigint; igst: bigint; total: bigint };
  payment?: PaymentSnapshot | null;
  /** Invoices only: amount still payable at issue (0 when paid). Credit notes omit it. */
  balanceDue?: bigint | null;
  note?: string;
  /** Template and options. Absent on documents issued before designs existed: Classic. */
  design?: ResolvedDesign;
  /** data: URLs of the snapshotted, hash-verified branding images. */
  images?: { logo?: string; stamp?: string; signature?: string };
}

// ---------------------------------------------------------------------------
// Amount in words (Indian numbering: thousand, lakh, crore)
// ---------------------------------------------------------------------------

const ONES = [
  "",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
  "Eleven",
  "Twelve",
  "Thirteen",
  "Fourteen",
  "Fifteen",
  "Sixteen",
  "Seventeen",
  "Eighteen",
  "Nineteen",
];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function below1000(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const rest = r < 20 ? ONES[r]! : `${TENS[Math.floor(r / 10)]}${r % 10 ? ` ${ONES[r % 10]}` : ""}`;
  return [h ? `${ONES[h]} Hundred` : "", rest].filter(Boolean).join(" ");
}

function integerWords(n: bigint): string {
  if (n === 0n) return "Zero";
  const parts: string[] = [];
  const crore = n / 10_000_000n;
  let rest = n % 10_000_000n;
  if (crore > 0n) parts.push(`${integerWords(crore)} Crore`);
  const lakh = Number(rest / 100_000n);
  rest %= 100_000n;
  const thousand = Number(rest / 1000n);
  const units = Number(rest % 1000n);
  if (lakh) parts.push(`${below1000(lakh)} Lakh`);
  if (thousand) parts.push(`${below1000(thousand)} Thousand`);
  if (units) parts.push(below1000(units));
  return parts.join(" ");
}

/** 1180050n (paise) -> "Indian Rupee Eleven Thousand Eight Hundred and Fifty Paise Only". */
export function amountInWords(paise: bigint): string {
  const abs = paise < 0n ? -paise : paise;
  const r = abs / 100n;
  const p = Number(abs % 100n);
  return `Indian Rupee ${integerWords(r)}${p ? ` and ${below1000(p)} Paise` : ""} Only`;
}

// ---------------------------------------------------------------------------

function addressBlock(a: CustomerAddress | null | undefined): string {
  if (!a) return "";
  const cityLine = [a.city, a.state].filter(Boolean).join(", ") + (a.postalCode ? ` ${a.postalCode}` : "");
  return [a.addressLine1, a.addressLine2, cityLine, a.country]
    .filter(Boolean)
    .map((l) => `<div>${esc(l)}</div>`)
    .join("");
}

function itemCell(l: TemplateLine, showHsn = true): string {
  const meta: string[] = showHsn ? [`HSN/SAC ${esc(l.hsnSac)}`] : [];
  const freq = l.billingFrequency ? FREQUENCY_LABEL[l.billingFrequency] : undefined;
  if (freq) meta.push(esc(freq));
  if (l.servicePeriodStart && l.servicePeriodEnd) meta.push(`Service period ${displayDate(l.servicePeriodStart)} to ${displayDate(l.servicePeriodEnd)}`);
  if (l.discount) meta.push(`Discount ${rupees(l.discount)}`);
  return `<div class="item-name">${esc(l.name)}</div>${l.description ? `<div class="item-desc">${esc(l.description)}</div>` : ""}${meta.length ? `<div class="item-meta">${meta.join(" · ")}</div>` : ""}`;
}

/** Stored tax amounts grouped by stored rate, for the summary (no tax is recomputed). */
function taxSummary(lines: TemplateLine[], intra: boolean): Array<{ label: string; amount: bigint }> {
  const byRate = new Map<number, { cgst: bigint; sgst: bigint; igst: bigint }>();
  for (const l of lines) {
    const t = byRate.get(l.gstRateBp) ?? { cgst: 0n, sgst: 0n, igst: 0n };
    t.cgst += l.cgstAmount;
    t.sgst += l.sgstAmount;
    t.igst += l.igstAmount;
    byRate.set(l.gstRateBp, t);
  }
  const rows: Array<{ label: string; amount: bigint }> = [];
  for (const [bp, t] of [...byRate.entries()].sort(([a], [b]) => a - b)) {
    if (intra) {
      rows.push({ label: `CGST (${pct(bp / 2)})`, amount: t.cgst }, { label: `SGST (${pct(bp / 2)})`, amount: t.sgst });
    } else {
      rows.push({ label: `IGST (${pct(bp)})`, amount: t.igst });
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Design -> CSS. Every value below comes from a closed option set or a validated #RRGGBB colour.
// ---------------------------------------------------------------------------

const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
/** Mix a colour with white: amount 0 = white, 1 = the colour. */
const tint = (h: string, amount: number) => {
  const [r, g, b] = rgb(h).map((c) => Math.round(255 - (255 - c) * amount));
  return `rgb(${r}, ${g}, ${b})`;
};
/** Readable text on a solid colour (WCAG relative luminance). */
const onColor = (h: string) => {
  const [r, g, b] = rgb(h).map((c) => {
    const x = c / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.45 ? "#111827" : "#ffffff";
};

const SIZES = {
  font: { small: 9, medium: 9.5, large: 10.5 },
  title: { medium: 18, large: 22, xlarge: 30 },
  logo: { small: [80, 40], medium: [120, 64], large: [170, 90] },
  stamp: { small: 62, medium: 84, large: 108 },
  signature: { small: [120, 38], medium: [160, 50], large: [200, 64] },
} as const;

const PAGE_BACKGROUNDS = {
  white: "#ffffff",
  warm: "#fffcf5",
  cool: "#f8fafc",
} as const;

function designCss(d: ResolvedDesign, intra: boolean): string {
  const o = d.options;
  const P = o.primaryColor;
  const S = o.secondaryColor;
  const onP = onColor(P);
  const fs = SIZES.font[o.fontSize];
  const pad = o.density === "compact" ? "5px 6px" : "8px 7px";
  const gap = o.density === "compact" ? 12 : 18;
  const line = o.borderStyle === "none" ? "0" : `1px ${o.borderStyle} #d1d5db`;
  const radius = o.corners === "rounded" ? "6px" : "0";
  const [logoW, logoH] = SIZES.logo[o.logoSize];
  const stampPx = SIZES.stamp[o.stampSize ?? "medium"];
  const [sigW, sigH] = SIZES.signature[o.signatureSize ?? "medium"];
  const pageBg = PAGE_BACKGROUNDS[o.pageBackground ?? "white"];
  const divider = { thin: `1px solid ${P}`, thick: `3px solid ${P}`, double: `4px double ${P}`, none: "0" }[o.divider];
  const titleColor = o.titleColor === "primary" ? P : "#111827";
  const serif = o.fontFamily === "georgia" || o.fontFamily === "palatino" || o.fontFamily === "times";
  const caps = serif ? "font-variant: small-caps; text-transform: lowercase; letter-spacing: .1em;" : "text-transform: uppercase; letter-spacing: .06em;";

  const th = {
    filled: `background: ${P}; color: ${onP}; border: 0;`,
    tinted: `background: ${tint(P, 0.07)}; color: #374151; border-top: 1px solid #d1d5db; border-bottom: 1px solid #d1d5db;`,
    underline: `background: transparent; color: ${P}; border-bottom: 2px solid ${P};`,
    outline: `background: transparent; color: ${P}; border-top: 1px solid ${P}; border-bottom: 1px solid ${P};`,
  }[o.tableHeader];
  const rows = {
    lines: `table.items td { border-bottom: 1px solid #e5e7eb; }`,
    striped: `table.items tbody tr:nth-child(even) td { background: ${tint(S, 0.1)}; } table.items td { border-bottom: 1px solid ${tint(S, 0.18)}; }`,
    plain: `table.items td { border-bottom: 0; }`,
  }[o.tableRows];

  const details = {
    boxes: `.details { display: table; width: 100%; table-layout: fixed; border-collapse: collapse; } .details .cell { display: table-cell; border: ${line === "0" ? `1px solid ${tint(P, 0.15)}` : line}; padding: 5px 7px; vertical-align: top; }`,
    list: `.details { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px 18px; padding: 4px 0; } .details .cell { border-bottom: 1px solid ${tint(S, 0.35)}; padding: 3px 0; }`,
    bar: `.details { display: flex; background: ${tint(P, 0.08)}; border-top: 3px solid ${P}; border-radius: 0 0 ${radius} ${radius}; } .details .cell { flex: 1; padding: 7px 9px; min-width: 0; }`,
  }[o.detailsStyle];

  const parties = {
    boxed: `.parties { border: ${line === "0" ? `1px solid ${tint(P, 0.15)}` : line}; border-radius: ${radius}; } .party + .party { border-left: ${line === "0" ? `1px solid ${tint(P, 0.15)}` : line}; }`,
    open: `.parties { gap: 24px; } .party { padding: 0; } .party h3 { color: ${P}; border-bottom: 1px solid ${tint(P, 0.3)}; padding-bottom: 3px; margin-bottom: 5px; }`,
    cards: `.parties { gap: 12px; } .party { background: ${tint(P, 0.06)}; border-radius: ${radius === "0" ? "3px" : "8px"}; border-left: 4px solid ${S}; }`,
  }[o.partiesStyle];

  const totals = {
    plain: `table.totals tr.grand td { border-top: 1px solid #9ca3af; }`,
    boxed: `table.totals { border: 1px solid ${tint(P, 0.3)}; border-radius: ${radius}; border-collapse: separate; border-spacing: 0; } table.totals tr.grand td { background: ${tint(P, 0.08)}; border-top: 1px solid ${tint(P, 0.3)}; }`,
    filled: `table.totals tr.grand td { background: ${P}; color: ${onP}; }`,
  }[o.totalsStyle];

  const footer = {
    line: `footer { border-top: 1px solid #e5e7eb; padding-top: 6px; }`,
    band: `footer { background: ${tint(P, 0.08)}; border-radius: ${radius}; padding: 7px 10px; color: #4b5563; }`,
    plain: `footer { padding-top: 4px; }`,
  }[o.footerStyle];

  const header = {
    "logo-left": `.top { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; } .co { display: flex; gap: 12px; } .doc-title { text-align: right; }`,
    "logo-right": `.top { display: flex; flex-direction: row-reverse; justify-content: space-between; align-items: flex-start; gap: 16px; } .co { display: flex; flex-direction: row-reverse; gap: 12px; text-align: right; } .doc-title { text-align: left; }`,
    centered: `.top { display: block; text-align: center; } .co { display: block; } .co .logo { display: block; margin: 0 auto 6px; } .doc-title { margin-top: 10px; }`,
    banner: `.top { display: block; } .banner { display: flex; justify-content: space-between; align-items: center; gap: 16px; background: ${P}; color: ${onP}; padding: 12px 14px; border-radius: ${radius}; } .banner .co-name, .banner .doc-title h1, .banner .doc-title .no { color: ${onP}; } .banner .logo-wrap { background: #fff; border-radius: 4px; padding: 4px; display: inline-flex; } .co-lines { margin-top: 7px; display: flex; flex-wrap: wrap; gap: 2px 14px; } .doc-title { text-align: right; }`,
  }[o.headerLayout];

  const signature = d.key === "bold" ? `.doc-title h1 { border-left: 6px solid ${S}; padding-left: 10px; display: inline-block; }` : "";
  const accentStrip = d.key === "modern" ? `.top { border-top: 4px solid ${P}; padding-top: 10px; }` : "";

  const signAlignCss = {
    right: `.sign { justify-content: flex-end; } .sign .block-sig { text-align: right; } .sign .signature { margin-left: auto; }`,
    split: `.sign { justify-content: space-between; } .sign .block-sig { text-align: right; margin-left: auto; } .sign .signature { margin-left: auto; }`,
    left: `.sign { justify-content: flex-start; flex-direction: row-reverse; } .sign .block-sig { text-align: left; } .sign .signature { margin-right: auto; }`,
  }[o.signPlacement ?? "right"];
  const coAlignCss = o.companyAlign ? `.co-text { text-align: ${o.companyAlign}; }` : "";
  const combinedTax = o.gstDisplay === "combined";

  return `
  @page { size: A4; }
  * { box-sizing: border-box; }
  html, body { margin: 0; }
  @media screen { html { background: ${pageBg}; } body { width: 210mm; min-height: 297mm; padding: 14mm 12mm; margin: 0 auto; background: ${pageBg}; } }
  body { font-family: ${FONT_STACKS[o.fontFamily]}; font-size: ${fs}px; line-height: 1.42; color: #1f2937; background: ${pageBg}; }
  .wrap { overflow-wrap: anywhere; word-break: break-word; }
  .nw { white-space: nowrap; }
  .sub { color: #6b7280; font-size: ${fs - 1}px; }
  .lbl, .party h3, .block h4 { ${caps} }

  .top { padding-bottom: ${o.density === "compact" ? 10 : 14}px; border-bottom: ${divider}; }
  .co { align-items: flex-start; min-width: 0; flex: 1; }
  .logo { max-width: ${logoW}px; max-height: ${logoH}px; object-fit: contain; flex-shrink: 0; }
  .co-text { min-width: 0; }
  ${coAlignCss}
  .co-name { font-size: ${fs + 6}px; font-weight: bold; color: #111827; margin-bottom: 2px; }
  .co-legal { font-weight: bold; }
  .doc-title { flex-shrink: 0; }
  .doc-title h1 { margin: 0; font-size: ${SIZES.title[o.titleSize]}px; letter-spacing: ${o.titleCase === "upper" ? ".06em" : "0"}; color: ${titleColor}; font-weight: bold; line-height: 1.15; }
  .doc-title .no { margin-top: 3px; font-size: ${fs + 0.5}px; color: #4b5563; }
  ${header}
  ${accentStrip}
  ${signature}

  .details { margin-top: ${gap}px; }
  .details .lbl { display: block; color: #6b7280; font-size: ${fs - 1.5}px; }
  .details .val { font-weight: bold; color: #111827; }
  ${details}

  .parties { display: flex; margin-top: ${gap - 2}px; break-inside: avoid; }
  .party { flex: 1; padding: 7px 9px; min-width: 0; }
  .party h3 { margin: 0 0 3px; font-size: ${fs - 1.5}px; color: #6b7280; }
  .party .name { font-weight: bold; color: #111827; font-size: ${fs + 1}px; }
  ${parties}

  table.items { width: 100%; border-collapse: collapse; margin-top: ${gap}px; table-layout: fixed; }
  table.items thead { display: table-header-group; }
  table.items th { font-size: ${fs - 1.5}px; text-transform: uppercase; letter-spacing: .05em; text-align: left; padding: ${pad}; ${th} }
  table.items td { padding: ${pad}; vertical-align: top; }
  table.items tr { break-inside: avoid; page-break-inside: avoid; }
  ${rows}
  .num, table.items th.num { text-align: right; white-space: nowrap; }
  th.sno, td.sno { width: 6%; }
  th.qty { width: 9%; }
  th.rate { width: 14%; }
  th.tax { width: ${intra && !combinedTax ? "12%" : "14%"}; }
  th.amt { width: 14%; }
  .item-name { font-weight: bold; color: #111827; }
  .item-desc { color: #374151; white-space: pre-line; margin-top: 1px; }
  .item-meta { color: #6b7280; font-size: ${fs - 1}px; margin-top: 2px; }

  .summary { display: flex; gap: 18px; margin-top: ${gap}px; break-inside: avoid; page-break-inside: avoid; }
  .summary .left { flex: 1.15; min-width: 0; }
  .summary .right { flex: 1; min-width: 0; }
  .summary.solo .right { margin-left: auto; max-width: 50%; }
  .block { margin-bottom: 9px; }
  .block h4 { margin: 0 0 2px; font-size: ${fs - 1.5}px; color: ${o.titleColor === "primary" ? P : "#6b7280"}; }
  .words { font-weight: bold; font-style: italic; color: #111827; }
  .notes { white-space: pre-line; }
  table.bank { border-collapse: collapse; }
  table.bank td { padding: 1px 0; vertical-align: top; }
  table.bank td.k { color: #6b7280; padding-right: 10px; white-space: nowrap; }

  table.totals { width: 100%; border-collapse: collapse; }
  table.totals td { padding: 4px 7px; }
  table.totals tr.grand td { font-weight: bold; font-size: ${fs + 1.5}px; color: #111827; }
  ${totals}
  table.totals tr.due td { font-weight: bold; font-size: ${fs + 1.5}px; color: #b91c1c; background: #fdecea; border-top: 1px solid #f5c2c0; border-bottom: 1px solid #f5c2c0; }

  .sign { margin-top: 14px; display: flex; align-items: flex-end; gap: 14px; }
  .sign .stamp { width: ${stampPx}px; height: ${stampPx}px; object-fit: contain; flex-shrink: 0; }
  .sign .block-sig { min-width: 170px; }
  .sign .signature { display: block; max-width: ${sigW}px; max-height: ${sigH}px; object-fit: contain; }
  .sign .spacer { height: ${sigH}px; }
  .sign .line { border-top: 1px solid #6b7280; padding-top: 3px; margin-top: 4px; }
  .sign .who { font-weight: bold; color: #111827; }
  ${signAlignCss}

  footer { margin-top: 18px; color: #9ca3af; font-size: ${fs - 1.5}px; display: flex; justify-content: space-between; gap: 12px; }
  footer.center { flex-direction: column; align-items: center; text-align: center; gap: 2px; }
  ${footer}`;
}

export function renderDocumentHtml(v: DocumentView): string {
  const d = v.design ?? designFromSnapshot(null, v.branding.accentColor);
  const o = d.options;
  const show = o.sections;
  const intra = v.supplyType === "INTRA_STATE";
  const s = v.supplier;
  const c = v.customer;
  const isInvoice = v.title === "Tax Invoice";
  const companyName = s.tradeName || s.legalName;
  const rawTitle = isInvoice && o.titleText?.trim() ? o.titleText.trim() : v.title;
  const title = o.titleCase === "upper" ? rawTitle.toUpperCase() : rawTitle;

  const contact = [s.phone && `Phone: ${esc(s.phone)}`, s.email && `Email: ${esc(s.email)}`, s.website && `Web: ${esc(s.website)}`]
    .filter(Boolean)
    .map((x) => `<span class="nw">${x}</span>`)
    .join(" &nbsp;|&nbsp; ");
  const pos = `${esc(c.billingAddress.state)} (${esc(v.placeOfSupply)})`;

  const combinedTax = o.gstDisplay === "combined";
  const taxHeads = combinedTax
    ? `<th class="num tax">GST</th>`
    : intra
      ? `<th class="num tax">CGST</th><th class="num tax">SGST</th>`
      : `<th class="num tax">IGST</th>`;
  const taxCell = (rateBp: number, amount: bigint) => `<td class="num tax"><div>${rupees(amount)}</div><div class="sub">${pct(rateBp)}</div></td>`;

  const rows = v.lines
    .map((l) => {
      const taxes = combinedTax
        ? taxCell(l.gstRateBp, l.cgstAmount + l.sgstAmount + l.igstAmount)
        : intra
          ? taxCell(l.gstRateBp / 2, l.cgstAmount) + taxCell(l.gstRateBp / 2, l.sgstAmount)
          : taxCell(l.gstRateBp, l.igstAmount);
      const qty = l.quantityMilli !== null ? `<div>${formatQuantity(l.quantityMilli)}</div>${l.unit ? `<div class="sub">${esc(l.unit)}</div>` : ""}` : "";
      const rate = l.unitPrice !== null ? rupees(l.unitPrice) : "";
      return `<tr>
        <td class="sno">${l.lineNo}</td>
        <td class="item">${itemCell(l, show.hsn)}</td>
        <td class="num">${qty}</td>
        <td class="num">${rate}</td>
        ${taxes}
        <td class="num">${rupees(l.taxableValue)}</td>
      </tr>`;
    })
    .join("");

  const summaryRows = [
    `<tr><td>Sub Total</td><td class="num">${rupees(v.totals.taxable)}</td></tr>`,
    ...taxSummary(v.lines, intra).map((t) => `<tr><td>${esc(t.label)}</td><td class="num">${rupees(t.amount)}</td></tr>`),
    `<tr class="grand"><td>Total</td><td class="num">${rupees(v.totals.total)}</td></tr>`,
  ];
  if (isInvoice && v.balanceDue !== undefined && v.balanceDue !== null) {
    const paid = v.totals.total - v.balanceDue;
    if (paid > 0n) summaryRows.push(`<tr><td>Payment Made</td><td class="num">(-) ${rupees(paid)}</td></tr>`);
    summaryRows.push(`<tr class="due"><td>Balance Due</td><td class="num">${rupees(v.balanceDue)}</td></tr>`);
  }

  const bank = show.bankDetails ? s.bank : null;
  const bankRows = bank
    ? [
        ["Account name", bank.accountName],
        ["Account number", bank.accountNumber],
        ["IFSC", bank.ifsc],
        ["Bank", bank.bankName],
        ["Branch", bank.branch],
      ]
        .filter(([, val]) => val)
        .map(([k, val]) => `<tr><td class="k">${esc(k)}</td><td>${esc(val)}</td></tr>`)
        .join("")
    : "";

  const paymentLine =
    show.paymentDetails && v.payment
      ? `Paid by ${esc(v.payment.method)} on ${displayDate(v.payment.paidAt)}, reference ${esc(v.payment.transactionReference)}${v.payment.orderReference ? `, order ${esc(v.payment.orderReference)}` : ""}.`
      : "";

  const metaCells: Array<[string, string]> = [
    [isInvoice ? "Invoice No." : "Credit Note No.", esc(v.number)],
    [isInvoice ? "Invoice Date" : "Credit Note Date", displayDate(v.date)],
  ];
  if (isInvoice) {
    metaCells.push(["Terms", esc(s.paymentTerms || "Due on receipt")]);
    metaCells.push(["Due Date", displayDate(v.dueDate ?? v.date)]);
  } else if (v.reference) {
    metaCells.push([esc(v.reference.label), esc(v.reference.value)]);
  }
  metaCells.push(["Place of Supply", pos]);

  const brandName = v.branding.displayName ?? v.branding.integrationName;
  const logo = show.logo && v.images?.logo ? `<img class="logo" src="${esc(v.images.logo)}" alt="">` : "";
  const coLines = [
    `<div>${esc(s.addressLine1)}${s.addressLine2 ? `, ${esc(s.addressLine2)}` : ""}</div>`,
    `<div>${esc(s.city)}, ${esc(s.state)} ${esc(s.postalCode)}, ${esc(s.country)}</div>`,
    contact ? `<div>${contact}</div>` : "",
    s.msmeNumber ? `<div>MSME/Udyam: ${esc(s.msmeNumber)}</div>` : "",
    `<div>GSTIN: <strong>${esc(s.gstin)}</strong></div>`,
  ].join("");
  const legal = s.tradeName && s.tradeName !== s.legalName ? `<div class="co-legal">${esc(s.legalName)}</div>` : "";
  const titleBlock = `<div class="doc-title"><h1>${esc(title)}</h1><div class="no"># ${esc(v.number)}</div></div>`;

  const header =
    o.headerLayout === "banner"
      ? `<header class="top">
  <div class="banner">
    <div class="co">${logo ? `<span class="logo-wrap">${logo}</span>` : ""}<div class="co-text"><div class="co-name">${esc(companyName)}</div>${legal}</div></div>
    ${titleBlock}
  </div>
  <div class="co-lines">${coLines}</div>
</header>`
      : `<header class="top">
  <div class="co">
    ${logo}
    <div class="co-text"><div class="co-name">${esc(companyName)}</div>${legal}${coLines}</div>
  </div>
  ${titleBlock}
</header>`;

  const party = (heading: string, a: CustomerAddress | null | undefined) => `<div class="party">
    <h3>${heading}</h3>
    <div class="name">${esc(c.name)}</div>
    ${addressBlock(a)}
    ${c.gstin ? `<div>GSTIN: <strong>${esc(c.gstin)}</strong></div>` : ""}
  </div>`;

  const leftBlocks = [
    show.amountInWords ? `<div class="block"><h4>Total in Words</h4><div class="words">${esc(amountInWords(v.totals.total))}</div></div>` : "",
    v.note ? `<div class="block"><h4>Reason</h4><div class="notes">${esc(v.note)}</div></div>` : "",
    show.notes && s.invoiceNotes ? `<div class="block"><h4>Notes</h4><div class="notes">${esc(s.invoiceNotes)}</div></div>` : "",
    paymentLine ? `<div class="block"><h4>Payment</h4><div>${paymentLine}</div></div>` : "",
    bankRows ? `<div class="block"><h4>Bank Details</h4><table class="bank">${bankRows}</table></div>` : "",
  ].join("");

  const stamp = show.stamp && v.images?.stamp ? `<img class="stamp" src="${esc(v.images.stamp)}" alt="">` : "";
  const sig = show.signature && v.images?.signature ? `<img class="signature" src="${esc(v.images.signature)}" alt="">` : `<div class="spacer"></div>`;
  const footLeft = o.footerText
    ? esc(o.footerText)
    : `${brandName ? `${esc(brandName)} &middot; ` : ""}${v.branding.supportEmail || v.branding.supportPhone ? `Support: ${esc([v.branding.supportEmail, v.branding.supportPhone].filter(Boolean).join(" · "))} &middot; ` : ""}This is a computer-generated document.`;

  const sectionMap: Record<SectionOrderKey, string> = {
    details: `<section class="details" data-section="details">${metaCells.map(([k, val]) => `<div class="cell"><span class="lbl">${k}</span><span class="val">${val}</span></div>`).join("")}</section>`,
    parties: `<section class="parties" data-section="parties">
  ${party("Bill To", c.billingAddress)}
  ${show.shipTo ? party("Ship To", c.shippingAddress ?? c.billingAddress) : ""}
</section>`,
    items: `<table class="items" data-section="items">
  <thead><tr><th class="sno">#</th><th>Item &amp; Description</th><th class="num qty">Qty</th><th class="num rate">Rate</th>${taxHeads}<th class="num amt">Amount</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`,
    summary: `<section class="summary${leftBlocks ? "" : " solo"}" data-section="summary">
  ${leftBlocks ? `<div class="left">${leftBlocks}</div>` : ""}
  <div class="right">
    <table class="totals">${summaryRows.join("")}</table>
    <div class="sign" data-section="sign">
      ${stamp}
      <div class="block-sig">
        ${sig}
        <div class="line">
          ${s.signatoryName ? `<div class="who">${esc(s.signatoryName)}</div>` : ""}
          <div>Authorized Signatory</div>
          <div class="sub">For ${esc(s.legalName)}</div>
        </div>
      </div>
    </div>
  </div>
</section>`,
  };
  const order = o.sectionOrder ?? DEFAULT_SECTION_ORDER;

  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${esc(v.number)}</title>
<style>${designCss(d, intra)}
</style></head>
<body class="wrap t-${d.key}">
${header}

${order.map((k) => sectionMap[k]).join("\n\n")}

<footer class="${o.footerAlign === "center" ? "center" : ""}" data-section="footer">
  <span>${footLeft}</span>
  <span>Generated by Sync Billing</span>
</footer>
</body></html>`;
}
