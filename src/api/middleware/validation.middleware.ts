import type { Request } from "express";
import type { z } from "zod";
import { HEADERS, IDEMPOTENCY_KEY_PATTERN } from "../../shared/config/constants";
import { AppError } from "../../shared/errors/app.error";
import { parseOrThrow } from "../../shared/validators/zod-error";

/** Parses the raw (signed) body of an integration request as JSON and validates it. */
export function parseSignedJson<S extends z.ZodType>(req: Request, schema: S): z.infer<S> {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const type = req.header("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/json")) throw new AppError("MALFORMED_REQUEST", "Content-Type must be application/json");
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new AppError("MALFORMED_REQUEST", "Body is not valid JSON");
  }
  return parseOrThrow(schema, value);
}

/**
 * Parses an already-JSON-parsed body (admin routes). express.json() only parses
 * `Content-Type: application/json`; any other body type leaves req.body undefined, which
 * would otherwise surface as confusing "expected string, received undefined" field errors.
 */
export function parseBody<S extends z.ZodType>(req: Request, schema: S): z.infer<S> {
  const sentBody = req.headers["transfer-encoding"] !== undefined || (req.headers["content-length"] ?? "0") !== "0";
  if (req.body === undefined && sentBody) throw new AppError("MALFORMED_REQUEST", "Content-Type must be application/json");
  return parseOrThrow(schema, req.body ?? {});
}

export const parseQuery = <S extends z.ZodType>(req: Request, schema: S): z.infer<S> => parseOrThrow(schema, req.query);

export function requireIdempotencyKey(req: Request): string {
  const key = req.header(HEADERS.idempotencyKey);
  if (!key || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new AppError("MALFORMED_REQUEST", "Idempotency-Key header is required (8-128 chars of A-Z a-z 0-9 _ . : -)");
  }
  return key;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function uuidParam(req: Request, name: string): string {
  const v = req.params[name];
  if (typeof v !== "string" || !UUID_RE.test(v)) throw new AppError("NOT_FOUND", "Not found");
  return v.toLowerCase();
}
