import type { RequestHandler } from "express";
import { parseSignedJson, requireIdempotencyKey } from "../../api/middleware/validation.middleware";
import { AppError } from "../../shared/errors/app.error";
import type { ApiDeps } from "../../shared/types/deps";
import { creditNoteRequestSchema, invoiceRequestSchema } from "../../shared/validators/invoice-request.schema";
import { acceptEvent, getTransactionStatus } from "./event.service";
import { acceptedResponse } from "./event.types";

/** POST /api/v1/integrations/invoices -> 202 once the event and outbox row are committed. */
export const createInvoiceRequest =
  (deps: ApiDeps): RequestHandler =>
  async (req, res) => {
    const idempotencyKey = requireIdempotencyKey(req);
    const body = parseSignedJson(req, invoiceRequestSchema);
    const accepted = await acceptEvent(deps.db, {
      integrationId: req.integration!.integrationId,
      type: "INVOICE_REQUEST",
      idempotencyKey,
      sourceTransactionId: body.source_transaction_id,
      payload: body,
      requestId: req.requestId,
    });
    req.log?.info({ eventId: accepted.eventId, created: accepted.created, integration: req.integration!.code }, "invoice request accepted");
    res.status(202).json(acceptedResponse(accepted.eventId));
  };

/** POST /api/v1/integrations/credit-notes (ASSUMED contract, decision B-05). */
export const createCreditNoteRequest =
  (deps: ApiDeps): RequestHandler =>
  async (req, res) => {
    const idempotencyKey = requireIdempotencyKey(req);
    const body = parseSignedJson(req, creditNoteRequestSchema);
    const accepted = await acceptEvent(deps.db, {
      integrationId: req.integration!.integrationId,
      type: "CREDIT_NOTE_REQUEST",
      idempotencyKey,
      sourceTransactionId: body.source_refund_id,
      payload: body,
      requestId: req.requestId,
    });
    req.log?.info({ eventId: accepted.eventId, created: accepted.created, integration: req.integration!.code }, "credit note request accepted");
    res.status(202).json(acceptedResponse(accepted.eventId));
  };

/** GET /api/v1/integrations/transactions/:sourceTransactionId */
export const getTransaction =
  (deps: ApiDeps): RequestHandler =>
  async (req, res) => {
    const id = req.params["sourceTransactionId"];
    if (typeof id !== "string" || !/^[A-Za-z0-9_.:\-]{1,100}$/.test(id)) throw new AppError("NOT_FOUND", "Not found");
    res.json(await getTransactionStatus(deps.db, req.integration!.integrationId, id));
  };
