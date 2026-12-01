import express, { Router } from "express";
import { createCreditNoteRequest, createInvoiceRequest, getTransaction } from "../../modules/events/event.controller";
import { testConnection } from "../../modules/integrations/integration.controller";
import { getInvoiceDocument } from "../../modules/invoices/invoice.controller";
import { INTEGRATION_BODY_LIMIT, INTEGRATION_PREAUTH_FAILURES_PER_MIN, PERMISSIONS } from "../../shared/config/constants";
import type { ApiDeps } from "../../shared/types/deps";
import { requireActiveIntegration, requirePermission } from "../middleware/authorization.middleware";
import { hmacAuthentication } from "../middleware/hmac.middleware";
import { rateLimit, refundableRateLimit } from "../middleware/rate-limit.middleware";

/**
 * /api/v1/integrations: per-IP failed-authentication limit -> raw body (for the HMAC) ->
 * signature -> refund of the pre-auth unit -> per-integration rate limit.
 *
 * The pre-auth limiter runs before the API-key lookup and HMAC verification, so unauthenticated
 * traffic cannot drive unbounded database and crypto work. Requests that authenticate get their
 * unit back immediately, so correctly signed traffic is governed only by the per-integration limit.
 */
export function integrationRoutes(deps: ApiDeps): Router {
  const r = Router();
  const preAuth = refundableRateLimit(deps.kv, { bucket: "int-preauth", windowSeconds: 60, limit: INTEGRATION_PREAUTH_FAILURES_PER_MIN });
  r.use(preAuth.limit);
  r.use(express.raw({ type: () => true, limit: INTEGRATION_BODY_LIMIT }));
  r.use(hmacAuthentication(deps));
  r.use(preAuth.refund);
  r.use(
    rateLimit(deps.kv, {
      bucket: "int",
      windowSeconds: 60,
      subject: (req) => req.integration!.integrationId,
      limit: (req) => req.integration!.rateLimitPerMin ?? deps.env.INTEGRATION_RATE_LIMIT_PER_MIN,
    }),
  );

  r.post("/test-connection", testConnection);
  r.post("/invoices", requireActiveIntegration, requirePermission(PERMISSIONS.invoicesCreate), createInvoiceRequest(deps));
  r.post("/credit-notes", requireActiveIntegration, requirePermission(PERMISSIONS.creditNotesCreate), createCreditNoteRequest(deps));
  r.get("/transactions/:sourceTransactionId", requireActiveIntegration, requirePermission(PERMISSIONS.invoicesRead), getTransaction(deps));
  r.get("/invoices/:invoiceId/document", requireActiveIntegration, requirePermission(PERMISSIONS.invoicesRead), getInvoiceDocument(deps));
  return r;
}
