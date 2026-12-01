import { describe, expect, it } from "vitest";
import { loadEnv } from "../../src/shared/config/env";

const ROLE_ARN = "arn:aws:iam::107052597904:role/efiq-billing-sync-role";

/** A configuration that is otherwise valid for a deployed environment. */
function deployed(appEnv: "production" | "staging", over: Record<string, string | undefined> = {}) {
  return {
    ...process.env,
    APP_ENV: appEnv,
    NODE_ENV: "production",
    INVOICE_SERIES_PREFIX: appEnv === "production" ? "EFIQ" : "TEST",
    CREDIT_NOTE_SERIES_PREFIX: "ECN",
    PUBLIC_HOST: "billing.efiqone.com",
    CORS_ORIGIN: "https://billing-admin.efiqone.com",
    ADMIN_AUTH_COOKIE_DOMAIN: undefined,
    PDF_RENDERER: "puppeteer",
    DOCUMENT_STORAGE_DRIVER: "s3",
    DOCUMENT_URL_TTL_SECONDS: "300",
    S3_ROLE_ARN: ROLE_ARN,
    ...over,
  };
}

describe("S3 role configuration", () => {
  for (const appEnv of ["production", "staging"] as const) {
    it(`accepts S3_ROLE_ARN in ${appEnv}`, () => {
      const env = loadEnv(deployed(appEnv));
      expect(env.S3_ROLE_ARN).toBe(ROLE_ARN);
    });

    it(`refuses to start in ${appEnv} without S3_ROLE_ARN, with a clear message`, () => {
      expect(() => loadEnv(deployed(appEnv, { S3_ROLE_ARN: undefined }))).toThrow(new RegExp(`S3_ROLE_ARN: required when APP_ENV=${appEnv}`));
      expect(() => loadEnv(deployed(appEnv, { S3_ROLE_ARN: "" }))).toThrow(/S3_ROLE_ARN: required/);
    });
  }

  it("leaves S3_ROLE_ARN optional for development and test", () => {
    expect(loadEnv({ ...process.env, APP_ENV: "development", S3_ROLE_ARN: undefined }).S3_ROLE_ARN).toBeUndefined();
    expect(loadEnv({ ...process.env, APP_ENV: "test", S3_ROLE_ARN: "" }).S3_ROLE_ARN).toBeUndefined();
  });

  it("rejects a malformed role ARN", () => {
    for (const bad of ["efiq-billing-sync-role", "arn:aws:iam::1070:role/x", "arn:aws:iam::107052597904:user/BillingSyncAppS3BucketUser"]) {
      expect(() => loadEnv(deployed("production", { S3_ROLE_ARN: bad }))).toThrow(/S3_ROLE_ARN/);
    }
  });

  it("defaults S3_ROLE_SESSION_NAME and validates its STS format", () => {
    expect(loadEnv(deployed("production", { S3_ROLE_SESSION_NAME: undefined })).S3_ROLE_SESSION_NAME).toBe("sync-billing");
    expect(loadEnv(deployed("production", { S3_ROLE_SESSION_NAME: "sync-billing-api" })).S3_ROLE_SESSION_NAME).toBe("sync-billing-api");
    expect(() => loadEnv(deployed("production", { S3_ROLE_SESSION_NAME: "has space" }))).toThrow(/S3_ROLE_SESSION_NAME/);
    expect(() => loadEnv(deployed("production", { S3_ROLE_SESSION_NAME: "x".repeat(65) }))).toThrow(/S3_ROLE_SESSION_NAME/);
  });

  it("caps presigned URL lifetime at 300 s with role credentials (they are refreshed 5 min before expiry)", () => {
    expect(() => loadEnv(deployed("production", { DOCUMENT_URL_TTL_SECONDS: "301" }))).toThrow(/DOCUMENT_URL_TTL_SECONDS/);
    expect(loadEnv(deployed("production", { DOCUMENT_URL_TTL_SECONDS: "300" })).DOCUMENT_URL_TTL_SECONDS).toBe(300);
  });
});
