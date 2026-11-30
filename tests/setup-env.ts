import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { config } from "dotenv";

// Test-only configuration. .env.test (git-ignored) supplies TEST_DATABASE_URL / TEST_REDIS_URL.
if (existsSync(".env.test")) config({ path: ".env.test", override: false, quiet: true });

const defaults: Record<string, string> = {
  NODE_ENV: "test",
  APP_ENV: "test",
  LOG_LEVEL: "silent",
  DATABASE_URL: process.env["TEST_DATABASE_URL"] ?? "postgresql://unused:unused@localhost:5432/unused",
  REDIS_URL: process.env["TEST_REDIS_URL"] ?? "redis://localhost:6379",
  INVOICE_SERIES_PREFIX: "TEST",
  CREDIT_NOTE_SERIES_PREFIX: "TCN",
  PUBLIC_HOST: "billing.test.local",
  ENFORCE_HOST_ROUTING: "false",
  CORS_ORIGIN: "https://admin.test.local",
  INTEGRATION_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
  // Test-only JWT keys (random per run; never used outside tests).
  JWT_ACCESS_SECRET: randomBytes(32).toString("base64"),
  JWT_REFRESH_SECRET: randomBytes(32).toString("base64"),
  JWT_ISSUER: "sync-billing-test",
  JWT_AUDIENCE: "sync-billing-admin-test",
  S3_INVOICES_BUCKET: "test-bucket",
};
for (const [k, v] of Object.entries(defaults)) if (process.env[k] === undefined) process.env[k] = v;
if (process.env["TEST_DATABASE_URL"]) process.env["DATABASE_URL"] = process.env["TEST_DATABASE_URL"];
