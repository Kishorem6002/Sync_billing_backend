import { createHmac, randomUUID } from "node:crypto";
import { adminAuthConfig, type AdminAuthConfig } from "../../src/modules/auth/token.service";
import type { Env } from "../../src/shared/config/env";

export const authConfig = (env: Env): AdminAuthConfig => adminAuthConfig(env);

const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

/** Builds a JWT with an arbitrary header/payload, HMAC-SHA256-signed with `key` (or unsigned). */
export function rawJwt(header: Record<string, unknown>, payload: Record<string, unknown>, key: Buffer | null): string {
  const input = `${b64(header)}.${b64(payload)}`;
  const sig = key ? createHmac("sha256", key).update(input).digest("base64url") : "";
  return `${input}.${sig}`;
}

export function accessClaims(cfg: AdminAuthConfig, sub: string, fam: string, over: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return { sub, iss: cfg.issuer, aud: cfg.audience, iat: now, exp: now + 900, jti: randomUUID(), role: "ADMIN", fam, token_use: "access", ...over };
}

/** A well-formed access token (override claims/header/key to build invalid ones). */
export function mintAccess(
  cfg: AdminAuthConfig,
  sub: string,
  fam: string,
  opts: { claims?: Record<string, unknown>; header?: Record<string, unknown>; key?: Buffer | null; drop?: string[] } = {},
) {
  const payload: Record<string, unknown> = accessClaims(cfg, sub, fam, opts.claims);
  for (const k of opts.drop ?? []) delete payload[k];
  return rawJwt(opts.header ?? { alg: "HS256", typ: "JWT" }, payload, opts.key === undefined ? cfg.accessKey : opts.key);
}

export interface ParsedCookie {
  value: string;
  attrs: string;
}

/** Parses Set-Cookie response headers into name -> { value, raw attribute string }. */
export function setCookies(headers: Record<string, unknown>): Record<string, ParsedCookie> {
  const raw = headers["set-cookie"];
  const list = Array.isArray(raw) ? (raw as string[]) : raw ? [String(raw)] : [];
  const out: Record<string, ParsedCookie> = {};
  for (const line of list) {
    const [pair, ...rest] = line.split(";");
    const eq = pair!.indexOf("=");
    out[pair!.slice(0, eq).trim()] = { value: decodeURIComponent(pair!.slice(eq + 1)), attrs: rest.join(";") };
  }
  return out;
}

export const cookieHeader = (cookies: Record<string, string>) =>
  Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("; ");
