import type { RequestHandler } from "express";
import { parseBody, uuidParam } from "../../api/middleware/validation.middleware";
import { HEADERS } from "../../shared/config/constants";
import { AppError } from "../../shared/errors/app.error";
import type { ApiDeps } from "../../shared/types/deps";
import { adminStatusSchema } from "../admin/admin.validation";
import { audit } from "../audit/audit.service";
import { actorOf } from "../integrations/integration.controller";
import {
  adminAccountSchema,
  adminRoleSchema,
  createAdditionalAdmin,
  createAdminSchema,
  createAdminUser,
  getSetupStatus,
  listAdminUsers,
  login,
  loginSchema,
  registerAdmin,
  setAdminRole,
  setAdminStatus,
  setupInitialAdmin,
} from "./auth.service";
import { permissionsOf } from "./permissions";
import { revokeFamily } from "./refresh-token.repository";
import {
  clearAuthCookies,
  csrfTokenFor,
  csrfTokenMatches,
  familyForLogout,
  issueTokensForLogin,
  REFRESH_COOKIE,
  rotateRefreshToken,
  sessionInfo,
  setAuthCookies,
  type AdminAuthConfig,
} from "./token.service";
import { readCookie } from "../../shared/utils/cookies";

/** Tokens travel only in HttpOnly cookies; JSON bodies carry the user and non-secret metadata. */
export const authHandlers = (deps: ApiDeps, cfg: AdminAuthConfig) => ({
  /** Verifies credentials (with lockout), starts a new token family and sets both cookies. */
  login: (async (req, res) => {
    const principal = await login(deps.db, parseBody(req, loginSchema), { ip: req.ip, requestId: req.requestId });
    const tokens = await issueTokensForLogin(deps.db, cfg, principal);
    setAuthCookies(res, cfg, tokens);
    res.json({ user: principal, ...sessionInfo(cfg, tokens) });
  }) as RequestHandler,

  /**
   * Rotates the refresh token and issues a new access token. Not an access-authenticated route.
   * Cookies are cleared only when the refresh token itself is rejected (401). A transient failure
   * (database unavailable, 5xx) leaves them in place, so the still-valid refresh token can be
   * retried instead of forcing a new login.
   */
  refresh: (async (req, res) => {
    const presented = readCookie(req, REFRESH_COOKIE);
    try {
      if (!presented) throw new AppError("UNAUTHENTICATED", "Authentication required");
      const tokens = await rotateRefreshToken(deps.db, cfg, presented, { ip: req.ip, requestId: req.requestId });
      setAuthCookies(res, cfg, tokens);
      res.json({ user: tokens.principal, ...sessionInfo(cfg, tokens) });
    } catch (e) {
      if (e instanceof AppError && e.code === "UNAUTHENTICATED") clearAuthCookies(res, cfg);
      throw e;
    }
  }) as RequestHandler,

  /**
   * Revokes the current token family and clears both cookies. Idempotent: with no valid token
   * there is nothing to revoke, so it just clears cookies. When a family is identified the CSRF
   * token for that family is required.
   */
  logout: (async (req, res) => {
    const fam = familyForLogout(cfg, req);
    if (fam) {
      if (!csrfTokenMatches(csrfTokenFor(cfg, fam.familyId), req.header(HEADERS.csrf))) throw new AppError("CSRF_INVALID", "Missing or invalid CSRF token");
      const revoked = await revokeFamily(deps.db, fam.familyId, "LOGOUT");
      await audit(deps.db, {
        actorType: "ADMIN",
        actorId: fam.adminId,
        action: "LOGOUT",
        entityType: "admin_user",
        entityId: fam.adminId,
        details: { revokedTokens: revoked },
        ip: req.ip,
        requestId: req.requestId,
      });
    }
    clearAuthCookies(res, cfg);
    res.status(204).end();
  }) as RequestHandler,

  /** Public: only { needsSetup }. Never returns any account data. */
  setupStatus: (async (_req, res) => {
    res.json(await getSetupStatus(deps.db));
  }) as RequestHandler,

  /** Public, once: creates the first ADMIN while no portal account exists (409 afterwards). No session is started. */
  setup: (async (req, res) => {
    const u = await setupInitialAdmin(deps.db, parseBody(req, adminAccountSchema), { ip: req.ip, requestId: req.requestId });
    res.status(201).json({ user: { id: u.id, email: u.email, name: u.name, role: u.role } });
  }) as RequestHandler,

  /** Public sign-up: creates a new active ADMIN and signs them in directly. */
  register: (async (req, res) => {
    const principal = await registerAdmin(deps.db, parseBody(req, adminAccountSchema), { ip: req.ip, requestId: req.requestId });
    const tokens = await issueTokensForLogin(deps.db, cfg, principal);
    setAuthCookies(res, cfg, tokens);
    res.status(201).json({ user: principal, ...sessionInfo(cfg, tokens) });
  }) as RequestHandler,

  /** Authenticated ADMIN only (users:manage): adds another ADMIN. Used by the login page and the dashboard. */
  createAdmin: (async (req, res) => {
    res.status(201).json(await createAdditionalAdmin(deps.db, actorOf(req), parseBody(req, adminAccountSchema)));
  }) as RequestHandler,

  me: ((req, res) => {
    res.json({ user: req.admin, permissions: permissionsOf(req.admin!.role), csrfToken: csrfTokenFor(cfg, req.adminAuth!.familyId) });
  }) as RequestHandler,

  listUsers: (async (_req, res) => {
    res.json({ items: await listAdminUsers(deps.db) });
  }) as RequestHandler,

  createUser: (async (req, res) => {
    res.status(201).json(await createAdminUser(deps.db, actorOf(req), parseBody(req, createAdminSchema)));
  }) as RequestHandler,

  setUserStatus: (async (req, res) => {
    const { status } = parseBody(req, adminStatusSchema);
    await setAdminStatus(deps.db, actorOf(req), uuidParam(req, "id"), status);
    res.status(204).end();
  }) as RequestHandler,

  setUserRole: (async (req, res) => {
    const { role } = parseBody(req, adminRoleSchema);
    res.json(await setAdminRole(deps.db, actorOf(req), uuidParam(req, "id"), role));
  }) as RequestHandler,
});
