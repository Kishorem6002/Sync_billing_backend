/**
 * Verbatim logic of @efiq/sync-billing-client (app integration guide §1): signRequest and
 * verifyCallback. Tests use it to prove the server accepts exactly what apps send.
 */
import crypto from "node:crypto";

function sha256Hex(s: string) {
  return crypto.createHash("sha256").update(s, "utf8").digest("hex");
}

export function clientSignRequest(
  cfg: { keyId: string; secret: string },
  method: string,
  pathWithQuery: string,
  rawBody: string,
  opts: { timestamp?: string; nonce?: string } = {},
) {
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000).toString();
  const nonce = opts.nonce ?? crypto.randomUUID();
  const canonical = [method.toUpperCase(), pathWithQuery, timestamp, nonce, sha256Hex(rawBody)].join("\n");
  const signature = crypto.createHmac("sha256", cfg.secret).update(canonical, "utf8").digest("hex");
  return { "X-API-Key-ID": cfg.keyId, "X-Timestamp": timestamp, "X-Nonce": nonce, "X-Signature": signature };
}

export function clientVerifyCallback(webhookSecret: string, rawBody: string, timestamp: string | undefined, signature: string | undefined) {
  if (!timestamp || !signature) return null;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return null;
  const expected = crypto.createHmac("sha256", webhookSecret).update(`${timestamp}\n${rawBody}`, "utf8").digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(signature, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return JSON.parse(rawBody) as { event_id: string; event: string; data: Record<string, unknown> };
}
