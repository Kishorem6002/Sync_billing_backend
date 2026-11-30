import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Canonical request string, identical to @efiq/sync-billing-client:
 *   METHOD \n PATH?QUERY \n TIMESTAMP \n NONCE \n hex(SHA256(raw body bytes))
 * The path is the exact request target as sent (no re-encoding or normalisation).
 */
export function canonicalRequest(method: string, pathWithQuery: string, timestamp: string, nonce: string, rawBody: Buffer): string {
  return [method.toUpperCase(), pathWithQuery, timestamp, nonce, sha256Hex(rawBody)].join("\n");
}

export function hmacHex(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message, "utf8").digest("hex");
}

/** Constant-time comparison of two lowercase hex digests. False on any malformed input. */
export function safeEqualHex(expectedHex: string, providedHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;
  const a = Buffer.from(expectedHex, "hex");
  const b = Buffer.from(providedHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Callback signature, verified by apps as hex(HMAC(webhookSecret, ts + "\n" + rawBody)). */
export function signCallback(webhookSecret: string, timestamp: string, rawBody: string): string {
  return hmacHex(webhookSecret, `${timestamp}\n${rawBody}`);
}
