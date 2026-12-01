import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import type { Db } from "../../infrastructure/database/prisma";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { CALLBACK_MAX_RESPONSE_BYTES, CALLBACK_TIMEOUT_MS } from "../../shared/config/constants";
import type { SecretCipher } from "../../shared/security/encryption";
import { callbackBody, callbackHeaders } from "./callback-signature.service";
import { loadCallbackForDelivery, recordAttempt } from "./callback.repository";
import { assertCallbackUrl, isAddressAllowed, type CallbackUrlPolicy } from "./callback-url.guard";

export interface CallbackDeps {
  db: Db;
  cipher: SecretCipher;
  policy: CallbackUrlPolicy;
  /** Injectable for tests. */
  send?: (url: URL, body: string, headers: Record<string, string>) => Promise<number>;
}

export type DeliveryOutcome = "DELIVERED" | "RETRY" | "FAILED" | "SKIPPED";

/** DNS lookup that refuses disallowed addresses at connect time (defeats DNS rebinding). */
function guardedLookup(policy: CallbackUrlPolicy): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses: LookupAddress[]) => {
      if (err) return callback(err, "", 0);
      const bad = addresses.find((a) => !isAddressAllowed(hostname, a.address, policy));
      if (bad || addresses.length === 0) {
        return callback(Object.assign(new Error("Callback address not allowed"), { code: "EADDRNOTALLOWED" }), "", 0);
      }
      if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

/** POST without following redirects; response body is drained up to a small cap. */
export function postJson(url: URL, body: string, headers: Record<string, string>, policy: CallbackUrlPolicy): Promise<number> {
  const mod = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      url,
      {
        method: "POST",
        headers: { ...headers, "Content-Length": Buffer.byteLength(body).toString() },
        timeout: CALLBACK_TIMEOUT_MS,
        lookup: guardedLookup(policy),
        agent: false,
      },
      (res) => {
        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > CALLBACK_MAX_RESPONSE_BYTES) res.destroy();
        });
        res.on("close", () => resolve(res.statusCode ?? 0));
        res.on("error", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("timeout", () => req.destroy(new Error("Callback timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * One delivery attempt. Never touches invoices: a failing callback can only be retried,
 * never cause re-issue. `isFinalAttempt` turns a retryable failure into FAILED.
 */
export async function deliverCallback(deps: CallbackDeps, callbackId: string, isFinalAttempt: boolean): Promise<DeliveryOutcome> {
  const cb = await loadCallbackForDelivery(deps.db, callbackId);
  if (!cb || cb.status !== "PENDING") return "SKIPPED";

  const started = Date.now();
  const attemptNo = cb.attempts + 1;
  const rawUrl = cb.integration.callbackUrl;
  if (!rawUrl) {
    await recordAttempt(deps.db, cb.id, { attemptNo, url: "", statusCode: null, error: "NO_CALLBACK_URL", durationMs: 0 }, { status: "FAILED" });
    return "FAILED";
  }

  let url: URL;
  try {
    url = assertCallbackUrl(rawUrl, deps.policy);
  } catch (e) {
    await recordAttempt(
      deps.db,
      cb.id,
      { attemptNo, url: rawUrl, statusCode: null, error: `URL_REJECTED: ${(e as Error).message}`, durationMs: 0 },
      { status: "FAILED" },
    );
    return "FAILED";
  }

  const body = callbackBody(cb);
  const headers = callbackHeaders(deps.cipher.decrypt(cb.integration.webhookSecretEnc), body, cb.eventId);
  let statusCode: number | null = null;
  let error: string | null = null;
  try {
    statusCode = await (deps.send ?? ((u, b, h) => postJson(u, b, h, deps.policy)))(url, body, headers);
    if (statusCode < 200 || statusCode >= 300) error = `HTTP_${statusCode}`;
  } catch (e) {
    error = ((e as NodeJS.ErrnoException).code ?? (e as Error).message).slice(0, 200);
  }

  const delivered = error === null;
  const status = delivered ? "DELIVERED" : isFinalAttempt ? "FAILED" : "PENDING";
  const durationMs = Date.now() - started;
  metrics.observe("callback_latency_ms", durationMs, { outcome: delivered ? "2xx" : statusCode ? `${Math.floor(statusCode / 100)}xx` : "network" });
  const moved = await recordAttempt(deps.db, cb.id, { attemptNo, url: url.toString(), statusCode, error, durationMs }, { status });
  const outcome: DeliveryOutcome = delivered ? "DELIVERED" : isFinalAttempt ? "FAILED" : "RETRY";
  metrics.inc("callback_attempts_total", { outcome });
  // Another delivery of the same callback finished first (overlapping jobs): nothing left to do.
  if (!moved) return "SKIPPED";
  return outcome;
}
