import type { BrandingAssetKind } from "../../generated/prisma/enums";
import type { Db } from "../../infrastructure/database/prisma";
import { withTransaction } from "../../infrastructure/database/transaction";
import { AppError } from "../../shared/errors/app.error";
import { sha256Hex } from "../../shared/security/hmac";
import { validateImage } from "../../shared/utils/image";
import { adminAudit, type AdminActor } from "../audit/audit.service";
import type { BrandingAssetRef } from "../invoices/invoice.types";
import { DocumentConsistencyError, type DocumentStorage } from "../storage/storage.types";

/** Upload limit per image. Invoices embed the image, so this also bounds the PDF input. */
export const BRANDING_ASSET_MAX_BYTES = 1024 * 1024;

const KINDS: Record<string, BrandingAssetKind> = { logo: "LOGO", stamp: "STAMP", signature: "SIGNATURE" };
const COLUMN = { LOGO: "logoAssetId", STAMP: "stampAssetId", SIGNATURE: "signatureAssetId" } as const;
const RELATION = { LOGO: "logoAsset", STAMP: "stampAsset", SIGNATURE: "signatureAsset" } as const;
const ASSET_COLUMNS = { logoAssetId: true, stampAssetId: true, signatureAssetId: true } as const;
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as const;

const PROBLEM_TEXT = {
  EMPTY: "The file is empty.",
  TOO_LARGE: `The image must be ${BRANDING_ASSET_MAX_BYTES / 1024} KB or smaller.`,
  UNSUPPORTED_TYPE: "Upload a PNG, JPEG or WebP image.",
  NOT_AN_IMAGE: "The file is not a valid PNG, JPEG or WebP image.",
  TYPE_MISMATCH: "The file content does not match its type.",
  BAD_DIMENSIONS: "The image must be between 16 and 5000 pixels on each side.",
} as const;

export interface BrandingDeps {
  db: Db;
  storage: DocumentStorage;
  appEnv: string;
}

export function parseAssetKind(v: string | undefined): BrandingAssetKind {
  const k = v ? KINDS[v.toLowerCase()] : undefined;
  if (!k) throw new AppError("NOT_FOUND", "Unknown asset kind");
  return k;
}

/** Public shape of an asset (no storage key). */
export const assetSummary = (
  a: { id: string; kind: BrandingAssetKind; contentType: string; sha256: string; byteSize: number; width: number; height: number; createdAt: Date } | null,
) =>
  a && { id: a.id, kind: a.kind, contentType: a.contentType, sha256: a.sha256, byteSize: a.byteSize, width: a.width, height: a.height, createdAt: a.createdAt };

/**
 * Stores a new logo, stamp or signature and makes it the supplier's current one. The object key
 * is derived from the content hash and written once, and the asset row is immutable, so the
 * image an invoice snapshotted can never change underneath it. Replacing only moves the
 * supplier's pointer; the previous asset stays for the invoices that reference it.
 */
