import type { RequestHandler } from "express";
import { uuidParam } from "../../api/middleware/validation.middleware";
import type { ApiDeps } from "../../shared/types/deps";
import { documentUrlForIntegration } from "../pdf/pdf.service";

/** GET /api/v1/integrations/invoices/:invoiceId/document -> fresh short-lived link to the integration's own invoice. */
export const getInvoiceDocument =
  (deps: ApiDeps): RequestHandler =>
  async (req, res) => {
    const result = await documentUrlForIntegration(
      { db: deps.db, storage: deps.storage, ttlSeconds: deps.env.DOCUMENT_URL_TTL_SECONDS },
      req.integration!.integrationId,
      uuidParam(req, "invoiceId"),
    );
    res.json(result);
  };
