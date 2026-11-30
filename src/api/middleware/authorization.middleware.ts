import type { RequestHandler } from "express";
import type { AdminRole } from "../../modules/auth/auth.service";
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

/** Admin role check (fail-closed: no principal, or any role not listed, is rejected). ADMIN is the only role. */
export const requireRole =
  (...roles: AdminRole[]): RequestHandler =>
  (req, _res, next) => {
    if (!req.admin || !roles.includes(req.admin.role)) return next(new AppError("FORBIDDEN", "Insufficient role"));
    next();
  };
