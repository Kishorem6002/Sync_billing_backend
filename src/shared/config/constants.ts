/** India business timezone. IST has no DST, so a fixed +05:30 offset is exact. */
export const IST_OFFSET_MINUTES = 330;

export const HEADERS = {
  keyId: "x-api-key-id",
  timestamp: "x-timestamp",
  nonce: "x-nonce",
  signature: "x-signature",
  idempotencyKey: "idempotency-key",
  requestId: "x-request-id",
  csrf: "x-csrf-token",
} as const;

/** Request signatures are valid for ±5 minutes (design record). */
export const SIGNATURE_MAX_SKEW_SECONDS = 300;
/** Nonces are remembered for longer than the full accepted window (2 × skew). */
export const NONCE_TTL_SECONDS = 2 * SIGNATURE_MAX_SKEW_SECONDS + 60;

export const INTEGRATION_BODY_LIMIT = "256kb";
export const ADMIN_BODY_LIMIT = "1mb";

export const PERMISSIONS = {
  invoicesCreate: "invoices:create",
  invoicesRead: "invoices:read",
  creditNotesCreate: "credit_notes:create",
} as const;
export const ALL_PERMISSIONS: readonly string[] = Object.values(PERMISSIONS);

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:\-]{8,128}$/;
export const INTEGRATION_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,31}$/;

/** GST state codes (01–38 and 97 "Other Territory"). */
export const GST_STATE_CODES: ReadonlySet<string> = new Set([...Array.from({ length: 38 }, (_, i) => String(i + 1).padStart(2, "0")), "97"]);

export const PAGE_SIZE_DEFAULT = 50;
export const PAGE_SIZE_MAX = 200;

/** Callback retry policy: attempts and base delay for exponential backoff with jitter. */
export const CALLBACK_MAX_ATTEMPTS = 10;
export const CALLBACK_BACKOFF_BASE_MS = 30_000;
export const CALLBACK_TIMEOUT_MS = 10_000;
export const CALLBACK_MAX_RESPONSE_BYTES = 16 * 1024;

export const OUTBOX_LEASE_SECONDS = 60;
export const OUTBOX_BATCH_SIZE = 100;

/**
 * Integration API, per client IP per minute: requests that fail authentication (unknown key, bad
 * signature, malformed or missing headers). Authenticated requests are refunded as soon as the
 * HMAC verifies, so they only occupy a slot while being verified. Bounds unauthenticated
 * API-key lookups and HMAC work to 5/s per IP while leaving wide headroom for concurrent
 * legitimate requests in verification.
 */
export const INTEGRATION_PREAUTH_FAILURES_PER_MIN = 300;

export const ADMIN_LOGIN_MAX_FAILURES = 10;
export const ADMIN_LOCKOUT_MINUTES = 15;
