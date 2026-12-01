import { createHash } from "node:crypto";
import type { Db } from "../../infrastructure/database/prisma";
import type { Tx } from "../../infrastructure/database/transaction";

/**
 * Persistence for admin refresh tokens. One row per issued refresh JWT; only a SHA-256 hash of
 * the token is stored (never the JWT). Rows sharing family_id form one login ("token family").
 * A family is active while it has an unrevoked, unexpired row.
 */

export type RevocationReason = "ROTATED" | "LOGOUT" | "REUSE_DETECTED" | "PASSWORD_RESET" | "ACCOUNT_DISABLED" | "ROLE_CHANGED";

type Client = Db | Tx;

/** Refresh tokens are high-entropy signed values, so a fast unsalted hash is the right tool here. */
export const hashRefreshToken = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

export function insertRefreshToken(db: Client, row: { id: string; familyId: string; adminUserId: string; tokenHash: string; issuedAt: Date; expiresAt: Date }) {
  return db.adminRefreshToken.create({ data: row, select: { id: true } });
}

/** Revokes every still-active token of a family. Returns how many rows changed. */
export async function revokeFamily(db: Client, familyId: string, reason: RevocationReason, now = new Date()): Promise<number> {
  const res = await db.adminRefreshToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: now, revokedReason: reason } });
  return res.count;
}

/** Revokes every active token of every family of an admin (password reset, account disabled). */
export async function revokeAllForAdmin(db: Client, adminUserId: string, reason: RevocationReason, now = new Date()): Promise<number> {
  const res = await db.adminRefreshToken.updateMany({ where: { adminUserId, revokedAt: null }, data: { revokedAt: now, revokedReason: reason } });
  return res.count;
}

/** True when the family still has an unrevoked, unexpired token for this admin. */
export async function isFamilyActive(db: Client, familyId: string, adminUserId: string, now = new Date()): Promise<boolean> {
  const row = await db.adminRefreshToken.findFirst({
    where: { familyId, adminUserId, revokedAt: null, expiresAt: { gt: now } },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Deletes rows that expired more than `retentionMs` ago. An expired refresh JWT is already
 * rejected on its own exp claim, so these rows are no longer needed for reuse detection.
 */
export async function purgeExpiredRefreshTokens(db: Db, now = new Date(), retentionMs = 24 * 3_600_000): Promise<number> {
  const res = await db.adminRefreshToken.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - retentionMs) } } });
  return res.count;
}
