import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Minimal, centralised JWT (JWS compact) signing and verification for admin authentication.
 *
 * Deliberately narrow:
 *  - exactly one algorithm, HS256; the header must be {"alg":"HS256","typ":"JWT"} (typ optional),
 *    and any other header parameter (kid, jku, x5u, crit, ...) is rejected, so "alg":"none",
 *    RS256/HS512 and key-confusion tricks cannot be used;
 *  - the signature is checked in constant time before any claim is read;
 *  - iss and aud must match exactly, exp/iat are required integers, sub and jti are required.
 *
 * No third-party dependency: node:crypto only (the project avoids optional native/ESM-only deps).
 */

export const JWT_ALGORITHM = "HS256" as const;
const ENCODED_HEADER = Buffer.from(JSON.stringify({ alg: JWT_ALGORITHM, typ: "JWT" })).toString("base64url");
const B64URL = /^[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 4096;
/** Tolerance for clocks that are slightly ahead when checking iat (never applied to exp). */
const IAT_FUTURE_TOLERANCE_SECONDS = 30;

export type JwtFailure = "malformed" | "algorithm" | "signature" | "expired" | "claims" | "issuer" | "audience";

/** Verification error. The reason is for logs/tests only; clients always get a generic 401. */
export class JwtError extends Error {
  constructor(readonly reason: JwtFailure) {
    super(`JWT rejected: ${reason}`);
    this.name = "JwtError";
  }
}

export interface JwtRegisteredClaims {
  sub: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface JwtVerifyOptions {
  key: Buffer;
  issuer: string;
  audience: string;
  nowSeconds?: number;
  /** Only for identifying a token to revoke it (logout). Signature, iss and aud are still enforced. */
  allowExpired?: boolean;
}

const hmac = (key: Buffer, input: string) => createHmac("sha256", key).update(input).digest();

export function signJwt<T extends JwtRegisteredClaims>(claims: T, key: Buffer): string {
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const input = `${ENCODED_HEADER}.${body}`;
  return `${input}.${hmac(key, input).toString("base64url")}`;
}

function decodeJsonObject(segment: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    throw new JwtError("malformed");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new JwtError("malformed");
  return value as Record<string, unknown>;
}

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256;
const isIntSeconds = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

export function verifyJwt(token: unknown, opts: JwtVerifyOptions): JwtRegisteredClaims & Record<string, unknown> {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) throw new JwtError("malformed");
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) throw new JwtError("malformed");
  const [h, p, s] = parts as [string, string, string];

  const header = decodeJsonObject(h);
  if (header["alg"] !== JWT_ALGORITHM) throw new JwtError("algorithm");
  if (Object.keys(header).some((k) => k !== "alg" && k !== "typ")) throw new JwtError("algorithm");
  if (header["typ"] !== undefined && header["typ"] !== "JWT") throw new JwtError("malformed");

  const expected = hmac(opts.key, `${h}.${p}`);
  const given = Buffer.from(s, "base64url");
  // Length check first (timingSafeEqual requires equal lengths); reject non-canonical encodings.
  if (given.length !== expected.length || given.toString("base64url") !== s || !timingSafeEqual(given, expected)) {
    throw new JwtError("signature");
  }

  const claims = decodeJsonObject(p);
  if (!isNonEmptyString(claims["sub"]) || !isNonEmptyString(claims["jti"]) || !isNonEmptyString(claims["iss"]) || typeof claims["aud"] !== "string") {
    throw new JwtError("claims");
  }
  if (!isIntSeconds(claims["iat"]) || !isIntSeconds(claims["exp"]) || claims["exp"] <= claims["iat"]) throw new JwtError("claims");
  if (claims["iss"] !== opts.issuer) throw new JwtError("issuer");
  if (claims["aud"] !== opts.audience) throw new JwtError("audience");

  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (claims["iat"] > now + IAT_FUTURE_TOLERANCE_SECONDS) throw new JwtError("claims");
  if (claims["nbf"] !== undefined && (!isIntSeconds(claims["nbf"]) || claims["nbf"] > now + IAT_FUTURE_TOLERANCE_SECONDS)) throw new JwtError("claims");
  if (!opts.allowExpired && now >= claims["exp"]) throw new JwtError("expired");

  return claims as JwtRegisteredClaims & Record<string, unknown>;
}
