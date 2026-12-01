import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/infrastructure/monitoring/logger";
import { REDACTED, sanitizeForLog, scrubString } from "../../src/infrastructure/monitoring/log-sanitizer";

/** Recognisable dummy secrets: none of these strings may ever appear in log output. */
const DUMMY = {
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJEVU1NWS1BRE1JTiJ9.RFVNTVktSldULVNJR05BVFVSRQ",
  apiSecret: "sk_DUMMYAPISECRET0123456789abcdefghijklmnop",
  webhookSecret: "whsec_DUMMYWEBHOOKSECRET0123456789abcdefgh",
  awsAccessKeyId: "AKIADUMMYKEY00000000",
  stsAccessKeyId: "ASIADUMMYSTS00000000",
  awsSecretAccessKey: "DUMMYawsSecretAccessKey/0123456789+abcdefgh",
  stsSessionToken: "IQoJb3JpZ2luX2VjDUMMYSTSSESSIONTOKEN0123456789",
  dbPassword: "DummyDbPassw0rd-0123",
  adminPassword: "DummyAdminPassword-4567",
  csrf: "DUMMYCSRFTOKEN0123456789abcdef",
  email: "dummy.customer@example.com",
};
const SECRETS = Object.values(DUMMY);

function capture() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  const logger = createLogger("info", "api", stream);
  const text = () => chunks.join("");
  const records = () =>
    text()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { logger, text, records };
}

function expectNoSecrets(text: string) {
  for (const s of SECRETS) expect(text, `leaked ${s}`).not.toContain(s);
}

