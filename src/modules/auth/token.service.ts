import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CookieOptions, Request, Response } from "express";
import type { Db } from "../../infrastructure/database/prisma";
import { withTransaction, type Tx } from "../../infrastructure/database/transaction";
import type { Env } from "../../shared/config/env";
import { AppError } from "../../shared/errors/app.error";
import { JwtError, signJwt, verifyJwt, type JwtRegisteredClaims } from "../../shared/security/jwt";
import { readCookie } from "../../shared/utils/cookies";
import { audit } from "../audit/audit.service";
import { loadActivePrincipal, type AdminPrincipal } from "./auth.service";
import { isAdminRole, type AdminRole } from "./permissions";
import { hashRefreshToken, insertRefreshToken, isFamilyActive, revokeFamily } from "./refresh-token.repository";

/**
 * Admin portal authentication: short-lived access JWT + rotating refresh JWT, both in HttpOnly
 * cookies. Token lifecycle (issue, rotate, revoke, reuse detection) lives here; persistence lives
 * in refresh-token.repository.ts; HTTP wiring lives in auth.controller.ts and the middleware.
 */

export const ACCESS_COOKIE = "sb_at";
export const REFRESH_COOKIE = "sb_rt";
/** The access cookie is sent to every admin route; the refresh cookie only to /auth/* (refresh, logout). */
export const ACCESS_COOKIE_PATH = "/api/admin";
export const REFRESH_COOKIE_PATH = "/api/admin/auth";

export interface AdminAuthConfig {
  accessKey: Buffer;
  refreshKey: Buffer;
  csrfKey: Buffer;
  issuer: string;
  audience: string;
  accessTtlSeconds: number;
  refreshTtlSeconds: number;
  /** Concurrency grace for presenting the immediate predecessor of the current refresh token. 0 = strict. */
  refreshReuseGraceSeconds: number;
  cookieDomain: string | undefined;
  secureCookies: boolean;
}

export function adminAuthConfig(env: Env): AdminAuthConfig {
  const accessKey = Buffer.from(env.JWT_ACCESS_SECRET, "base64");
  return {
    accessKey,
    refreshKey: Buffer.from(env.JWT_REFRESH_SECRET, "base64"),
    // CSRF tokens are keyed by a value derived from (not equal to) the access-token key.
    csrfKey: createHmac("sha256", accessKey).update("sync-billing/admin-csrf/v1").digest(),
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    accessTtlSeconds: env.JWT_ACCESS_TTL,
    refreshTtlSeconds: env.JWT_REFRESH_TTL,
    refreshReuseGraceSeconds: env.JWT_REFRESH_REUSE_GRACE_SECONDS,
    cookieDomain: env.ADMIN_AUTH_COOKIE_DOMAIN,
    secureCookies: env.NODE_ENV === "production",
  };
}

export interface AccessClaims extends JwtRegisteredClaims {
  role: AdminRole;
  fam: string;
  token_use: "access";
}

