import type { RequestHandler } from "express";
import {
  ACCESS_COOKIE,
  authenticateAccessToken,
  csrfTokenFor,
  csrfTokenMatches,
  verifyAccessToken,
  type AdminAuthConfig,
  type AccessClaims,
} from "../../modules/auth/token.service";
import { HEADERS } from "../../shared/config/constants";
import { AppError } from "../../shared/errors/app.error";
import type { ApiDeps } from "../../shared/types/deps";
import { readCookie } from "../../shared/utils/cookies";

/**
 * Admin authentication: a valid access JWT in the HttpOnly sb_at cookie, whose admin is still
 * ACTIVE and whose token family is not revoked. Refresh tokens are never accepted here (separate
 * key and token_use claim). Every failure is the same generic 401: verification details are
 * never sent to the client.
 */
export function requireAdmin(deps: Pick<ApiDeps, "db">, cfg: AdminAuthConfig): RequestHandler {
  return (req, _res, next) => {
    const token = readCookie(req, ACCESS_COOKIE);
    if (!token) return next(new AppError("UNAUTHENTICATED", "Authentication required"));
    let claims: AccessClaims;
    try {
      claims = verifyAccessToken(cfg, token);
    } catch {
      return next(new AppError("UNAUTHENTICATED", "Authentication required"));
    }
    authenticateAccessToken(deps.db, claims).then((principal) => {
      if (!principal) return next(new AppError("UNAUTHENTICATED", "Authentication required"));
      req.admin = principal;
      req.adminAuth = { familyId: claims.fam, tokenId: claims.jti };
      next();
    }, next);
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Rejects state-changing requests whose Origin is not exactly the admin portal's origin.
 *
 * `required: true` (login, refresh, logout) also rejects a missing Origin. Browsers send Origin on
 * every cross-origin fetch and on every POST, so only non-browser clients omit it; those clients
 * must send the portal origin explicitly (it is not a credential: a non-browser client can set
 * it freely, and still needs a password or a valid refresh cookie). "Origin: null" (sandboxed
 * iframes, file://, opaque redirects) never matches.
 *
 * Without `required` (routes behind requireAdmin), a missing Origin is tolerated because those
 * routes additionally require the family-bound X-CSRF-Token.
 */
export function originCheck(allowedOrigin: string, opts: { required?: boolean } = {}): RequestHandler {
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const origin = req.header("origin");
    if (!origin) return opts.required ? next(new AppError("CSRF_INVALID", "Origin header required")) : next();
    if (origin !== allowedOrigin) return next(new AppError("CSRF_INVALID", "Cross-origin request rejected"));
    next();
  };
}

/**
 * CSRF for authenticated routes: Origin check plus a synchronizer token. The token is
 * HMAC(server key, token family), returned by login/refresh/me and echoed in X-CSRF-Token on
 * every state-changing request. Cookies are also SameSite=Strict. Runs after requireAdmin.
 */
export function csrfProtection(allowedOrigin: string, cfg: AdminAuthConfig): RequestHandler {
  const origin = originCheck(allowedOrigin);
  return (req, res, next) =>
    origin(req, res, (err?: unknown) => {
      if (err) return next(err);
      if (SAFE_METHODS.has(req.method)) return next();
      const familyId = req.adminAuth?.familyId;
      if (!familyId || !csrfTokenMatches(csrfTokenFor(cfg, familyId), req.header(HEADERS.csrf))) {
        return next(new AppError("CSRF_INVALID", "Missing or invalid CSRF token"));
      }
      next();
    });
}
