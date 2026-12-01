import { describe, expect, it } from "vitest";
import { BRANDING_ASSET_MAX_BYTES, readVerifiedAsset, uploadBrandingAsset } from "../../src/modules/catalog/branding.service";
import { DocumentConsistencyError, type DocumentStorage } from "../../src/modules/storage/storage.types";
import { sha256Hex } from "../../src/shared/security/hmac";
import { sniffImage, validateImage } from "../../src/shared/utils/image";
import { solidPng } from "../helpers/png";

const actor = { adminId: "00000000-0000-4000-8000-000000000001", requestId: "t" };

/** Minimal JPEG: SOI, SOF0 (64x32), SOS, EOI. */
const jpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x20, 0x00, 0x40, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9,
]);

/** WebP lossless header for a 100x50 image (VP8L chunk). */
function webpLossless(w: number, h: number): Buffer {
  const vp8l = Buffer.alloc(10);
  vp8l[0] = 0x2f;
  vp8l.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 1);
  const chunkHead = Buffer.concat([Buffer.from("VP8L", "latin1"), Buffer.from([vp8l.length, 0, 0, 0])]);
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), chunkHead, vp8l]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from("RIFF", "latin1"), size, body]);
}

describe("branding image validation", () => {
  it("identifies PNG, JPEG and WebP by content with their dimensions", () => {
    expect(sniffImage(solidPng(120, 40))).toEqual({ contentType: "image/png", width: 120, height: 40 });
    expect(sniffImage(jpeg)).toEqual({ contentType: "image/jpeg", width: 64, height: 32 });
    expect(sniffImage(webpLossless(100, 50))).toEqual({ contentType: "image/webp", width: 100, height: 50 });
  });

  it("refuses SVG, HTML, truncated files and type mismatches", () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(validateImage(svg, "image/svg+xml", BRANDING_ASSET_MAX_BYTES)).toEqual({ ok: false, problem: "UNSUPPORTED_TYPE" });
    expect(validateImage(svg, "image/png", BRANDING_ASSET_MAX_BYTES)).toEqual({ ok: false, problem: "NOT_AN_IMAGE" });
    const png = solidPng(64, 64);
    expect(validateImage(png.subarray(0, png.length - 12), "image/png", BRANDING_ASSET_MAX_BYTES)).toEqual({ ok: false, problem: "NOT_AN_IMAGE" });
    expect(validateImage(png, "image/jpeg", BRANDING_ASSET_MAX_BYTES)).toEqual({ ok: false, problem: "TYPE_MISMATCH" });
    expect(validateImage(Buffer.alloc(0), "image/png", BRANDING_ASSET_MAX_BYTES)).toEqual({ ok: false, problem: "EMPTY" });
  });

  it("enforces the size and dimension limits", () => {
    expect(validateImage(solidPng(64, 64), "image/png", 100)).toEqual({ ok: false, problem: "TOO_LARGE" });
    expect(validateImage(solidPng(8, 64), "image/png", BRANDING_ASSET_MAX_BYTES)).toEqual({ ok: false, problem: "BAD_DIMENSIONS" });
    expect(validateImage(solidPng(64, 64), "image/png; charset=binary", BRANDING_ASSET_MAX_BYTES)).toMatchObject({ ok: true });
  });

  it("upload rejects invalid content before touching storage or the database", async () => {
    const storage = { putObjectOnce: () => Promise.reject(new Error("must not be called")) } as unknown as DocumentStorage;
    await expect(
      uploadBrandingAsset({ db: undefined as never, storage, appEnv: "test" }, actor, "x", "LOGO", Buffer.from("GIF89a"), "image/gif"),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });

  it("rendering refuses an asset whose bytes no longer match the snapshot hash", async () => {
    const good = solidPng(32, 32);
    const storage = { getObject: async () => solidPng(32, 32, [255, 0, 0, 255]) } as unknown as DocumentStorage;
    await expect(readVerifiedAsset(storage, { storageKey: "k", sha256: sha256Hex(good) })).rejects.toBeInstanceOf(DocumentConsistencyError);
  });
});
