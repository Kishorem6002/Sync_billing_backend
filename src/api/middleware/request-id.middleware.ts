import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { HEADERS } from "../../shared/config/constants";

const SAFE_ID = /^[A-Za-z0-9._\-]{8,64}$/;

/** Accepts a well-formed inbound X-Request-Id (for cross-service correlation), else generates one. */
export const requestId: RequestHandler = (req, res, next) => {
  const inbound = req.header(HEADERS.requestId);
  req.requestId = inbound && SAFE_ID.test(inbound) ? inbound : randomUUID();
  res.setHeader("X-Request-Id", req.requestId);
  next();
};
