import type { ErrorRequestHandler, RequestHandler } from "express";
import { z } from "zod";
import type { Logger } from "../../infrastructure/monitoring/logger";
import { captureError } from "../../infrastructure/monitoring/sentry";
import { isAppError } from "../../shared/errors/app.error";
import { toValidationError } from "../../shared/validators/zod-error";

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: { code: "NOT_FOUND", message: "Not found" } });
};

/** Maps errors to { error: { code, message, details? } }. Unexpected errors never leak internals. */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    let e = err;
    if (e instanceof z.ZodError) e = toValidationError(e);

    if (isAppError(e)) {
      if (e.code === "SERVER_BUSY") {
        // Load shedding is expected behaviour, not a fault: no Sentry event.
        logger.warn({ requestId: req.requestId, code: e.code }, "request shed (server busy)");
        res.setHeader("Retry-After", "2");
        res.status(e.status).json({ error: { code: e.code, message: e.message } });
        return;
      }
      if (e.status >= 500) {
        logger.error({ requestId: req.requestId, code: e.code, err: e.message }, "request failed");
        captureError(e, { requestId: req.requestId, code: e.code });
      }
      if (e.code === "DEPENDENCY_UNAVAILABLE") res.setHeader("Retry-After", "5");
      res.status(e.status).json({ error: { code: e.code, message: e.message, ...(e.details !== undefined && { details: e.details }) } });
      return;
    }

    // body-parser errors
    const type = (e as { type?: string }).type;
    if (type === "entity.too.large") {
      res.status(413).json({ error: { code: "MALFORMED_REQUEST", message: "Request body too large" } });
      return;
    }
    if (type === "entity.parse.failed" || type === "encoding.unsupported" || type === "charset.unsupported") {
      res.status(400).json({ error: { code: "MALFORMED_REQUEST", message: "Malformed request body" } });
      return;
    }

    logger.error({ requestId: req.requestId, err: e }, "unhandled error");
    captureError(e, { requestId: req.requestId });
    res.status(500).json({ error: { code: "INTERNAL", message: "Internal error", requestId: req.requestId } });
  };
}
