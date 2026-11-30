import type { RequestHandler } from "express";
import { HEADERS } from "../../shared/config/constants";
import { verifySignedRequest } from "../../modules/integrations/integration.service";
import type { ApiDeps } from "../../shared/types/deps";

/**
 * Integration authentication (API key ID + HMAC-SHA256 over the exact raw body bytes).
 * Must run after express.raw(), so req.body is the untouched Buffer.
 */
export function hmacAuthentication(deps: Pick<ApiDeps, "db" | "cipher" | "kv">): RequestHandler {
  return (req, _res, next) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    verifySignedRequest(deps, {
      keyId: req.header(HEADERS.keyId),
      timestamp: req.header(HEADERS.timestamp),
      nonce: req.header(HEADERS.nonce),
      signature: req.header(HEADERS.signature),
      method: req.method,
      // originalUrl is the request target exactly as sent (path + query), as the client signed it.
      pathWithQuery: req.originalUrl,
      rawBody,
    }).then((identity) => {
      req.integration = identity;
      next();
    }, next);
  };
}
