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

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    APP_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

    DATABASE_URL: z.string().min(1),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    REDIS_URL: z.string().min(1),

    INVOICE_SERIES_PREFIX: z.string().regex(/^[A-Z0-9]{1,8}$/),
    CREDIT_NOTE_SERIES_PREFIX: z
      .string()
      .regex(/^[A-Z0-9]{1,8}$/)
      .default("CN"),

    PUBLIC_HOST: z.string().min(1),
    INTEGRATION_PUBLIC_ACCESS: bool(false),
    ENFORCE_HOST_ROUTING: bool(true),
    CORS_ORIGIN: z.string().url(),

    INTEGRATION_SECRET_KEY: base64Key32,
    ADMIN_SESSION_SECRET: z.string().min(32),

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
    DOCUMENT_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),

    SENTRY_DSN: z
      .string()
      .optional()
      .transform((v) => v || undefined),

    WORKER_INVOICE_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
    WORKER_PDF_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
    WORKER_CALLBACK_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
    PDF_RENDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
  })
  .superRefine((e, ctx) => {
    // Staging must never mint real-looking numbers (infra: "TEST/2627/, never a real number").
    if (e.APP_ENV !== "production" && e.INVOICE_SERIES_PREFIX === "EFIQ") {
      ctx.addIssue({ code: "custom", path: ["INVOICE_SERIES_PREFIX"], message: "EFIQ prefix is reserved for APP_ENV=production" });
    }
    if (e.APP_ENV === "production" && e.INVOICE_SERIES_PREFIX !== "EFIQ") {
      ctx.addIssue({ code: "custom", path: ["INVOICE_SERIES_PREFIX"], message: "production must use the EFIQ prefix" });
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
