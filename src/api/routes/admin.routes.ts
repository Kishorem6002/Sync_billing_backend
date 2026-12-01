import cors from "cors";
import express, { Router } from "express";
import { adminHandlers } from "../../modules/admin/admin.controller";
import { authHandlers } from "../../modules/auth/auth.controller";
import { adminAuthConfig } from "../../modules/auth/token.service";
import { adminIntegrationHandlers } from "../../modules/integrations/integration.controller";
import { ADMIN_BODY_LIMIT } from "../../shared/config/constants";
import type { ApiDeps } from "../../shared/types/deps";
import { csrfProtection, originCheck, requireAdmin } from "../middleware/authentication.middleware";
import { requireRole } from "../middleware/authorization.middleware";
import { clientIp, rateLimit } from "../middleware/rate-limit.middleware";

/**
 * /api/admin: CORS (portal only) -> JSON -> rate limit -> [public auth routes] ->
 * access JWT -> CSRF -> ADMIN role -> everything else.
 */
export function adminRoutes(deps: ApiDeps): Router {
  const r = Router();
  const cfg = adminAuthConfig(deps.env);
  r.use(
    cors({
      origin: deps.env.CORS_ORIGIN,
      credentials: true,
      methods: ["GET", "POST", "PATCH", "PUT"],
      allowedHeaders: ["Content-Type", "X-CSRF-Token", "Idempotency-Key"],
      maxAge: 600,
    }),
  );
  r.use(express.json({ limit: ADMIN_BODY_LIMIT, strict: true }));
  r.use(rateLimit(deps.kv, { bucket: "adm", windowSeconds: 60, limit: () => 300, subject: clientIp }));

  const auth = authHandlers(deps, cfg);
  const loginLimiter = rateLimit(deps.kv, { bucket: "login", windowSeconds: 300, limit: () => 20, subject: clientIp });
  const refreshLimiter = rateLimit(deps.kv, { bucket: "refresh", windowSeconds: 300, limit: () => 60, subject: clientIp });
  // The cookie-authenticated browser endpoints require an Origin header equal to CORS_ORIGIN
  // (a missing Origin is rejected too). No access token is required here. Login and refresh are
  // also protected by SameSite=Strict cookies and rate limits. Logout additionally requires the
  // family's CSRF token whenever it finds a session to revoke. Refresh is never accepted as
  // access authentication.
  const origin = originCheck(deps.env.CORS_ORIGIN, { required: true });
  r.post("/auth/login", loginLimiter, origin, auth.login);
  r.post("/auth/refresh", refreshLimiter, origin, auth.refresh);
  r.post("/auth/logout", origin, auth.logout);

  r.use(requireAdmin(deps, cfg));
  r.use(csrfProtection(deps.env.CORS_ORIGIN, cfg));
  // Single administrative role: every route below requires ADMIN (router-level, fail-closed).
  r.use(requireRole("ADMIN"));

  r.get("/me", auth.me);

  const i = adminIntegrationHandlers(deps);
  const a = adminHandlers(deps);

  // Integrations, API keys and webhook secrets.
  r.get("/integrations", i.list);
  r.post("/integrations", i.create);
  r.get("/integrations/:id", i.get);
  r.patch("/integrations/:id", i.update);
  r.post("/integrations/:id/status", i.setStatus);
  r.post("/integrations/:id/keys/rotate", i.rotateKey);
  r.post("/integrations/:id/keys/:keyId/revoke", i.revokeKey);
  r.post("/integrations/:id/webhook-secret/rotate", i.rotateWebhookSecret);

  // Admin users.
  r.get("/users", auth.listUsers);
  r.post("/users", auth.createUser);
  r.post("/users/:id/status", auth.setUserStatus);

  // Suppliers and GST catalogue.
  r.get("/suppliers", a.listSuppliers);
  r.post("/suppliers", a.createSupplier);
  r.put("/suppliers/:id", a.updateSupplier);
  r.get("/products", a.listProducts);
  r.post("/products", a.createProduct);
  r.patch("/products/:id", a.updateProduct);

  // Series, register, reservations, invoices, credit notes, documents.
  r.get("/series", a.listSeries);
  r.get("/series/:id/register", a.register);
  r.post("/reservations", a.createReservation);
  r.post("/reservations/:id/use", a.useReservation);
  r.post("/reservations/:id/void", a.voidReservation);
  r.get("/invoices", a.listInvoices);
  r.get("/invoices/:id", a.getInvoice);
  r.post("/invoices/:id/cancel", a.cancelInvoice);
  r.post("/invoices/:id/credit-notes", a.creditInvoice);
  r.get("/invoices/:id/document", a.invoiceDocument);
  r.get("/credit-notes/:id/document", a.creditNoteDocument);
  r.post("/documents/:id/regenerate", a.regenerateDocument);

  // Events, callbacks, audit and metrics.
  r.get("/events", a.listEvents);
  r.post("/events/:id/replay", a.replayEvent);
  r.get("/callbacks", a.listCallbacks);
  r.get("/callbacks/:id", a.getCallback);
  r.post("/callbacks/:id/replay", a.replayCallback);
  r.get("/audit", a.listAudit);
  r.get("/metrics", a.metrics);
  return r;
}
