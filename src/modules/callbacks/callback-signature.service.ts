import { signCallback } from "../../shared/security/hmac";

/** Exact body sent to the app. Deterministic, so every retry carries identical bytes. */
export function callbackBody(cb: { eventId: string; eventName: string; createdAt: Date; payload: unknown }): string {
  return JSON.stringify({ event_id: cb.eventId, event: cb.eventName, created_at: cb.createdAt.toISOString(), data: cb.payload });
}

/** Headers verified by @efiq/sync-billing-client verifyCallback(raw, X-Timestamp, X-Signature). */
export function callbackHeaders(webhookSecret: string, body: string, eventId: string, nowMs = Date.now()): Record<string, string> {
  const timestamp = Math.floor(nowMs / 1000).toString();
  return {
    "Content-Type": "application/json",
    "User-Agent": "EFIQ-Sync-Billing/1",
    "X-Event-Id": eventId,
    "X-Timestamp": timestamp,
    "X-Signature": signCallback(webhookSecret, timestamp, body),
  };
}
