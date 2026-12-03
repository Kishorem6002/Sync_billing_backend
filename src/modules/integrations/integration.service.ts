import type { IntegrationStatus, Prisma } from "../../generated/prisma/client";
import type { Db } from "../../infrastructure/database/prisma";
import { withTransaction, isUniqueViolation } from "../../infrastructure/database/transaction";
import type { KeyValueStore } from "../../infrastructure/redis/redis";
import { SIGNATURE_MAX_SKEW_SECONDS } from "../../shared/config/constants";
import { AppError } from "../../shared/errors/app.error";
import type { SecretCipher } from "../../shared/security/encryption";
import { canonicalRequest, hmacHex, safeEqualHex } from "../../shared/security/hmac";
import { claimNonce, NONCE_PATTERN } from "../../shared/security/nonce";
import { generateApiSecret, generateKeyId, generateWebhookSecret } from "../../shared/security/secrets";
import { adminAudit, audit, type AdminActor } from "../audit/audit.service";
import { assertCallbackUrl, type CallbackUrlPolicy } from "../callbacks/callback-url.guard";
import { findActiveKey, integrationPublicSelect, touchKey } from "./integration.repository";
import type { AuthenticatedIntegration, IssuedCredentials } from "./integration.types";
import type { createIntegrationSchema, updateIntegrationSchema } from "./integration.validation";
import type { z } from "zod";

export interface IntegrationDeps {
  db: Db;
  cipher: SecretCipher;
  appEnv: string;
  callbackPolicy: CallbackUrlPolicy;
  rotationOverlapHours: number;
}

export interface SignedRequest {
  keyId: string | undefined;
  timestamp: string | undefined;
  nonce: string | undefined;
  signature: string | undefined;
  method: string;
  pathWithQuery: string;
  rawBody: Buffer;
  requestId?: string;
  ip?: string;
}

/**
 * Verifies an integration request. Order: key -> timestamp -> signature -> nonce.
 * The signature is checked before the nonce is consumed so unauthenticated traffic
 * cannot write to Redis or burn a legitimate client's nonce.
 * Throws AppError (401) on any failure and DEPENDENCY_UNAVAILABLE (503) if replay
 * protection is unavailable (fail closed).
 */
export async function verifySignedRequest(
  deps: { db: Db; cipher: SecretCipher; kv: KeyValueStore },
  req: SignedRequest,
  nowMs = Date.now(),
): Promise<AuthenticatedIntegration & { status: string }> {
  const { keyId, timestamp, nonce, signature } = req;
  if (!keyId || !timestamp || !nonce || !signature) {
    throw new AppError("UNAUTHENTICATED", "Missing authentication headers");
  }
  if (keyId.length > 100 || !/^\d{9,11}$/.test(timestamp) || !NONCE_PATTERN.test(nonce)) {
    throw new AppError("UNAUTHENTICATED", "Malformed authentication headers");
  }

  const key = await findActiveKey(deps.db, keyId);
  const now = new Date(nowMs);
  if (!key || key.status !== "ACTIVE" || (key.expiresAt && key.expiresAt <= now) || key.integration.status === "DISABLED") {
    throw new AppError("UNAUTHENTICATED", "Unknown, revoked or disabled API key");
  }

  if (Math.abs(nowMs / 1000 - Number(timestamp)) > SIGNATURE_MAX_SKEW_SECONDS) {
    throw new AppError("TIMESTAMP_OUT_OF_RANGE", "Request timestamp is outside the allowed window");
  }

  const secret = deps.cipher.decrypt(key.secretEnc);
  const expected = hmacHex(secret, canonicalRequest(req.method, req.pathWithQuery, timestamp, nonce, req.rawBody));
  if (!safeEqualHex(expected, signature.toLowerCase())) {
    throw new AppError("SIGNATURE_INVALID", "Signature does not match");
  }

  let fresh: boolean;
  try {
    fresh = await claimNonce(deps.kv, keyId, nonce);
  } catch {
    throw new AppError("DEPENDENCY_UNAVAILABLE", "Replay protection unavailable");
  }
  if (!fresh) throw new AppError("NONCE_REUSED", "Nonce has already been used");

  let effectiveStatus: IntegrationStatus = key.integration.status;
  if (effectiveStatus === "PENDING") {
    effectiveStatus = await withTransaction(deps.db, async (tx) => {
      const activated = await tx.integration.updateMany({
        where: { id: key.integration.id, status: "PENDING" },
        data: { status: "ACTIVE" },
      });
      if (activated.count > 0) {
        await audit(tx, {
          actorType: "INTEGRATION",
          actorId: key.integration.id,
          action: "INTEGRATION_AUTO_ACTIVATED",
          entityType: "integration",
          entityId: key.integration.id,
          details: { code: key.integration.code, keyId, route: req.pathWithQuery },
          requestId: req.requestId ?? null,
          ip: req.ip ?? null,
        });
        return "ACTIVE";
      }
      const current = await tx.integration.findUnique({ where: { id: key.integration.id }, select: { status: true } });
      return current?.status ?? "ACTIVE";
    });
    if (effectiveStatus === "DISABLED") {
      throw new AppError("UNAUTHENTICATED", "Unknown, revoked or disabled API key");
    }
  }

  void touchKey(deps.db, key.id).catch(() => undefined);

  return {
    integrationId: key.integration.id,
    code: key.integration.code,
    name: key.integration.name,
    keyId,
    permissions: key.integration.permissions,
    rateLimitPerMin: key.integration.rateLimitPerMin,
    status: effectiveStatus,
  };
}

