import type { RequestHandler } from "express";
import type { Db } from "../../infrastructure/database/prisma";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { audit } from "../../modules/audit/audit.service";
import { hasPermission, type AdminRole, type Permission } from "../../modules/auth/permissions";
import { AppError } from "../../shared/errors/app.error";

/** Integration permission check (permissions are per integration, set in the admin portal). */
export const requirePermission =
  (permission: string): RequestHandler =>
  (req, _res, next) => {
    if (!req.integration?.permissions.includes(permission)) {
      return next(new AppError("FORBIDDEN", `Integration lacks permission ${permission}`));
    }
    next();
  };

/** Business endpoints need an ACTIVE integration; test-connection also accepts PENDING. */
export const requireActiveIntegration: RequestHandler = (req, _res, next) => {
  if (req.integration?.status !== "ACTIVE") return next(new AppError("FORBIDDEN", "Integration is not active yet"));
  next();
};

/** Portal role check (fail-closed: no principal, or any role not listed, is rejected). */
export const requireRole =
  (...roles: AdminRole[]): RequestHandler =>
  (req, _res, next) => {
    if (!req.admin || !roles.includes(req.admin.role)) return next(new AppError("FORBIDDEN", "Insufficient role"));
    next();
  };

/** A permission guard carries the permission it checks, so the route table can be verified. */
export type PermissionGuard = RequestHandler & { readonly permission: Permission };

/**
 * Per-route authorization for portal users (runs after requireAdmin). The role comes from the
 * database (req.admin), never from the token alone. Denials are audited (actor, permission,
 * method, route) and answered with the same generic 403; an audit write failure never turns a
 * denial into anything else.
 */
export function requireAdminPermission(db: Db, permission: Permission): PermissionGuard {
  const guard: RequestHandler = (req, _res, next) => {
    if (req.admin && hasPermission(req.admin.role, permission)) return next();
    metrics.inc("admin_authz_denied_total", { permission });
    const denied = new AppError("FORBIDDEN", "Insufficient role");
    if (!req.admin) return next(denied);
    audit(db, {
      actorType: "ADMIN",
      actorId: req.admin.id,
      action: "ACCESS_DENIED",
      entityType: "admin_route",
      entityId: null,
      details: { role: req.admin.role, permission, method: req.method, route: (req.baseUrl ?? "") + (req.route?.path ?? "") },
      ip: req.ip ?? null,
      requestId: req.requestId ?? null,
    }).then(
      () => next(denied),
      () => {
        metrics.inc("audit_write_failures_total", { action: "ACCESS_DENIED" });
        next(denied);
      },
    );
  };
  return Object.assign(guard, { permission });
}