export async function uploadBrandingAsset(
  deps: BrandingDeps,
  actor: AdminActor,
  supplierId: string,
  kind: BrandingAssetKind,
  body: unknown,
  contentType: string | undefined,
) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
  const check = validateImage(bytes, contentType, BRANDING_ASSET_MAX_BYTES);
  if (!check.ok) throw new AppError("VALIDATION_FAILED", PROBLEM_TEXT[check.problem], { issues: [{ path: "file", message: PROBLEM_TEXT[check.problem] }] });
  if (!deps.storage.putObjectOnce) throw new AppError("DEPENDENCY_UNAVAILABLE", "Image storage is not available");

  const supplier = await deps.db.supplier.findUnique({ where: { id: supplierId }, select: { id: true } });
  if (!supplier) throw new AppError("NOT_FOUND", "Supplier not found");

  const sha256 = sha256Hex(bytes);
  const storageKey = `${deps.appEnv}/branding/${sha256}.${EXT[check.info.contentType]}`;
  // Upload before the transaction (no network I/O inside it). An object whose transaction then
  // fails is harmless: it is content-addressed and simply reused by the next identical upload.
  await deps.storage.putObjectOnce(storageKey, bytes, sha256, check.info.contentType);

  return withTransaction(deps.db, async (tx) => {
    const before = await tx.supplier.findUniqueOrThrow({ where: { id: supplierId }, select: ASSET_COLUMNS });
    const asset = await tx.brandingAsset.create({
      data: {
        supplierId,
        kind,
        contentType: check.info.contentType,
        sha256,
        storageKey,
        byteSize: bytes.length,
        width: check.info.width,
        height: check.info.height,
        createdById: actor.adminId,
      },
    });
    await tx.supplier.update({ where: { id: supplierId }, data: { [COLUMN[kind]]: asset.id } });
    await adminAudit(tx, actor, "SUPPLIER_ASSET_UPDATED", "supplier", supplierId, {
      kind,
      assetId: asset.id,
      sha256,
      replaced: before[COLUMN[kind]],
    });
    return assetSummary(asset);
  });
}

/** Clears the supplier's current asset of this kind. Issued invoices keep their snapshot. */
export async function removeBrandingAsset(db: Db, actor: AdminActor, supplierId: string, kind: BrandingAssetKind) {
  return withTransaction(db, async (tx) => {
    const before = await tx.supplier.findUnique({ where: { id: supplierId }, select: ASSET_COLUMNS });
    if (!before) throw new AppError("NOT_FOUND", "Supplier not found");
    const previous = before[COLUMN[kind]];
    if (previous) {
      await tx.supplier.update({ where: { id: supplierId }, data: { [COLUMN[kind]]: null } });
      await adminAudit(tx, actor, "SUPPLIER_ASSET_REMOVED", "supplier", supplierId, { kind, assetId: previous });
    }
    return { removed: !!previous };
  });
}

/** The supplier's current image bytes, for the settings preview. */
export async function currentAssetContent(deps: Pick<BrandingDeps, "db" | "storage">, supplierId: string, kind: BrandingAssetKind) {
  const s = await deps.db.supplier.findUnique({ where: { id: supplierId }, select: { logoAsset: true, stampAsset: true, signatureAsset: true } });
  if (!s) throw new AppError("NOT_FOUND", "Supplier not found");
  const asset = s[RELATION[kind]];
  if (!asset) throw new AppError("NOT_FOUND", "No image is set");
  return { body: await readVerifiedAsset(deps.storage, asset), contentType: asset.contentType };
}

/**
 * Reads a snapshotted asset and verifies it is byte-for-byte the image that was frozen at issue.
 * A mismatch is a permanent consistency error, never silently rendered.
 */
export async function readVerifiedAsset(storage: DocumentStorage, ref: Pick<BrandingAssetRef, "storageKey" | "sha256">): Promise<Buffer> {
  if (!storage.getObject) throw new AppError("DEPENDENCY_UNAVAILABLE", "Image storage is not available");
  const body = await storage.getObject(ref.storageKey, BRANDING_ASSET_MAX_BYTES);
  const actual = sha256Hex(body);
  if (actual !== ref.sha256) {
    throw new DocumentConsistencyError("HASH_MISMATCH", `Branding asset ${ref.storageKey} does not match its snapshot`, {
      key: ref.storageKey,
      expectedSha256: ref.sha256,
      existingSha256: actual,
    });
  }
  return body;
}

/** Snapshot reference -> data: URL for the renderer (which blocks every other URL). */
export async function assetDataUri(storage: DocumentStorage, ref: BrandingAssetRef | null | undefined): Promise<string | undefined> {
  if (!ref) return undefined;
  const body = await readVerifiedAsset(storage, ref);
  return `data:${ref.contentType};base64,${body.toString("base64")}`;
}