/** The default supplier's id, or null when none is configured yet (registration does not need one). */
async function defaultSupplierId(db: Db): Promise<string | null> {
  const s = await db.supplier.findFirst({ where: { isDefault: true }, select: { id: true } });
  return s?.id ?? null;
}

/** Registers an integration and issues its first credentials. Secrets are returned once, never stored in plaintext. */
export async function createIntegration(
  deps: IntegrationDeps,
  actor: AdminActor,
  input: z.infer<typeof createIntegrationSchema>,
): Promise<{ integration: unknown; credentials: Required<IssuedCredentials> }> {
  assertCallbackUrl(input.callbackUrl, deps.callbackPolicy);
  const supplierId = input.supplierId ?? (await defaultSupplierId(deps.db));
  const keyId = generateKeyId(input.code, deps.appEnv);
  const apiSecret = generateApiSecret();
  const webhookSecret = generateWebhookSecret();

  try {
    const integration = await withTransaction(deps.db, async (tx) => {
      const created = await tx.integration.create({
        data: {
          code: input.code,
          name: input.name,
          description: input.description ?? null,
          supplierId,
          callbackUrl: input.callbackUrl,
          permissions: input.permissions,
          branding: input.branding as Prisma.InputJsonValue,
          rateLimitPerMin: null,
          webhookSecretEnc: deps.cipher.encrypt(webhookSecret),
          apiKeys: { create: { keyId, secretEnc: deps.cipher.encrypt(apiSecret) } },
        },
        select: integrationPublicSelect,
      });
      await adminAudit(tx, actor, "INTEGRATION_CREATED", "integration", created.id, { code: input.code, keyId });
      return created;
    });
    return { integration, credentials: { keyId, apiSecret, webhookSecret } };
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("CONFLICT", `Integration code ${input.code} already exists`);
    throw e;
  }
}

export async function updateIntegration(deps: IntegrationDeps, actor: AdminActor, id: string, input: z.infer<typeof updateIntegrationSchema>) {
  if (input.callbackUrl !== undefined) assertCallbackUrl(input.callbackUrl, deps.callbackPolicy);
  return withTransaction(deps.db, async (tx) => {
    const existing = await tx.integration.findUnique({ where: { id }, select: { id: true } });
    if (!existing) throw new AppError("NOT_FOUND", "Integration not found");
    const updated = await tx.integration.update({
      where: { id },
      data: {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.callbackUrl !== undefined && { callbackUrl: input.callbackUrl }),
        ...(input.permissions !== undefined && { permissions: input.permissions }),
        ...(input.branding !== undefined && { branding: input.branding as Prisma.InputJsonValue }),
      },
      select: integrationPublicSelect,
    });
    await adminAudit(tx, actor, "INTEGRATION_UPDATED", "integration", id, { fields: Object.keys(input) });
    return updated;
  });
}

