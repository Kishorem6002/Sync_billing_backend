import type { RequestHandler } from "express";
import { loadActivePrincipal } from "../../modules/auth/auth.service";
import { csrfTokenMatches, sessionExpired } from "../../modules/auth/session.service";
import { HEADERS } from "../../shared/config/constants";
import { AppError } from "../../shared/errors/app.error";
import type { ApiDeps } from "../../shared/types/deps";

/** Session-based admin authentication with an absolute lifetime; the user is re-checked each request. */
export function requireAdmin(deps: Pick<ApiDeps, "db">): RequestHandler {
  return (req, _res, next) => {
    const s = req.session;
    if (!s?.adminId) return next(new AppError("UNAUTHENTICATED", "Login required"));
    if (sessionExpired(s.createdAt)) {
      s.destroy(() => next(new AppError("UNAUTHENTICATED", "Session expired")));
      return;
    }
    loadActivePrincipal(deps.db, s.adminId).then((p) => {
      if (!p) return s.destroy(() => next(new AppError("UNAUTHENTICATED", "Account is disabled")));
      req.admin = p;
      next();
    }, next);
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF: the Origin (when sent) must be the admin portal, and every state-changing request
 * must echo the session's synchronizer token in X-CSRF-Token. Cookies are also SameSite=Strict.
 */
export function csrfProtection(allowedOrigin: string, opts: { requireToken: boolean }): RequestHandler {
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const origin = req.header("origin");
    if (origin && origin !== allowedOrigin) return next(new AppError("CSRF_INVALID", "Cross-origin request rejected"));
    if (opts.requireToken && !csrfTokenMatches(req.session?.csrf, req.header(HEADERS.csrf))) {
      return next(new AppError("CSRF_INVALID", "Missing or invalid CSRF token"));
    }
    next();
  };
}
