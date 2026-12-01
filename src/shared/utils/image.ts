/**
 * Minimal, dependency-free image sniffing for branding uploads (logo, stamp, signature).
 * The declared Content-Type is never trusted: the bytes must be a structurally complete PNG,
 * JPEG or WebP whose format matches the declaration, with sane dimensions. SVG and anything
 * else is refused (SVG can carry script and external references).
 */

export type ImageType = "image/png" | "image/jpeg" | "image/webp";

export interface ImageInfo {
  contentType: ImageType;
  width: number;
  height: number;
}

export const IMAGE_TYPES: readonly ImageType[] = ["image/png", "image/jpeg", "image/webp"];
export const IMAGE_MIN_SIDE = 16;
export const IMAGE_MAX_SIDE = 5000;

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function png(b: Buffer): ImageInfo | null {
  if (b.length < 45 || !b.subarray(0, 8).equals(PNG_SIG)) return null;
  if (b.toString("latin1", 12, 16) !== "IHDR") return null;
  // A complete PNG ends with the IEND chunk (length 0, type, CRC).
  if (b.toString("latin1", b.length - 8, b.length - 4) !== "IEND") return null;
  return { contentType: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function jpeg(b: Buffer): ImageInfo | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  if (b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    let m = b[i + 1]!;
    while (m === 0xff && i + 2 < b.length) {
      i++;
      m = b[i + 1]!;
    }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { contentType: "image/jpeg", height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    if (m === 0xda) return null; // start of scan before any frame header
    i += 2 + len;
  }
  return null;
}

function webp(b: Buffer): ImageInfo | null {
  if (b.length < 30 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WEBP") return null;
  if (b.readUInt32LE(4) + 8 !== b.length) return null; // RIFF size must describe the whole file
  const chunk = b.toString("latin1", 12, 16);
  if (chunk === "VP8 ") {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { contentType: "image/webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return { contentType: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    return { contentType: "image/webp", width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  }
  return null;
}

/** Identifies a PNG, JPEG or WebP from its bytes, or returns null. */
export function sniffImage(body: Buffer): ImageInfo | null {
  return png(body) ?? jpeg(body) ?? webp(body);
}

export type ImageProblem = "EMPTY" | "TOO_LARGE" | "UNSUPPORTED_TYPE" | "NOT_AN_IMAGE" | "TYPE_MISMATCH" | "BAD_DIMENSIONS";

/** Validates an upload against its declared type and limits. */
export function validateImage(
  body: Buffer,
  declaredType: string | undefined,
  maxBytes: number,
): { ok: true; info: ImageInfo } | { ok: false; problem: ImageProblem } {
  if (body.length === 0) return { ok: false, problem: "EMPTY" };
  if (body.length > maxBytes) return { ok: false, problem: "TOO_LARGE" };
  const declared = (declaredType ?? "").split(";")[0]!.trim().toLowerCase();
  if (!(IMAGE_TYPES as readonly string[]).includes(declared)) return { ok: false, problem: "UNSUPPORTED_TYPE" };
  const info = sniffImage(body);
  if (!info) return { ok: false, problem: "NOT_AN_IMAGE" };
  if (info.contentType !== declared) return { ok: false, problem: "TYPE_MISMATCH" };
  const sideOk = (n: number) => Number.isInteger(n) && n >= IMAGE_MIN_SIDE && n <= IMAGE_MAX_SIDE;
  if (!sideOk(info.width) || !sideOk(info.height)) return { ok: false, problem: "BAD_DIMENSIONS" };
  return { ok: true, info };
}