export async function setIntegrationStatus(deps: IntegrationDeps, actor: AdminActor, id: string, status: "ACTIVE" | "DISABLED") {
  return withTransaction(deps.db, async (tx) => {
    const res = await tx.integration.updateMany({ where: { id }, data: { status } });
    if (res.count === 0) throw new AppError("NOT_FOUND", "Integration not found");
    await adminAudit(tx, actor, status === "ACTIVE" ? "INTEGRATION_ACTIVATED" : "INTEGRATION_DISABLED", "integration", id);
    return tx.integration.findUniqueOrThrow({ where: { id }, select: integrationPublicSelect });
  });
}

/** Issues a new API key; existing active keys keep working for the overlap window, then expire. */
export async function rotateApiKey(
  deps: IntegrationDeps,
  actor: AdminActor,
  id: string,
  overlapHours?: number,
): Promise<IssuedCredentials & { previousKeysExpireAt: string }> {
  const hours = overlapHours ?? deps.rotationOverlapHours;
  const expiresAt = new Date(Date.now() + hours * 3_600_000);
  return withTransaction(deps.db, async (tx) => {
    const integration = await tx.integration.findUnique({ where: { id }, select: { id: true, code: true } });
    if (!integration) throw new AppError("NOT_FOUND", "Integration not found");
    const keyId = generateKeyId(integration.code, deps.appEnv);
    const apiSecret = generateApiSecret();
    // Shorten, never extend, any existing expiry.
    await tx.integrationApiKey.updateMany({
      where: { integrationId: id, status: "ACTIVE", OR: [{ expiresAt: null }, { expiresAt: { gt: expiresAt } }] },
      data: { expiresAt },
    });
    await tx.integrationApiKey.create({ data: { integrationId: id, keyId, secretEnc: deps.cipher.encrypt(apiSecret) } });
    await adminAudit(tx, actor, "INTEGRATION_KEY_ROTATED", "integration", id, { newKeyId: keyId, overlapHours: hours });
    return { keyId, apiSecret, previousKeysExpireAt: expiresAt.toISOString() };
  });
}

/** Immediate revocation. */
export async function revokeApiKey(deps: IntegrationDeps, actor: AdminActor, integrationId: string, keyId: string) {
  return withTransaction(deps.db, async (tx) => {
    const res = await tx.integrationApiKey.updateMany({
      where: { integrationId, keyId, status: "ACTIVE" },
      data: { status: "REVOKED", revokedAt: new Date() },
    });
    if (res.count === 0) throw new AppError("NOT_FOUND", "Active key not found");
    await adminAudit(tx, actor, "INTEGRATION_KEY_REVOKED", "integration", integrationId, { keyId });
  });
}

/** Replaces the webhook secret. Takes effect for the next callback attempt. */
export async function rotateWebhookSecret(deps: IntegrationDeps, actor: AdminActor, id: string) {
  const webhookSecret = generateWebhookSecret();
  await withTransaction(deps.db, async (tx) => {
    const res = await tx.integration.updateMany({ where: { id }, data: { webhookSecretEnc: deps.cipher.encrypt(webhookSecret) } });
    if (res.count === 0) throw new AppError("NOT_FOUND", "Integration not found");
    await adminAudit(tx, actor, "INTEGRATION_WEBHOOK_SECRET_ROTATED", "integration", id);
  });
  return { webhookSecret };
}

export function listIntegrations(db: Db) {
  return db.integration.findMany({ select: integrationPublicSelect, orderBy: { code: "asc" }, take: 500 });
}

export async function getIntegration(db: Db, id: string) {
  const i = await db.integration.findUnique({ where: { id }, select: integrationPublicSelect });
  if (!i) throw new AppError("NOT_FOUND", "Integration not found");
  return i;
}
