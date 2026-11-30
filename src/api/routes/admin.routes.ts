import cors from "cors";
import express, { Router, type RequestHandler } from "express";
import { adminHandlers } from "../../modules/admin/admin.controller";
import { authHandlers } from "../../modules/auth/auth.controller";
import { sessionMiddleware } from "../../modules/auth/session.service";
import { adminIntegrationHandlers } from "../../modules/integrations/integration.controller";
import { ADMIN_BODY_LIMIT } from "../../shared/config/constants";
import type { ApiDeps } from "../../shared/types/deps";
import { csrfProtection, requireAdmin } from "../middleware/authentication.middleware";
import { requireRole } from "../middleware/authorization.middleware";
import { clientIp, rateLimit } from "../middleware/rate-limit.middleware";

/** /api/admin: CORS (portal only) -> JSON -> session -> rate limit -> auth -> CSRF -> ADMIN role. */
export function adminRoutes(deps: ApiDeps, opts: { sessionMiddleware?: RequestHandler } = {}): Router {
  const r = Router();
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
  r.use(opts.sessionMiddleware ?? sessionMiddleware({ kv: deps.kv, secret: deps.env.ADMIN_SESSION_SECRET, secureCookies: deps.env.NODE_ENV === "production" }));
  r.use(rateLimit(deps.kv, { bucket: "adm", windowSeconds: 60, limit: () => 300, subject: clientIp }));

  const auth = authHandlers(deps);
  const loginLimiter = rateLimit(deps.kv, { bucket: "login", windowSeconds: 300, limit: () => 20, subject: clientIp });
  // Login has no session yet: protected by the Origin check, SameSite=Strict and the limiter.
  r.post("/auth/login", loginLimiter, csrfProtection(deps.env.CORS_ORIGIN, { requireToken: false }), auth.login);

  r.use(requireAdmin(deps));
  r.use(csrfProtection(deps.env.CORS_ORIGIN, { requireToken: true }));

  // Single administrative role: every route below (including /me and logout) requires ADMIN.
  // Applied once at router level so no admin route can be added without the role check.
  r.use(requireRole("ADMIN"));

  r.post("/auth/logout", auth.logout);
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
