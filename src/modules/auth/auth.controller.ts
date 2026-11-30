import type { RequestHandler } from "express";
import { parseBody, uuidParam } from "../../api/middleware/validation.middleware";
import { AppError } from "../../shared/errors/app.error";
import type { ApiDeps } from "../../shared/types/deps";
import { adminStatusSchema } from "../admin/admin.validation";
import { actorOf } from "../integrations/integration.controller";
import { createAdminSchema, createAdminUser, listAdminUsers, login, loginSchema, setAdminStatus } from "./auth.service";
import { newCsrfToken } from "./session.service";

const regenerate = (req: Parameters<RequestHandler>[0]) =>
  new Promise<void>((resolve, reject) =>
    req.session.regenerate((err) => (err ? reject(new AppError("DEPENDENCY_UNAVAILABLE", "Session store unavailable")) : resolve())),
  );
const save = (req: Parameters<RequestHandler>[0]) =>
  new Promise<void>((resolve, reject) =>
    req.session.save((err) => (err ? reject(new AppError("DEPENDENCY_UNAVAILABLE", "Session store unavailable")) : resolve())),
  );

export const authHandlers = (deps: ApiDeps) => ({
  /** Issues a fresh session (prevents fixation) and returns the CSRF token for later requests. */
  login: (async (req, res) => {
    const principal = await login(deps.db, parseBody(req, loginSchema), { ip: req.ip, requestId: req.requestId });
    await regenerate(req);
    req.session.adminId = principal.id;
    req.session.createdAt = Date.now();
    req.session.csrf = newCsrfToken();
    await save(req);
    res.json({ user: principal, csrfToken: req.session.csrf });
  }) as RequestHandler,

  logout: ((req, res) => {
    req.session.destroy(() => {
      res.clearCookie("sb_admin", { path: "/api/admin" });
      res.status(204).end();
    });
  }) as RequestHandler,

  me: ((req, res) => {
    res.json({ user: req.admin, csrfToken: req.session.csrf });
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
});
