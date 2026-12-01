import { randomBytes, randomInt } from "node:crypto";

const ALPHANUM = "abcdefghijkmnopqrstuvwxyz23456789"; // no 0/1/l to avoid misreading

/**
 * Each character is drawn uniformly from ALPHANUM. randomInt() uses rejection sampling; the
 * previous `byte % 33` made the first 25 characters 8/7 as likely as the last 8 (256 % 33 = 25).
 */
function randomToken(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += ALPHANUM[randomInt(ALPHANUM.length)];
  return out;
}

/** Public key ID, e.g. "efiq_ats_prod_7f3k9q". Not secret, but unguessable. */
export function generateKeyId(integrationCode: string, appEnv: string): string {
  const env = appEnv === "production" ? "prod" : appEnv === "staging" ? "stg" : "dev";
  return `${integrationCode.toLowerCase()}_${env}_${randomToken(10)}`;
}

/** 256-bit secrets, prefixed so leaked values are recognisable in secret scanners. */
export const generateApiSecret = () => `sk_${randomBytes(32).toString("base64url")}`;
export const generateWebhookSecret = () => `whsec_${randomBytes(32).toString("base64url")}`;

/** Masks a secret for display, keeping only the last 4 characters. */
export const maskSecret = (s: string) => `${s.slice(0, s.indexOf("_") + 1)}••••${s.slice(-4)}`;
