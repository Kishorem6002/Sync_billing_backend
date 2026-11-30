import type { Request } from "express";

const MAX_COOKIE_HEADER = 8192;

/**
 * Reads one cookie from the Cookie header without a cookie-parser dependency. Returns undefined
 * for a missing, oversized, duplicated or undecodable value (fail closed: an ambiguous cookie is
 * treated as absent).
 */
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header || header.length > MAX_COOKIE_HEADER) return undefined;
  let found: string | undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1 || part.slice(0, eq).trim() !== name) continue;
    if (found !== undefined) return undefined;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    try {
      found = decodeURIComponent(value);
    } catch {
      return undefined;
    }
  }
  return found || undefined;
}
