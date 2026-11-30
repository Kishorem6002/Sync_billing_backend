import type { RequestHandler } from "express";
import helmet from "helmet";
import type { Env } from "../../shared/config/env";

/** JSON API: no content to frame or script. */
export const securityHeaders: RequestHandler = helmet({
  contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
  crossOriginResourcePolicy: { policy: "same-site" },
  hsts: { maxAge: 31_536_000, includeSubDomains: true },
});

export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};

/**
 * Route exposure by Host (infra doc): the public host serves only /api/admin/* and /health;
 * any other host (the Railway private address) serves only /api/v1/integrations/* and /health.
 * Uses the raw Host header, never X-Forwarded-Host. This is exposure control, not
 * authentication: integration routes still require HMAC.
 */
export function hostRouting(env: Env): RequestHandler {
  const publicHost = env.PUBLIC_HOST.toLowerCase();
  return (req, res, next) => {
    if (!env.ENFORCE_HOST_ROUTING) return next();
    const host = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
    const path = req.path;
    if (path === "/health" || path.startsWith("/health/")) return next();
    const isPublic = host === publicHost;
    const allowed =
      path.startsWith("/api/admin/") || path === "/api/admin"
        ? isPublic
        : path.startsWith("/api/v1/integrations/")
          ? !isPublic || env.INTEGRATION_PUBLIC_ACCESS
          : false;
    if (allowed) return next();
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Not found" } });
  };
}
