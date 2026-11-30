import type { Db } from "../../infrastructure/database/prisma";

export function findActiveKey(db: Db, keyId: string) {
  return db.integrationApiKey.findUnique({
    where: { keyId },
    include: {
      integration: {
        select: { id: true, code: true, name: true, status: true, permissions: true, rateLimitPerMin: true },
      },
    },
  });
}

/** Throttled write: at most one lastUsedAt update per key per 5 minutes. */
export function touchKey(db: Db, id: string) {
  return db.integrationApiKey.updateMany({
    where: { id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: new Date(Date.now() - 5 * 60_000) } }] },
    data: { lastUsedAt: new Date() },
  });
}

export const integrationPublicSelect = {
  id: true,
  code: true,
  name: true,
  description: true,
  status: true,
  supplierId: true,
  callbackUrl: true,
  permissions: true,
  branding: true,
  rateLimitPerMin: true,
  createdAt: true,
  updatedAt: true,
  apiKeys: {
    select: { keyId: true, status: true, expiresAt: true, lastUsedAt: true, revokedAt: true, createdAt: true },
    orderBy: { createdAt: "desc" as const },
  },
} as const;
