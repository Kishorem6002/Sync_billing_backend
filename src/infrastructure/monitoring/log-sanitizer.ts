import pino from "pino";

/**
 * Defence-in-depth scrubbing of everything passed to the logger as structured data (including
 * nested objects and error metadata). Call sites must still never log secrets, request/response
 * bodies or customer billing data; this catches what slips through, e.g. an unexpected error
 * whose enumerable properties carry a request config or credentials.
 */

export const REDACTED = "[redacted]";
const MAX_DEPTH = 8;
const MAX_ARRAY_ITEMS = 100;

/** Keys whose values are credentials or personal contact data, at any depth (case-insensitive). */
const SENSITIVE_KEY =
  /passw(or)?d|passphrase|^pass$|^pwd$|secret|token|authorization|cookie|api[-_]?key|credential|signature|private[-_]?key|access[-_]?key|session[-_]?id|jwt|(^|_)dsn$|^(email|phone|database_?url|redis_?url)$/i;

/** Credentials recognisable inside free text (error messages, stacks, URLs). */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // JSON Web Tokens (admin access/refresh tokens).
  [/\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g, REDACTED],
  // HTTP Authorization schemes.
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // Sync Billing integration API secrets and webhook signing secrets (see shared/security/secrets.ts).
  [/\b(sk|whsec)_[\w-]{16,}/g, `$1_${REDACTED}`],
  // AWS access key IDs (long-term AKIA, STS temporary ASIA).
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED],
  // SigV4 presigned-URL / STS query parameters.
  [/(X-Amz-(?:Security-Token|Signature|Credential)=)[^&\s"']+/gi, `$1${REDACTED}`],
  // user:password@ in connection strings (postgresql://, redis://, ...).
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^:@/\s]*:)[^@/\s]+@/gi, `$1${REDACTED}@`],
  // key=value / "key": "value" pairs with a sensitive key name.
  [/\b([\w-]*(?:password|passwd|secret|token|api[-_]?key|access[-_]?key)[\w-]*)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, `$1$2${REDACTED}`],
];

export function scrubString(s: string): string {
  let out = s;
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out;
}

/** Prototype of pino's serialized errors (nested errors inside an error are serialized with it too). */
const SERIALIZED_ERROR_PROTO = Object.getPrototypeOf(pino.stdSerializers.err(new Error("probe")));

/** Plain data we can walk; class instances (http req/res, Buffer, Date, ...) are not. */
const isWalkable = (v: object) => {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null || proto === SERIALIZED_ERROR_PROTO;
};

function sanitizeEntries(entries: [string, unknown][], depth: number, path: object[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) out[k] = SENSITIVE_KEY.test(k) ? REDACTED : sanitize(v, depth + 1, path);
  return out;
}

function sanitize(value: unknown, depth: number, path: object[]): unknown {
  if (typeof value === "string") return scrubString(value);
  if (value === null || typeof value !== "object") return value;
  if (path.includes(value)) return "[circular]";
  if (depth >= MAX_DEPTH) return "[truncated]";

  // Errors: pino's standard serialisation (type, message with causes, stack, enumerable
  // properties such as AWS $metadata or a client's request config), then scrubbed.
  if (value instanceof Error) {
    path.push(value);
    const out = sanitizeEntries(Object.entries(pino.stdSerializers.err(value)), depth, path);
    path.pop();
    return out;
  }
  if (Array.isArray(value)) {
    path.push(value);
    const out = value.slice(0, MAX_ARRAY_ITEMS).map((v) => sanitize(v, depth + 1, path));
    if (value.length > MAX_ARRAY_ITEMS) out.push(`[${value.length - MAX_ARRAY_ITEMS} more]`);
    path.pop();
    return out;
  }
  // Class instances (http req/res, Buffer, Date, ...) are left to their pino serializers.
  if (!isWalkable(value)) return value;

  path.push(value);
  const out = sanitizeEntries(Object.entries(value), depth, path);
  path.pop();
  return out;
}

/** Returns a scrubbed copy of a log record; the input is never mutated. */
export function sanitizeForLog<T>(value: T): T {
  return sanitize(value, 0, []) as T;
}
