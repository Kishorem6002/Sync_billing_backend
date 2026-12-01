import { HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createS3ClientFromEnv } from "../../src/infrastructure/aws/s3.client";
import { loadEnv, type Env } from "../../src/shared/config/env";

/**
 * Role-based S3 authentication. STS is replaced by an in-process HTTP handler that returns real
 * AssumeRole XML, so the SDK's own credential provider, caching and refresh logic run unmodified;
 * S3 requests are captured right after SigV4 signing and never leave the process.
 */

const ROLE_ARN = "arn:aws:iam::123456789012:role/test-billing-role";
const SOURCE_KEY_ID = "AKIASOURCEUSERKEY000";

interface StsCall {
  body: string;
  authorization: string;
}

/** Fake STS endpoint. Each call issues a fresh numbered credential set. */
function fakeSts(opts: { expiresInMs?: number | (() => number); fail?: { status: number; code: string } } = {}) {
  const calls: StsCall[] = [];
  const handler = {
    handle: async (req: { body?: unknown; headers: Record<string, string> }) => {
      calls.push({ body: String(req.body), authorization: req.headers["authorization"] ?? "" });
      if (opts.fail) {
        const xml = `<ErrorResponse><Error><Type>Sender</Type><Code>${opts.fail.code}</Code><Message>denied by test</Message></Error><RequestId>req-fail</RequestId></ErrorResponse>`;
        return { response: { statusCode: opts.fail.status, headers: { "content-type": "text/xml" }, body: Buffer.from(xml) } };
      }
      const n = calls.length;
      const ttl = typeof opts.expiresInMs === "function" ? opts.expiresInMs() : (opts.expiresInMs ?? 3_600_000);
      const xml =
        `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials>` +
        `<AccessKeyId>ASIATEMPKEY00000000${n}</AccessKeyId><SecretAccessKey>tempsecret${n}</SecretAccessKey>` +
        `<SessionToken>session-token-${n}</SessionToken><Expiration>${new Date(Date.now() + ttl).toISOString()}</Expiration>` +
        `</Credentials><AssumedRoleUser><Arn>arn:aws:sts::123456789012:assumed-role/test-billing-role/s</Arn><AssumedRoleId>AROA:s</AssumedRoleId></AssumedRoleUser>` +
        `</AssumeRoleResult><ResponseMetadata><RequestId>req-${n}</RequestId></ResponseMetadata></AssumeRoleResponse>`;
      return { response: { statusCode: 200, headers: { "content-type": "text/xml" }, body: Buffer.from(xml) } };
    },
  };
  return { calls, handler };
}

/** Captures each S3 request after signing and answers 200 without any network I/O. */
function captureS3(client: S3Client) {
  const signed: Record<string, string>[] = [];
  client.middlewareStack.addRelativeTo(
    () => async (args: { request: unknown }) => {
      signed.push({ ...(args.request as { headers: Record<string, string> }).headers });
      return { response: { statusCode: 200, headers: {}, body: new Uint8Array() }, output: { $metadata: {} } } as never;
    },
    { relation: "after", toMiddleware: "httpSigningMiddleware", name: "testCaptureSignedRequest", override: true },
  );
  return signed;
}

function envWith(over: Record<string, string | undefined>): Env {
  return loadEnv({ ...process.env, AWS_REGION: "ap-south-1", S3_INVOICES_BUCKET: "test-bucket", S3_ROLE_SESSION_NAME: "sync-billing-test", ...over });
}

const put = (c: S3Client, key = "k.pdf") => c.send(new PutObjectCommand({ Bucket: "test-bucket", Key: key, Body: Buffer.from("x") }));
const presign = (c: S3Client) => getSignedUrl(c, new GetObjectCommand({ Bucket: "test-bucket", Key: "k.pdf" }), { expiresIn: 60 });

afterEach(() => vi.unstubAllEnvs());

