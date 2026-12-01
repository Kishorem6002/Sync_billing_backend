/**
 * Chrome (Skia) PDF output is a pure function of the HTML and the Chrome build, except that it
 * stamps /CreationDate and /ModDate with the wall-clock render time. Measured: two renders of
 * the same HTML differed in exactly those 4 bytes (docs/system-design/architecture-remediation-report.md).
 *
 * Pinning both dates to the document's issue instant makes a re-render byte-identical, so a retry
 * after "S3 upload succeeded, database update failed" can verify the existing object by exact
 * SHA-256 equality instead of trusting metadata. The replacement has the same length as the
 * original, so cross-reference offsets stay valid. If the output does not have exactly the
 * expected shape, it is returned unchanged (a later 412 then fails safe as a consistency error).
 *
 * Matching is done on the bytes (no latin1 string of the whole PDF is built) and recognises
 * exactly what the regular expression  /\/(CreationDate|ModDate)\s*\((D:\d{14}[^)]{0,16})\)/g
 * recognises on the latin1 decoding of the PDF (kept as DATE_ENTRY for the equivalence test).
 */
export const DATE_ENTRY = /\/(CreationDate|ModDate)\s*\((D:\d{14}[^)]{0,16})\)/g;

export function pdfDate(at: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `D:${p(at.getUTCFullYear(), 4)}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}+00'00'`;
}

interface DateMatch {
  key: "CreationDate" | "ModDate";
  /** Offset of the first byte of the value (the "D" of "D:"). */
  valueOffset: number;
  valueLength: number;
}

const KEYS = [
  { key: "CreationDate" as const, bytes: Buffer.from("/CreationDate", "latin1") },
  { key: "ModDate" as const, bytes: Buffer.from("/ModDate", "latin1") },
];
const SLASH = 0x2f;
const OPEN = 0x28;
const CLOSE = 0x29;
// JavaScript \s restricted to the latin1 range: \t \n \v \f \r, space, and U+00A0.
const isSpace = (b: number) => (b >= 0x09 && b <= 0x0d) || b === 0x20 || b === 0xa0;
const isDigit = (b: number) => b >= 0x30 && b <= 0x39;

/** Value match starting right after a key, mirroring  \s*\((D:\d{14}[^)]{0,16})\) . */
function matchValue(pdf: Buffer, from: number): { valueOffset: number; valueLength: number; end: number } | undefined {
  let i = from;
  while (i < pdf.length && isSpace(pdf[i]!)) i++;
  if (pdf[i] !== OPEN) return undefined;
  const valueOffset = ++i;
  if (pdf[i] !== 0x44 /* D */ || pdf[i + 1] !== 0x3a /* : */) return undefined;
  i += 2;
  for (let d = 0; d < 14; d++, i++) if (i >= pdf.length || !isDigit(pdf[i]!)) return undefined;
  let extra = 0;
  while (i < pdf.length && pdf[i] !== CLOSE && extra < 16) {
    i++;
    extra++;
  }
  if (pdf[i] !== CLOSE) return undefined;
  return { valueOffset, valueLength: i - valueOffset, end: i + 1 };
}

/** All non-overlapping date entries, scanning left to right like a global regex. */
export function findDateEntries(pdf: Buffer): DateMatch[] {
  const out: DateMatch[] = [];
  let pos = 0;
  for (;;) {
    const slash = pdf.indexOf(SLASH, pos);
    if (slash < 0) break;
    let matched: { key: DateMatch["key"]; end: number; valueOffset: number; valueLength: number } | undefined;
    for (const k of KEYS) {
      if (slash + k.bytes.length <= pdf.length && pdf.compare(k.bytes, 0, k.bytes.length, slash, slash + k.bytes.length) === 0) {
        const v = matchValue(pdf, slash + k.bytes.length);
        if (v) matched = { key: k.key, ...v };
        break;
      }
    }
    if (matched) {
      out.push({ key: matched.key, valueOffset: matched.valueOffset, valueLength: matched.valueLength });
      pos = matched.end;
    } else {
      pos = slash + 1;
    }
  }
  return out;
}

/**
 * Pins /CreationDate and /ModDate to `at`. By default returns a modified copy and leaves `pdf`
 * untouched. With `inPlace: true` (the caller owns the buffer and no longer needs the original
 * bytes) the dates are overwritten in `pdf` itself and no second full-size buffer is allocated.
 */
export function pinPdfTimestamps(pdf: Buffer, at: Date, opts: { inPlace?: boolean } = {}): { pdf: Buffer; pinned: boolean } {
  const matches = findDateEntries(pdf);
  const creation = matches.filter((m) => m.key === "CreationDate");
  const mod = matches.filter((m) => m.key === "ModDate");
  if (creation.length !== 1 || mod.length > 1) return { pdf, pinned: false };
  const stamp = pdfDate(at);
  if (matches.some((m) => m.valueLength !== stamp.length)) return { pdf, pinned: false };
  const out = opts.inPlace ? pdf : Buffer.from(pdf);
  for (const m of matches) out.write(stamp, m.valueOffset, "latin1");
  return { pdf: out, pinned: true };
}