export interface RefreshClaims extends JwtRegisteredClaims {
  fam: string;
  token_use: "refresh";
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  familyId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const unauthenticated = () => new AppError("UNAUTHENTICATED", "Authentication required");
const seconds = (ms: number) => Math.floor(ms / 1000);

function mintAccessToken(cfg: AdminAuthConfig, adminId: string, role: AdminRole, familyId: string, nowMs: number) {
  const iat = seconds(nowMs);
  const exp = iat + cfg.accessTtlSeconds;
  const claims: AccessClaims = {
    sub: adminId,
    iss: cfg.issuer,
    aud: cfg.audience,
    iat,
    exp,
    jti: randomUUID(),
    role,
    fam: familyId,
    token_use: "access",
  };
  return { token: signJwt(claims, cfg.accessKey), expiresAt: new Date(exp * 1000) };
}

function mintRefreshToken(cfg: AdminAuthConfig, adminId: string, familyId: string, jti: string, nowMs: number, expiresAt: Date) {
  const claims: RefreshClaims = {
    sub: adminId,
    iss: cfg.issuer,
    aud: cfg.audience,
    iat: seconds(nowMs),
    exp: seconds(expiresAt.getTime()),
    jti,
    fam: familyId,
    token_use: "refresh",
  };
  return signJwt(claims, cfg.refreshKey);
}

/** Verifies an access JWT (signature, alg, iss, aud, exp, required claims, role, token use). */
export function verifyAccessToken(cfg: AdminAuthConfig, token: string, opts: { nowMs?: number; allowExpired?: boolean } = {}): AccessClaims {
  const c = verifyJwt(token, {
    key: cfg.accessKey,
    issuer: cfg.issuer,
    audience: cfg.audience,
    nowSeconds: opts.nowMs === undefined ? undefined : seconds(opts.nowMs),
    allowExpired: opts.allowExpired,
  });
  if (c["token_use"] !== "access" || !isAdminRole(c["role"]) || typeof c["fam"] !== "string" || !UUID.test(c["fam"]) || !UUID.test(c.sub)) {
    throw new JwtError("claims");
  }
  return c as unknown as AccessClaims;
}

export function verifyRefreshToken(cfg: AdminAuthConfig, token: string, opts: { nowMs?: number; allowExpired?: boolean } = {}): RefreshClaims {
  const c = verifyJwt(token, {
    key: cfg.refreshKey,
    issuer: cfg.issuer,
    audience: cfg.audience,
    nowSeconds: opts.nowMs === undefined ? undefined : seconds(opts.nowMs),
    allowExpired: opts.allowExpired,
  });
  if (c["token_use"] !== "refresh" || typeof c["fam"] !== "string" || !UUID.test(c["fam"]) || !UUID.test(c.sub) || !UUID.test(c.jti)) {
    throw new JwtError("claims");
  }
  return c as unknown as RefreshClaims;
}

/**
 * Resolves the admin behind a verified access token. The role claim alone is never trusted:
 * the account must still exist and be ACTIVE, its token family must not be revoked (logout,
 * password reset, account disable, role change and reuse detection take effect immediately),
 * and the role in the token must equal the role in the database. Authorization uses the
 * database role.
 */
export async function authenticateAccessToken(db: Db, claims: AccessClaims, now = new Date()): Promise<AdminPrincipal | null> {
  const [principal, familyActive] = await Promise.all([loadActivePrincipal(db, claims.sub), isFamilyActive(db, claims.fam, claims.sub, now)]);
  return principal && familyActive && principal.role === claims.role ? principal : null;
}

/** Starts a new token family at login. */
export async function issueTokensForLogin(
  db: Db,
  cfg: AdminAuthConfig,
  principal: Pick<AdminPrincipal, "id" | "role">,
  nowMs = Date.now(),
): Promise<IssuedTokens> {
  const adminId = principal.id;
  const familyId = randomUUID();
  const jti = randomUUID();
  const refreshExpiresAt = new Date(nowMs + cfg.refreshTtlSeconds * 1000);
  const refreshToken = mintRefreshToken(cfg, adminId, familyId, jti, nowMs, refreshExpiresAt);
  await insertRefreshToken(db, {
    id: jti,
    familyId,
    adminUserId: adminId,
    tokenHash: hashRefreshToken(refreshToken),
    issuedAt: new Date(nowMs),
    expiresAt: refreshExpiresAt,
  });
  const access = mintAccessToken(cfg, adminId, principal.role, familyId, nowMs);
  return { accessToken: access.token, refreshToken, accessExpiresAt: access.expiresAt, refreshExpiresAt, familyId };
}

type RotationOutcome =
  | { kind: "rotated"; adminId: string; familyId: string; jti: string; expiresAt: Date; refreshToken: string }
  | { kind: "graceReplay"; adminId: string; familyId: string; expiresAt: Date; refreshToken: string }
  | { kind: "reused"; adminId: string; familyId: string; revoked: number }
  | { kind: "rejected" };

/** True when the admin may still hold tokens; otherwise the family is revoked (ACCOUNT_DISABLED). */
async function adminStillActive(tx: Tx, adminId: string, familyId: string, now: Date): Promise<boolean> {
  const admin = await tx.adminUser.findUnique({ where: { id: adminId }, select: { status: true, role: true } });
  if (admin && admin.status === "ACTIVE" && isAdminRole(admin.role)) return true;
  await revokeFamily(tx, familyId, "ACCOUNT_DISABLED", now);
  return false;
}

/**
 * Concurrency grace (see docs/architecture-decisions.md, "Refresh-token concurrency grace").
 *
 * Called only for a token that is genuine (hash matches its row) and was ROTATED. Returns the
 * family's CURRENT refresh token when all of these hold, else null (the caller then treats the
 * presentation as reuse and revokes the family):
 *   - grace is enabled and the presented token was rotated at most `grace` seconds ago;
 *   - its direct successor is still active (unrevoked, unexpired), i.e. the presented token is
 *     the immediate predecessor of the current token, never anything older;
 *   - the successor's row is locked FOR UPDATE until commit, so a concurrent rotation, logout,
 *     reset or reuse revocation cannot invalidate it between this check and the response.
 *
 * Nothing secret is stored for this: every claim of the successor JWT (jti = row id,
 * iat = issued_at, exp = expires_at, sub, fam, iss, aud) is in the database, and HS256 is
 * deterministic, so the successor is re-derived and then checked against its stored SHA-256.
 * No new token is minted, so the family never forks into two valid branches.
 */
async function graceSuccessor(
  tx: Tx,
  cfg: AdminAuthConfig,
  row: { familyId: string; adminUserId: string; revokedAt: Date | null; replacedById: string | null },
  now: Date,
): Promise<{ refreshToken: string; expiresAt: Date } | null> {
  const graceMs = cfg.refreshReuseGraceSeconds * 1000;
  if (graceMs <= 0 || !row.replacedById || !row.revokedAt) return null;
  const ageMs = now.getTime() - row.revokedAt.getTime();
  // A negative age means instance clocks disagree; beyond the window either way fails closed.
  if (ageMs > graceMs || ageMs < -graceMs) return null;

  const locked = await tx.$queryRaw<{ id: string; issued_at: Date; expires_at: Date; token_hash: string }[]>`
    SELECT id, issued_at, expires_at, token_hash FROM admin_refresh_token
    WHERE id = ${row.replacedById}::uuid AND family_id = ${row.familyId}::uuid AND admin_user_id = ${row.adminUserId}::uuid
      AND revoked_at IS NULL AND expires_at > ${now}
    FOR UPDATE`;
  const succ = locked[0];
  if (!succ) return null;
  const refreshToken = mintRefreshToken(cfg, row.adminUserId, row.familyId, succ.id, succ.issued_at.getTime(), succ.expires_at);
  // Integrity check: never hand out anything but the exact token whose hash is on record.
  if (hashRefreshToken(refreshToken) !== succ.token_hash) return null;
  return { refreshToken, expiresAt: succ.expires_at };
}

/**
 * Refresh-token rotation. The presented token is claimed with a single conditional UPDATE
 * (revoked_at IS NULL), so of any number of concurrent requests carrying the same token exactly
 * one can rotate it. The new token inherits the family's original expiry, so a login lasts at
 * most JWT_REFRESH_TTL.
 *
 * A token that was already rotated is a reuse and the whole family is revoked, except inside
 * the narrow concurrency grace (graceSuccessor): the losers of a concurrent refresh, or a retry
 * after a lost response, then receive the same current token the winner received.
 */
export async function rotateRefreshToken(
  db: Db,
  cfg: AdminAuthConfig,
  presented: string,
  ctx: { ip?: string; requestId?: string } = {},
  nowMs = Date.now(),
): Promise<IssuedTokens & { principal: AdminPrincipal; graceReplay: boolean }> {
  let claims: RefreshClaims;
  try {
    claims = verifyRefreshToken(cfg, presented, { nowMs });
  } catch {
    throw unauthenticated();
  }
  const now = new Date(nowMs);
  const tokenHash = hashRefreshToken(presented);

  const outcome = await withTransaction(db, async (tx): Promise<RotationOutcome> => {
    const claimed = await tx.adminRefreshToken.updateMany({
      where: { id: claims.jti, tokenHash, familyId: claims.fam, adminUserId: claims.sub, revokedAt: null, expiresAt: { gt: now } },
      data: { revokedAt: now, revokedReason: "ROTATED" },
    });
    if (claimed.count === 0) {
      const row = await tx.adminRefreshToken.findUnique({
        where: { id: claims.jti },
        select: { tokenHash: true, familyId: true, adminUserId: true, revokedReason: true, revokedAt: true, replacedById: true },
      });
      if (row && row.tokenHash === tokenHash && row.revokedReason === "ROTATED") {
        const grace = await graceSuccessor(tx, cfg, row, now);
        if (grace) {
          if (!(await adminStillActive(tx, row.adminUserId, row.familyId, now))) return { kind: "rejected" };
          await audit(tx, {
            actorType: "ADMIN",
            actorId: row.adminUserId,
            action: "ADMIN_REFRESH_TOKEN_GRACE_REUSE",
            entityType: "admin_user",
            entityId: row.adminUserId,
            details: { familyId: row.familyId, rotatedMsAgo: now.getTime() - row.revokedAt!.getTime() },
            ip: ctx.ip,
            requestId: ctx.requestId,
          });
          return { kind: "graceReplay", adminId: row.adminUserId, familyId: row.familyId, ...grace };
        }
        const revoked = await revokeFamily(tx, row.familyId, "REUSE_DETECTED", now);
        return { kind: "reused", adminId: row.adminUserId, familyId: row.familyId, revoked };
      }
      return { kind: "rejected" };
    }
    const old = await tx.adminRefreshToken.findUniqueOrThrow({ where: { id: claims.jti }, select: { expiresAt: true } });
    if (!(await adminStillActive(tx, claims.sub, claims.fam, now))) return { kind: "rejected" };
    const jti = randomUUID();
    const refreshToken = mintRefreshToken(cfg, claims.sub, claims.fam, jti, nowMs, old.expiresAt);
    await insertRefreshToken(tx, {
      id: jti,
      familyId: claims.fam,
      adminUserId: claims.sub,
      tokenHash: hashRefreshToken(refreshToken),
      issuedAt: now,
      expiresAt: old.expiresAt,
    });
    await tx.adminRefreshToken.update({ where: { id: claims.jti }, data: { replacedById: jti } });
    return { kind: "rotated", adminId: claims.sub, familyId: claims.fam, jti, expiresAt: old.expiresAt, refreshToken };
  });

  if (outcome.kind === "reused") {
    // Committed above; audited outside the transaction so the revocation never rolls back.
    await audit(db, {
      actorType: "ADMIN",
      actorId: outcome.adminId,
      action: "ADMIN_REFRESH_TOKEN_REUSE_DETECTED",
      entityType: "admin_user",
      entityId: outcome.adminId,
      details: { familyId: outcome.familyId, revokedTokens: outcome.revoked },
      ip: ctx.ip,
      requestId: ctx.requestId,
    });
    throw unauthenticated();
  }
  if (outcome.kind === "rejected") throw unauthenticated();

  const principal = await loadActivePrincipal(db, outcome.adminId);
  if (!principal) throw unauthenticated();
  const access = mintAccessToken(cfg, outcome.adminId, principal.role, outcome.familyId, nowMs);
  return {
    accessToken: access.token,
    refreshToken: outcome.refreshToken,
    accessExpiresAt: access.expiresAt,
    refreshExpiresAt: outcome.expiresAt,
    familyId: outcome.familyId,
    principal,
    graceReplay: outcome.kind === "graceReplay",
  };
}

/**
 * Identifies the family to revoke at logout from the refresh cookie (preferred) or the access
 * cookie. Signatures, issuer and audience are enforced; expiry is not, so an expired session
 * can still be logged out.
 */
export function familyForLogout(cfg: AdminAuthConfig, req: Request): { familyId: string; adminId: string } | null {
  const rt = readCookie(req, REFRESH_COOKIE);
  if (rt) {
    try {
      const c = verifyRefreshToken(cfg, rt, { allowExpired: true });
      return { familyId: c.fam, adminId: c.sub };
    } catch {
      /* fall through to the access token */
    }
  }
  const at = readCookie(req, ACCESS_COOKIE);
  if (at) {
    try {
      const c = verifyAccessToken(cfg, at, { allowExpired: true });
      return { familyId: c.fam, adminId: c.sub };
    } catch {
      /* nothing to revoke */
    }
  }
  return null;
}

// ---- CSRF: stateless synchronizer token bound to the token family ----

/** HMAC(csrfKey, familyId). Unforgeable without the server key; unreadable cross-origin. */
export const csrfTokenFor = (cfg: AdminAuthConfig, familyId: string) => createHmac("sha256", cfg.csrfKey).update(`csrf:${familyId}`).digest("base64url");

export function csrfTokenMatches(expected: string | undefined, provided: string | undefined): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---- Cookies ----

function baseCookie(cfg: AdminAuthConfig, path: string): CookieOptions {
  return { httpOnly: true, secure: cfg.secureCookies, sameSite: "strict", path, ...(cfg.cookieDomain ? { domain: cfg.cookieDomain } : {}) };
}

export function setAuthCookies(res: Response, cfg: AdminAuthConfig, t: IssuedTokens, nowMs = Date.now()) {
  res.cookie(ACCESS_COOKIE, t.accessToken, { ...baseCookie(cfg, ACCESS_COOKIE_PATH), maxAge: Math.max(0, t.accessExpiresAt.getTime() - nowMs) });
  res.cookie(REFRESH_COOKIE, t.refreshToken, { ...baseCookie(cfg, REFRESH_COOKIE_PATH), maxAge: Math.max(0, t.refreshExpiresAt.getTime() - nowMs) });
}

export function clearAuthCookies(res: Response, cfg: AdminAuthConfig) {
  res.clearCookie(ACCESS_COOKIE, baseCookie(cfg, ACCESS_COOKIE_PATH));
  res.clearCookie(REFRESH_COOKIE, baseCookie(cfg, REFRESH_COOKIE_PATH));
}

/** Public, non-secret session metadata returned alongside the user (never the tokens). */
export const sessionInfo = (cfg: AdminAuthConfig, t: Pick<IssuedTokens, "familyId" | "accessExpiresAt" | "refreshExpiresAt">) => ({
  csrfToken: csrfTokenFor(cfg, t.familyId),
  accessTokenExpiresAt: t.accessExpiresAt.toISOString(),
  refreshTokenExpiresAt: t.refreshExpiresAt.toISOString(),
});
