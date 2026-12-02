/** Stable machine-readable error codes returned as { error: { code, message } }. */
export const ErrorCodes = {
  VALIDATION_FAILED: { status: 422, retryable: false },
  MALFORMED_REQUEST: { status: 400, retryable: false },
  UNAUTHENTICATED: { status: 401, retryable: false },
  SIGNATURE_INVALID: { status: 401, retryable: false },
  TIMESTAMP_OUT_OF_RANGE: { status: 401, retryable: false },
  NONCE_REUSED: { status: 401, retryable: false },
  FORBIDDEN: { status: 403, retryable: false },
  CSRF_INVALID: { status: 403, retryable: false },
  NOT_FOUND: { status: 404, retryable: false },
  IDEMPOTENCY_KEY_REUSED: { status: 409, retryable: false },
  DUPLICATE_TRANSACTION: { status: 409, retryable: false },
  CONFLICT: { status: 409, retryable: false },
  DOCUMENT_NOT_READY: { status: 409, retryable: false },
  RESERVATION_OVERLAP: { status: 409, retryable: false },
  RESERVATION_NOT_FUTURE: { status: 422, retryable: false },
  PRODUCT_NOT_CONFIGURED: { status: 422, retryable: false },
  SUPPLIER_NOT_CONFIGURED: { status: 422, retryable: false },
  UNSUPPORTED_SUPPLY: { status: 422, retryable: false },
  /** Billing state missing, unknown, or inconsistent with its state code: GST type cannot be decided. */
  PLACE_OF_SUPPLY_INVALID: { status: 422, retryable: false },
  GSTIN_INVALID: { status: 422, retryable: false },
  AMOUNT_MISMATCH: { status: 422, retryable: false },
  CREDIT_EXCEEDS_INVOICE: { status: 422, retryable: false },
  INVOICE_CANCELLED: { status: 422, retryable: false },
  SERIES_EXHAUSTED: { status: 422, retryable: false },
  NO_RESERVED_NUMBER: { status: 422, retryable: false },
  ACCOUNT_LOCKED: { status: 423, retryable: false },
  RATE_LIMITED: { status: 429, retryable: true },
  DEPENDENCY_UNAVAILABLE: { status: 503, retryable: true },
  /** Load shedding (bounded work queue full). Expected under bursts; clients retry after Retry-After. */
  SERVER_BUSY: { status: 503, retryable: true },
  /** A document series cannot be opened because its prefix already belongs to another series. */
  SERIES_CONFLICT: { status: 409, retryable: false },
  /** Every stream of a series stayed locked by other issuers across bounded attempts; retried. */
  SERIES_BUSY: { status: 503, retryable: true },
  INTERNAL: { status: 500, retryable: true },
} as const;

export type ErrorCode = keyof typeof ErrorCodes;
