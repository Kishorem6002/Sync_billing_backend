import "dotenv/config";
import { z } from "zod";

const bool = (def: boolean) =>
  z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((v) => (v === undefined ? def : v === "true" || v === "1"));

const base64Key32 = z.string().refine((v) => {
  try {
    return Buffer.from(v, "base64").length === 32;
  } catch {
    return false;
  }
}, "must be 32 bytes, base64-encoded");

/** HMAC-SHA256 signing secret: at least 32 random bytes, base64/base64url. No fallback values. */
const jwtSecret = z.string().refine((v) => {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) return false;
  const key = Buffer.from(v, "base64");
  // Rejects short keys and obviously non-random ones (e.g. one repeated character).
  return key.length >= 32 && new Set(key).size >= 16;
}, "must be at least 32 random bytes, base64-encoded");

/**
 * An exact browser origin (scheme://host[:port]) with no path, query, fragment, trailing slash
 * or wildcard. The admin router compares the request's Origin header to this string exactly
 * and CORS echoes it verbatim, so anything else can never match a real browser Origin.
 */
const exactOrigin = z.string().refine((v) => {
  try {
    const u = new URL(v);
    // WHATWG URL accepts "*" in a hostname, so the host characters are checked explicitly.
    const hostOk = /^[a-z0-9.-]+$/.test(u.hostname) || /^\[[0-9a-f:.]+\]$/.test(u.hostname);
    return (u.protocol === "https:" || u.protocol === "http:") && u.origin === v && hostOk;
  } catch {
    return false;
  }
}, "must be an exact origin such as https://billing-admin.efiqone.com (no path, no trailing slash, no wildcard)");

/**
 * Multi-tenant hosting domains on the Public Suffix List: two sites under one of these are
 * different "sites" for SameSite purposes (e.g. a Netlify preview and billing.efiqone.com).
 */
const SHARED_HOSTING_SUFFIXES = [
  "netlify.app",
  "vercel.app",
  "railway.app",
  "up.railway.app",
  "herokuapp.com",
  "github.io",
  "pages.dev",
  "onrender.com",
  "web.app",
  "firebaseapp.com",
  "azurewebsites.net",
  "cloudfront.net",
  "amazonaws.com",
];

/**
 * Registrable domain ("site") of a hostname, approximating the Public Suffix List: last two
 * labels, or three under a two-level ccTLD (co.in, co.uk, ...), or one label more than a
 * shared-hosting suffix. Undefined for IPs, single-label hosts and bare public suffixes.
 */