describe("S3 client with S3_ROLE_ARN (STS AssumeRole)", () => {
  it("assumes the configured role with the source IAM user keys from the environment", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", SOURCE_KEY_ID);
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "source-secret");
    const sts = fakeSts();
    const s3 = createS3ClientFromEnv(envWith({ S3_ROLE_ARN: ROLE_ARN }), { stsRequestHandler: sts.handler });
    captureS3(s3);

    await put(s3);

    expect(sts.calls).toHaveLength(1);
    expect(sts.calls[0]!.body).toContain("Action=AssumeRole");
    expect(sts.calls[0]!.body).toContain(`RoleArn=${encodeURIComponent(ROLE_ARN)}`);
    expect(sts.calls[0]!.body).toContain("RoleSessionName=sync-billing-test");
    // STS itself is signed with the long-term source key, never with anything else.
    expect(sts.calls[0]!.authorization).toContain(`Credential=${SOURCE_KEY_ID}/`);
  });

  it("signs every S3 request with the temporary role key and its session token, never the source key", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", SOURCE_KEY_ID);
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "source-secret");
    const sts = fakeSts();
    const s3 = createS3ClientFromEnv(envWith({ S3_ROLE_ARN: ROLE_ARN }), { stsRequestHandler: sts.handler });
    const signed = captureS3(s3);

    await put(s3);
    await s3.send(new HeadObjectCommand({ Bucket: "test-bucket", Key: "k.pdf" }));

    for (const h of signed) {
      expect(h["authorization"]).toContain("Credential=ASIATEMPKEY000000001/");
      expect(h["authorization"]).not.toContain(SOURCE_KEY_ID);
      expect(h["x-amz-security-token"]).toBe("session-token-1");
    }
  });

  it("propagates the session token into presigned GET URLs", async () => {
    const sts = fakeSts();
    const s3 = createS3ClientFromEnv(envWith({ S3_ROLE_ARN: ROLE_ARN }), {
      stsRequestHandler: sts.handler,
      sourceCredentials: { accessKeyId: SOURCE_KEY_ID, secretAccessKey: "s" },
    });

    const url = new URL(await presign(s3));

    expect(url.searchParams.get("X-Amz-Credential")).toMatch(/^ASIATEMPKEY000000001\//);
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("session-token-1");
  });

  it("reuses cached role credentials across operations on the shared client (one STS call)", async () => {
    const sts = fakeSts({ expiresInMs: 3_600_000 });
    const s3 = createS3ClientFromEnv(envWith({ S3_ROLE_ARN: ROLE_ARN }), {
      stsRequestHandler: sts.handler,
      sourceCredentials: { accessKeyId: SOURCE_KEY_ID, secretAccessKey: "s" },
    });
    captureS3(s3);

    await Promise.all([put(s3, "a.pdf"), put(s3, "b.pdf"), presign(s3)]);
    await s3.send(new HeadObjectCommand({ Bucket: "test-bucket", Key: "a.pdf" }));
    await presign(s3);

    expect(sts.calls).toHaveLength(1);
  });

  it("refreshes credentials that are inside the SDK's 5-minute expiry window", async () => {
    const sts = fakeSts({ expiresInMs: 60_000 }); // always "about to expire"
    const s3 = createS3ClientFromEnv(envWith({ S3_ROLE_ARN: ROLE_ARN }), {
      stsRequestHandler: sts.handler,
      sourceCredentials: { accessKeyId: SOURCE_KEY_ID, secretAccessKey: "s" },
    });

    const first = new URL(await presign(s3));
    const second = new URL(await presign(s3));

    // Near-expiry credentials are never reused: each URL is signed with the newest STS issue
    // (the SDK may resolve the identity more than once per request, so the count is not fixed).
    const t1 = first.searchParams.get("X-Amz-Security-Token");
    const t2 = second.searchParams.get("X-Amz-Security-Token");
    expect(t1).toMatch(/^session-token-\d+$/);
    expect(t2).toBe(`session-token-${sts.calls.length}`);
    expect(t2).not.toBe(t1);
  });

  it("replaces credentials that have already expired before signing", async () => {
    let ttl = -1_000; // first set is issued already expired
    const sts = fakeSts({ expiresInMs: () => ttl });
    const s3 = createS3ClientFromEnv(envWith({ S3_ROLE_ARN: ROLE_ARN }), {
      stsRequestHandler: sts.handler,
      sourceCredentials: { accessKeyId: SOURCE_KEY_ID, secretAccessKey: "s" },
    });
    const signed = captureS3(s3);

    await put(s3);
    const expiredToken = signed.at(-1)!["x-amz-security-token"];
    ttl = 3_600_000;
    await put(s3);
    const callsAfterRefresh = sts.calls.length;
    await put(s3);

    const fresh = `session-token-${callsAfterRefresh}`;
    expect(signed.at(-2)!["x-amz-security-token"]).toBe(fresh);
    expect(fresh).not.toBe(expiredToken);
    // Valid credentials are then cached: the third request made no STS call.
    expect(sts.calls).toHaveLength(callsAfterRefresh);
    expect(signed.at(-1)!["x-amz-security-token"]).toBe(fresh);
  });

  it("fails the S3 call with the STS error and never falls back to the source IAM user", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", SOURCE_KEY_ID);
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "source-secret");
    const sts = fakeSts({ fail: { status: 403, code: "AccessDenied" } });
    const s3 = createS3ClientFromEnv(envWith({ S3_ROLE_ARN: ROLE_ARN }), { stsRequestHandler: sts.handler });
    const signed = captureS3(s3);

    await expect(put(s3)).rejects.toMatchObject({ name: "AccessDenied" });
    await expect(presign(s3)).rejects.toMatchObject({ name: "AccessDenied" });
    expect(signed).toHaveLength(0); // no S3 request was signed with any credentials
  });

  it("does not use the default credential chain for STS when the source keys are absent", async () => {
    // A usable profile exists on disk: the SDK default chain WOULD find it. fromEnv() must not.
    const dir = mkdtempSync(path.join(tmpdir(), "s3-role-test-"));
    writeFileSync(path.join(dir, "credentials"), "[some-local-profile]\naws_access_key_id = AKIAPROFILEKEY000000\naws_secret_access_key = profile-secret\n");
    writeFileSync(path.join(dir, "config"), "");
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", path.join(dir, "credentials"));
    vi.stubEnv("AWS_CONFIG_FILE", path.join(dir, "config"));
    vi.stubEnv("AWS_ACCESS_KEY_ID", "");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "");
    vi.stubEnv("AWS_PROFILE", "some-local-profile");
    const sts = fakeSts();
    const s3 = createS3ClientFromEnv(envWith({ S3_ROLE_ARN: ROLE_ARN }), { stsRequestHandler: sts.handler });
    captureS3(s3);

    await expect(put(s3)).rejects.toThrow(/AWS_ACCESS_KEY_ID|credentials/i);
    expect(sts.calls).toHaveLength(0);
  });
});

describe("S3 client without S3_ROLE_ARN (local/test only)", () => {
  it("keeps the previous behaviour: no STS call, SDK default credentials", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", SOURCE_KEY_ID);
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "source-secret");
    vi.stubEnv("AWS_SESSION_TOKEN", "");
    const sts = fakeSts();
    const s3 = createS3ClientFromEnv(envWith({ S3_ROLE_ARN: undefined }), { stsRequestHandler: sts.handler });
    const signed = captureS3(s3);

    await put(s3);

    expect(sts.calls).toHaveLength(0);
    expect(signed[0]!["authorization"]).toContain(`Credential=${SOURCE_KEY_ID}/`);
  });
});