describe("log redaction (defence in depth)", () => {
  it("redacts credentials in nested objects and keeps the useful structured fields", () => {
    const { logger, text, records } = capture();
    logger.info(
      {
        requestId: "req-123",
        operation: "admin.login",
        durationMs: 42,
        status: 401,
        code: "UNAUTHENTICATED",
        ctx: {
          headers: { authorization: `Bearer ${DUMMY.jwt}`, cookie: `sb_at=${DUMMY.jwt}`, "x-csrf-token": DUMMY.csrf },
          body: { email: DUMMY.email, password: DUMMY.adminPassword },
          aws: { accessKeyId: DUMMY.stsAccessKeyId, secretAccessKey: DUMMY.awsSecretAccessKey, sessionToken: DUMMY.stsSessionToken },
          integration: { keyId: "efiq_ats_prod_7f3k9qabcd", apiSecret: DUMMY.apiSecret, webhookSecret: DUMMY.webhookSecret },
          list: [{ refreshToken: DUMMY.jwt }, `note ${DUMMY.apiSecret}`],
        },
      },
      "request finished",
    );
    expectNoSecrets(text());
    const [r] = records();
    expect(r).toMatchObject({ requestId: "req-123", operation: "admin.login", durationMs: 42, status: 401, code: "UNAUTHENTICATED", msg: "request finished" });
    // Non-secret identifiers survive (the key ID is public).
    expect(text()).toContain("efiq_ats_prod_7f3k9qabcd");
    expect(text()).toContain(REDACTED);
  });

  it("redacts exception metadata: enumerable error properties, messages, stacks and causes", () => {
    const { logger, text, records } = capture();
    const inner = new Error(`upstream rejected key ${DUMMY.apiSecret}`);
    const err = Object.assign(
      new Error(`connect failed: postgresql://sb:${DUMMY.dbPassword}@db.internal:5432/sync_billing token=${DUMMY.stsSessionToken}`, { cause: inner }),
      {
        code: "ECONNREFUSED",
        $metadata: { httpStatusCode: 403, requestId: "aws-req-1" },
        config: { headers: { Authorization: `Bearer ${DUMMY.jwt}` } },
        credentials: { accessKeyId: DUMMY.awsAccessKeyId, secretAccessKey: DUMMY.awsSecretAccessKey },
      },
    );
    logger.error({ requestId: "req-9", err }, "unhandled error");
    logger.error(err); // error passed directly
    expectNoSecrets(text());
    const [r] = records();
    const e = r!["err"] as Record<string, unknown>;
    expect(e["type"]).toBe("Error");
    expect(e["code"]).toBe("ECONNREFUSED");
    expect(e["$metadata"]).toEqual({ httpStatusCode: 403, requestId: "aws-req-1" });
    expect(String(e["message"])).toContain("connect failed: postgresql://sb:");
    expect(String(e["stack"])).toContain("Error: connect failed");
  });

  it("recursively redacts errors nested inside errors, arrays and plain objects", () => {
    const { logger, text, records } = capture();
    const deepest = new Error(`deep failure with ${DUMMY.webhookSecret}`);
    const inner = Object.assign(new Error(`inner failure Bearer ${DUMMY.jwt}`), {
      response: { status: 401, headers: { authorization: `Bearer ${DUMMY.jwt}`, "x-amz-security-token": DUMMY.stsSessionToken } },
    });
    const outer = Object.assign(new Error("outer failure", { cause: inner }), {
      inner, // enumerable nested Error
      attempts: [
        { at: 1, error: deepest },
        { at: 2, error: new Error(`retry ${DUMMY.apiSecret}`) },
      ],
      context: { s3: { credentials: { accessKeyId: DUMMY.awsAccessKeyId, secretAccessKey: DUMMY.awsSecretAccessKey } }, region: "ap-south-1" },
    });
    logger.error({ requestId: "req-nested", err: outer }, "nested failure");
    expectNoSecrets(text());
    const e = records()[0]!["err"] as Record<string, any>;
    expect(e["message"]).toContain("outer failure");
    expect(e["inner"]["response"]["status"]).toBe(401);
    expect(e["inner"]["response"]["headers"]["authorization"]).toBe(REDACTED);
    expect(e["attempts"][0]["at"]).toBe(1);
    expect(e["attempts"][0]["error"]["message"]).toContain("deep failure with");
    expect(e["context"]["region"]).toBe("ap-south-1");
    expect(e["context"]["s3"]["credentials"]).toBe(REDACTED);
  });

  it("redacts AWS SigV4 presigned-URL credentials and STS tokens inside strings", () => {
    const { logger, text } = capture();
    const url =
      `https://bucket.s3.ap-south-1.amazonaws.com/inv/1.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${DUMMY.stsAccessKeyId}%2F20261201%2Fap-south-1%2Fs3%2Faws4_request` +
      `&X-Amz-Security-Token=${DUMMY.stsSessionToken}&X-Amz-Signature=deadbeefcafe&X-Amz-Expires=300`;
    logger.info({ documentId: "doc-1", url }, "document url issued");
    expectNoSecrets(text());
    expect(text()).toContain("X-Amz-Expires=300");
    expect(text()).toContain("X-Amz-Signature=[redacted]");
    expect(text()).not.toContain("deadbeefcafe");
  });

  it("handles circular structures and never mutates the caller's object", () => {
    const input: Record<string, unknown> = { requestId: "r", password: DUMMY.adminPassword, nested: { token: DUMMY.jwt } };
    input["self"] = input;
    const out = sanitizeForLog(input) as Record<string, unknown>;
    expect(out["password"]).toBe(REDACTED);
    expect(out["self"]).toBe("[circular]");
    expect(input["password"]).toBe(DUMMY.adminPassword);
    expect((input["nested"] as Record<string, unknown>)["token"]).toBe(DUMMY.jwt);
  });

  it("leaves ordinary text and non-sensitive fields untouched", () => {
    expect(scrubString("invoice EFIQ/2627/00042 issued for supplier 29ABCDE1234F1Z5 in 12 ms")).toBe(
      "invoice EFIQ/2627/00042 issued for supplier 29ABCDE1234F1Z5 in 12 ms",
    );
    expect(sanitizeForLog({ outboxId: 7, kind: "invoice.issue", attempt: 2, queue: "pdf", jobId: "42" })).toEqual({
      outboxId: 7,
      kind: "invoice.issue",
      attempt: 2,
      queue: "pdf",
      jobId: "42",
    });
  });

  it("still applies the header redaction paths used by request logging", () => {
    const { logger, text } = capture();
    logger.info({ req: { headers: { authorization: `Bearer ${DUMMY.jwt}`, "x-signature": "abcdef0123456789" } } }, "req");
    expectNoSecrets(text());
    expect(text()).not.toContain("abcdef0123456789");
  });
});