export function registrableDomain(host: string): string | undefined {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9.-]+$/.test(h) || /^\d+(\.\d+){3}$/.test(h)) return undefined;
  const labels = h.split(".");
  const shared = SHARED_HOSTING_SUFFIXES.filter((s) => h === s || h.endsWith(`.${s}`)).sort((a, b) => b.length - a.length)[0];
  let n = 2;
  if (shared) n = shared.split(".").length + 1;
  else if (labels.length >= 3 && labels.at(-1)!.length === 2 && ["co", "com", "net", "org", "gov", "ac", "edu"].includes(labels.at(-2)!)) n = 3;
  return labels.length >= n ? labels.slice(-n).join(".") : undefined;
}

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    APP_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

    DATABASE_URL: z.string().min(1),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    REDIS_URL: z.string().min(1),

    // "<BRAND>/<FY>/" + up to 6 digits must fit CGST Rule 46(b)'s 16 characters: brand <= 4.
    INVOICE_SERIES_PREFIX: z.string().regex(/^[A-Z0-9]{1,4}$/),
    CREDIT_NOTE_SERIES_PREFIX: z
      .string()
      .regex(/^[A-Z0-9]{1,4}$/)
      .default("CN"),
    /**
     * Issue app invoices from every ACTIVE operator-configured stream of the FY (disjoint ranges of
     * one visible prefix). Off by default, pending business/legal approval; with it off only the
     * default stream is used even if other streams exist.
     */
    INVOICE_MULTI_SERIES_ENABLED: bool(false),

    PUBLIC_HOST: z.string().min(1),
    INTEGRATION_PUBLIC_ACCESS: bool(false),
    ENFORCE_HOST_ROUTING: bool(true),
    /** The admin portal's exact origin. The only Origin accepted by /api/admin (CORS and Origin checks). */
    CORS_ORIGIN: exactOrigin,

    INTEGRATION_SECRET_KEY: base64Key32,
    // Admin portal JWT authentication (access + refresh tokens in HttpOnly cookies).
    JWT_ACCESS_SECRET: jwtSecret,
    JWT_REFRESH_SECRET: jwtSecret,
    /** Seconds. Access tokens live at most 15 minutes. */
    JWT_ACCESS_TTL: z.coerce.number().int().min(60).max(900).default(900),
    /** Seconds. Absolute lifetime of a login (refresh-token family); default 7 days. */
    JWT_REFRESH_TTL: z.coerce
      .number()
      .int()
      .min(3600)
      .max(30 * 86_400)
      .default(7 * 86_400),
    /**
     * Seconds. Concurrency grace for refresh-token rotation: presenting the immediate predecessor
     * of the family's current refresh token within this many seconds of its rotation returns the
     * same current token instead of revoking the family. 0 disables (strict reuse detection).
     * See docs/architecture-decisions.md, "Refresh-token concurrency grace".
     */
    JWT_REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).max(30).default(10),
    JWT_ISSUER: z.string().trim().min(1).max(200),
    JWT_AUDIENCE: z.string().trim().min(1).max(200),
    /** Optional cookie Domain. Unset = host-only cookies (most restrictive; recommended). */
    ADMIN_AUTH_COOKIE_DOMAIN: z
      .string()
      .optional()
      .transform((v) => v?.trim() || undefined)
      .refine((v) => v === undefined || /^[a-z0-9.-]+$/i.test(v), "must be a bare domain name"),

    KEY_ROTATION_OVERLAP_HOURS: z.coerce
      .number()
      .int()
      .min(0)
      .max(24 * 30)
      .default(24),
    INTEGRATION_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(600),
    CALLBACK_PRIVATE_HOST_SUFFIXES: z
      .string()
      .default(".railway.internal")
      .transform((s) =>
        s
          .split(",")
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean),
      ),

    AWS_REGION: z.string().default("ap-south-1"),
    S3_INVOICES_BUCKET: z.string().min(3),
    S3_SSE: z.enum(["AES256", "aws:kms"]).default("AES256"),
    S3_KMS_KEY_ID: z
      .string()
      .optional()
      .transform((v) => v || undefined),
    /**
     * IAM role every S3 call runs as. The process's AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY are then
     * used only to call sts:AssumeRole; required in production and staging (see superRefine).
     */
    S3_ROLE_ARN: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z
        .string()
        .regex(/^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/, "must be an IAM role ARN (arn:aws:iam::<12-digit account>:role/<name>)")
        .optional(),
    ),
    /** STS RoleSessionName: appears in CloudTrail as assumed-role/<role>/<this>. */
    S3_ROLE_SESSION_NAME: z
      .string()
      .regex(/^[\w+=,.@-]{2,64}$/, "must be 2-64 characters of [A-Za-z0-9_+=,.@-]")
      .default("sync-billing"),
    DOCUMENT_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),

    SENTRY_DSN: z
      .string()
      .optional()
      .transform((v) => v || undefined),

    WORKER_INVOICE_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
    WORKER_PDF_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
    WORKER_CALLBACK_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
    PDF_RENDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
    /**
     * Largest PDF a worker will upload. The largest invoice the request schema allows (100 lines,
     * every text field at its maximum) measured 150,639 bytes with real Chrome
     * (measured, see docs/system-design/architecture-remediation-report.md); 5 MiB leaves wide
     * headroom while bounding memory per render. Oversized output fails the document, never truncates.
     */
    PDF_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(64 * 1024)
      .max(50 * 1024 * 1024)
      .default(5 * 1024 * 1024),
    /** Headless Chrome is relaunched after this many renders to bound slow memory growth. */
    PDF_BROWSER_MAX_RENDERS: z.coerce.number().int().min(1).max(100_000).default(500),
    /** Renders allowed to wait inside the renderer beyond WORKER_PDF_CONCURRENCY (fail fast beyond). */
    PDF_RENDER_QUEUE_MAX: z.coerce.number().int().min(0).max(64).default(2),
    /** Concurrent scrypt hashes per API process (each ~128 MiB off-heap + one libuv thread). */
    ADMIN_PASSWORD_HASH_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(2),
    /** Logins/password changes allowed to wait for a hash slot before 503 SERVER_BUSY. */
    ADMIN_PASSWORD_HASH_QUEUE: z.coerce.number().int().min(0).max(256).default(16),
    /** puppeteer (default). "stub" renders a fixed tiny PDF: local load tests only, never production/staging. */
    PDF_RENDERER: z.enum(["puppeteer", "stub"]).default("puppeteer"),
    /** s3 (default). "filesystem" (write-once files under DOCUMENT_STORAGE_DIR): local tests only. */
    DOCUMENT_STORAGE_DRIVER: z.enum(["s3", "filesystem"]).default("s3"),
    DOCUMENT_STORAGE_DIR: z.string().default("./.local-documents"),

    /** AWS SDK attempts per S3 call (SDK-level retries). BullMQ retries the whole job on top. */
    S3_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),
    S3_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(3_000),
    /** Whole request/response budget for one S3 call (a 5 MiB upload needs well under this). */
    S3_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),

    /** Outbox dispatcher tuning. Defaults equal the previous hard-coded values. */
    OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
    OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(500),
    OUTBOX_LEASE_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
    /** A publish to Redis that takes longer than this is abandoned and retried later. */
    OUTBOX_PUBLISH_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(5_000),

    /** Structured metrics snapshot log interval; 0 disables. */
    METRICS_LOG_INTERVAL_MS: z.coerce.number().int().min(0).max(3_600_000).default(60_000),
    // Recovery sweep: work unfinished in PostgreSQL for longer than these is re-published to
    // BullMQ (lost jobs after a Redis restart/eviction). Lower values recover faster after Redis
    // data loss but re-publish more often during a long backlog; duplicates are harmless
    // (idempotent processors) but cost work. Defaults exceed the longest legitimate backoff.
    RECOVERY_SWEEP_INTERVAL_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),
    RECOVERY_STUCK_EVENT_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(30 * 60_000),
    RECOVERY_STUCK_DOCUMENT_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(30 * 60_000),
    RECOVERY_STUCK_CALLBACK_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(3 * 3_600_000),
    RECOVERY_BATCH_SIZE: z.coerce.number().int().min(1).max(5_000).default(200),
  })
  .superRefine((e, ctx) => {
    // Staging must never mint real-looking numbers (infra: "TEST/2627/, never a real number").
    if (e.APP_ENV !== "production" && e.INVOICE_SERIES_PREFIX === "EFIQ") {
      ctx.addIssue({ code: "custom", path: ["INVOICE_SERIES_PREFIX"], message: "EFIQ prefix is reserved for APP_ENV=production" });
    }
    if (e.APP_ENV === "production" && e.INVOICE_SERIES_PREFIX !== "EFIQ") {
      ctx.addIssue({ code: "custom", path: ["INVOICE_SERIES_PREFIX"], message: "production must use the EFIQ prefix" });
    }
    // invoice_series.prefix is unique (one shared series per prefix and FY): invoices and credit
    // notes therefore need different prefixes, otherwise the second series could never open.
    if (e.CREDIT_NOTE_SERIES_PREFIX === e.INVOICE_SERIES_PREFIX) {
      ctx.addIssue({ code: "custom", path: ["CREDIT_NOTE_SERIES_PREFIX"], message: "must differ from INVOICE_SERIES_PREFIX" });
    }
    // Compared as decoded key bytes, so the same key written as base64 vs base64url, or with and
    // without padding, is still rejected.
    if (Buffer.from(e.JWT_ACCESS_SECRET, "base64").equals(Buffer.from(e.JWT_REFRESH_SECRET, "base64"))) {
      ctx.addIssue({ code: "custom", path: ["JWT_REFRESH_SECRET"], message: "must differ from JWT_ACCESS_SECRET" });
    }
    // Deployed environments (production and staging) run NODE_ENV=production, which is what makes
    // the admin auth cookies Secure.
    if ((e.APP_ENV === "production" || e.APP_ENV === "staging") && e.NODE_ENV !== "production") {
      ctx.addIssue({ code: "custom", path: ["NODE_ENV"], message: `must be production when APP_ENV=${e.APP_ENV}` });
    }
    if (e.NODE_ENV === "production") {
      // Admin auth cookies are SameSite=Strict and host-only on PUBLIC_HOST. The browser only
      // attaches them to the portal's credentialed fetches when the portal and the API are the
      // same site (same registrable domain), e.g. billing-admin.efiqone.com -> billing.efiqone.com.
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(e.PUBLIC_HOST)) {
        ctx.addIssue({ code: "custom", path: ["PUBLIC_HOST"], message: "must be a bare lowercase hostname (no scheme, port or path)" });
      }
      let portalHost: string | undefined;
      try {
        const u = new URL(e.CORS_ORIGIN);
        if (u.protocol !== "https:") ctx.addIssue({ code: "custom", path: ["CORS_ORIGIN"], message: "must use https in production" });
        portalHost = u.hostname;
      } catch {
        /* already reported by the field validator */
      }
      if (portalHost) {
        const portalSite = registrableDomain(portalHost);
        const apiSite = registrableDomain(e.PUBLIC_HOST);
        if (!portalSite || !apiSite || portalSite !== apiSite) {
          ctx.addIssue({
            code: "custom",
            path: ["CORS_ORIGIN"],
            message: `portal host ${portalHost} and PUBLIC_HOST ${e.PUBLIC_HOST} must be the same site (registrable domain) for SameSite=Strict auth cookies`,
          });
        }
      }
      if (e.ADMIN_AUTH_COOKIE_DOMAIN) {
        ctx.addIssue({ code: "custom", path: ["ADMIN_AUTH_COOKIE_DOMAIN"], message: "must be empty when NODE_ENV=production (auth cookies are host-only)" });
      }
    }
    // Local-only substitutes for real PDF rendering and S3 must never reach a deployed environment.
    if (e.APP_ENV === "production" || e.APP_ENV === "staging") {
      if (e.PDF_RENDERER !== "puppeteer") ctx.addIssue({ code: "custom", path: ["PDF_RENDERER"], message: `must be puppeteer when APP_ENV=${e.APP_ENV}` });
      if (e.DOCUMENT_STORAGE_DRIVER !== "s3") {
        ctx.addIssue({ code: "custom", path: ["DOCUMENT_STORAGE_DRIVER"], message: `must be s3 when APP_ENV=${e.APP_ENV}` });
      }
      // Deployed S3 access must run as the assumed role, never as the IAM user directly.
      if (!e.S3_ROLE_ARN) {
        ctx.addIssue({ code: "custom", path: ["S3_ROLE_ARN"], message: `required when APP_ENV=${e.APP_ENV} (S3 access must use the assumed IAM role)` });
      }
    }
    // A presigned URL dies with the temporary credentials that signed it. The SDK replaces role
    // credentials once they are within 5 minutes of expiry, so a URL signed with them is only
    // guaranteed to stay valid for 300 s.
    if (e.S3_ROLE_ARN && e.DOCUMENT_URL_TTL_SECONDS > 300) {
      ctx.addIssue({
        code: "custom",
        path: ["DOCUMENT_URL_TTL_SECONDS"],
        message: "must be at most 300 when S3_ROLE_ARN is set (presigned URLs expire with the role credentials)",
      });
    }
    if (e.OUTBOX_PUBLISH_TIMEOUT_MS >= e.OUTBOX_LEASE_SECONDS * 1000) {
      ctx.addIssue({ code: "custom", path: ["OUTBOX_PUBLISH_TIMEOUT_MS"], message: "must be shorter than OUTBOX_LEASE_SECONDS" });
    }
    if (e.S3_SSE === "aws:kms" && !e.S3_KMS_KEY_ID) {
      ctx.addIssue({ code: "custom", path: ["S3_KMS_KEY_ID"], message: "required when S3_SSE=aws:kms" });
    }
  });

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

/** Parses and validates the environment once. Fails fast with every problem listed. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  if (cached && source === process.env) return cached;
  const result = schema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join("\n")}`);
  }
  if (source === process.env) cached = result.data;
  return result.data;
}
