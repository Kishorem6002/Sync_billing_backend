import cors from "cors";
import express, { Router } from "express";
import { adminHandlers } from "../../modules/admin/admin.controller";
import { authHandlers } from "../../modules/auth/auth.controller";
import { adminAuthConfig } from "../../modules/auth/token.service";
import { adminIntegrationHandlers } from "../../modules/integrations/integration.controller";
import { isTestPurgeEnvironment } from "../../modules/invoices/test-purge.service";
import { ADMIN_BODY_LIMIT } from "../../shared/config/constants";
import { BRANDING_ASSET_MAX_BYTES } from "../../modules/catalog/branding.service";
import type { ApiDeps } from "../../shared/types/deps";
import { csrfProtection, originCheck, requireAdmin } from "../middleware/authentication.middleware";
import { ADMIN_ROLES, type Permission } from "../../modules/auth/permissions";
import { requireAdminPermission, requireRole } from "../middleware/authorization.middleware";
import { clientIp, rateLimit } from "../middleware/rate-limit.middleware";

/**
 * /api/admin: CORS (portal only) -> JSON -> rate limit -> [public auth routes] ->
 * access JWT -> CSRF -> known portal role -> per-route permission -> handler.
 */
export function adminRoutes(deps: ApiDeps): Router {
  const r = Router();
  const cfg = adminAuthConfig(deps.env);
  r.use(
    cors({
      origin: deps.env.CORS_ORIGIN,
      credentials: true,
      methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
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
  // First-admin setup (public, open only while no portal account exists). The status probe is a
  // safe method (Origin is not required for GET); setup itself requires Origin == CORS_ORIGIN.
  const setupStatusLimiter = rateLimit(deps.kv, { bucket: "setup-status", windowSeconds: 60, limit: () => 30, subject: clientIp });
  const setupLimiter = rateLimit(deps.kv, { bucket: "setup", windowSeconds: 900, limit: () => 10, subject: clientIp });
  const registerLimiter = rateLimit(deps.kv, { bucket: "register", windowSeconds: 900, limit: () => 20, subject: clientIp });
  r.get("/auth/setup-status", setupStatusLimiter, origin, auth.setupStatus);
  r.post("/auth/setup", setupLimiter, origin, auth.setup);
  r.post("/auth/register", registerLimiter, origin, auth.register);

  r.use(requireAdmin(deps, cfg));
  r.use(csrfProtection(deps.env.CORS_ORIGIN, cfg));
  // Authenticated portal user with a known role (fail-closed); each route below then requires
  // one explicit permission from the matrix in modules/auth/permissions.ts (deny by default).
  r.use(requireRole(...ADMIN_ROLES));

  const i = adminIntegrationHandlers(deps);
  const a = adminHandlers(deps);
  const can = (p: Permission) => requireAdminPermission(deps.db, p);

  r.get("/me", can("session:read"), auth.me);

  // Integrations, API keys and webhook secrets.
  r.get("/integrations", can("integrations:read"), i.list);
  r.post("/integrations", can("integrations:manage"), i.create);
  r.get("/integrations/:id", can("integrations:read"), i.get);
  r.patch("/integrations/:id", can("integrations:manage"), i.update);
  r.post("/integrations/:id/status", can("integrations:manage"), i.setStatus);
  r.post("/integrations/:id/keys/rotate", can("integrations:manage"), i.rotateKey);
  r.post("/integrations/:id/keys/:keyId/revoke", can("integrations:manage"), i.revokeKey);
  r.post("/integrations/:id/webhook-secret/rotate", can("integrations:manage"), i.rotateWebhookSecret);

  // Portal users and roles.
  r.get("/users", can("users:read"), auth.listUsers);
  r.post("/users", can("users:manage"), auth.createUser);
  r.post("/users/:id/status", can("users:manage"), auth.setUserStatus);
  r.post("/users/:id/role", can("users:manage"), auth.setUserRole);
  // Additional administrators (role fixed to ADMIN server side); login-page and dashboard flows.
  r.post("/auth/admins", can("users:manage"), auth.createAdmin);

  // Suppliers and GST catalogue.
  r.get("/suppliers", can("catalog:read"), a.listSuppliers);
  r.post("/suppliers", can("catalog:manage"), a.createSupplier);
  r.put("/suppliers/:id", can("catalog:manage"), a.updateSupplier);
  // Branding images: raw image bytes (PNG, JPEG, WebP), validated by content, not by header.
  // The parser accepts a little more than the limit so an oversize file gets a clear 422.
  r.get("/suppliers/:id/assets/:kind", can("catalog:read"), a.getSupplierAsset);
  r.put(
    "/suppliers/:id/assets/:kind",
    can("catalog:manage"),
    express.raw({ type: () => true, limit: BRANDING_ASSET_MAX_BYTES + 64 * 1024 }),
    a.uploadSupplierAsset,
  );
  r.post("/suppliers/:id/assets/:kind/remove", can("catalog:manage"), a.removeSupplierAsset);
  // Invoice template gallery: designs per supplier, plus a preview rendered by the PDF template.
  r.get("/suppliers/:id/invoice-templates", can("catalog:read"), a.listInvoiceTemplates);
  r.post("/suppliers/:id/invoice-templates/custom", can("catalog:manage"), a.createCustomInvoiceTemplate);
  r.patch("/suppliers/:id/invoice-templates/custom/:templateId", can("catalog:manage"), a.updateCustomInvoiceTemplate);
  r.delete("/suppliers/:id/invoice-templates/custom/:templateId", can("catalog:manage"), a.deleteCustomInvoiceTemplate);
  r.post("/suppliers/:id/invoice-templates/custom/:templateId/default", can("catalog:manage"), a.setDefaultCustomInvoiceTemplate);
  r.post("/suppliers/:id/invoice-templates/duplicate", can("catalog:manage"), a.duplicateInvoiceTemplate);
  r.put("/suppliers/:id/invoice-templates/:key", can("catalog:manage"), a.saveInvoiceTemplate);
  r.post("/suppliers/:id/invoice-templates/:key/reset", can("catalog:manage"), a.resetInvoiceTemplate);
  r.post("/suppliers/:id/invoice-templates/:key/default", can("catalog:manage"), a.setDefaultInvoiceTemplate);
  r.post("/invoice-templates/preview", can("catalog:read"), a.previewInvoiceTemplate);
  r.get("/products", can("catalog:read"), a.listProducts);
  r.post("/products", can("catalog:manage"), a.createProduct);
  r.patch("/products/:id", can("catalog:manage"), a.updateProduct);

  // Series, register, reservations.
  r.get("/series", can("series:read"), a.listSeries);
  r.get("/series/:id/register", can("series:read"), a.register);
  r.post("/reservations", can("reservations:manage"), a.createReservation);
  r.post("/reservations/:id/use", can("reservations:manage"), a.useReservation);
  r.post("/reservations/:id/void", can("reservations:manage"), a.voidReservation);

  // Invoices, credit notes and documents.
  r.get("/invoices", can("invoices:read"), a.listInvoices);
  // Test-invoice purge: never mounted in production (the service and the database refuse it too).
  if (isTestPurgeEnvironment(deps.env.APP_ENV)) {
    r.get("/invoices/test-purge/environment", can("invoices:purge_test"), a.testPurgeEnvironment);
    r.post("/invoices/test-purge/bulk", can("invoices:purge_test"), a.purgeTestInvoicesBulk);
  }
  r.get("/invoices/:id", can("invoices:read"), a.getInvoice);
  r.get("/invoices/:id/history", can("invoices:read"), a.invoiceHistory);
  r.post("/invoices/:id/cancel", can("invoices:cancel"), a.cancelInvoice);
  r.post("/invoices/:id/credit-notes", can("credit_notes:issue"), a.creditInvoice);
  r.get("/invoices/:id/document", can("documents:download"), a.invoiceDocument);
  r.get("/credit-notes/:id/document", can("documents:download"), a.creditNoteDocument);
  r.post("/documents/:id/regenerate", can("documents:regenerate"), a.regenerateDocument);
  if (isTestPurgeEnvironment(deps.env.APP_ENV)) {
    r.get("/invoices/:id/test-purge", can("invoices:purge_test"), a.testPurgeStatus);
    r.delete("/invoices/:id", can("invoices:purge_test"), a.purgeTestInvoice);
  }

  // Revenue analytics.
  r.get("/analytics/revenue", can("analytics:read"), a.revenue);

  // Events, callbacks, audit and metrics.
  r.get("/events", can("operations:read"), a.listEvents);
  r.post("/events/:id/replay", can("operations:replay"), a.replayEvent);
  r.get("/callbacks", can("operations:read"), a.listCallbacks);
  r.get("/callbacks/:id", can("operations:read"), a.getCallback);
  r.post("/callbacks/:id/replay", can("operations:replay"), a.replayCallback);
  r.get("/audit", can("audit:read"), a.listAudit);
  r.get("/metrics", can("operations:read"), a.metrics);
  r.get("/capacity", can("operations:read"), a.capacity);
  return r;
}
