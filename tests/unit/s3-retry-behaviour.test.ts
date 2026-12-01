import { HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { createS3Client } from "../../src/infrastructure/aws/s3.client";
import { S3DocumentStorage, s3ErrorClass } from "../../src/modules/storage/s3.service";
import { sha256Hex } from "../../src/shared/security/hmac";

/**
 * The application's S3 client (createS3Client: standard retry mode, bounded attempts) driven
 * through the SDK's REAL retry, signing and error-parsing middleware. Only the network is replaced:
 * a responder sits at the innermost deserialize position and answers each HTTP attempt.
 */
type Reply = { status: number; code?: string; headers?: Record<string, string> };

function scripted(client: S3Client, replies: Reply[]) {
  const seen: { method: string; headers: Record<string, string> }[] = [];
  client.middlewareStack.add(
    (() => async (args: { request: { method: string; headers: Record<string, string> } }) => {
      seen.push({ method: args.request.method, headers: { ...args.request.headers } });
      const r = replies[Math.min(seen.length - 1, replies.length - 1)]!;
      const body = r.code
        ? Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${r.code}</Code><Message>${r.code}</Message><RequestId>t</RequestId></Error>`)
        : new Uint8Array();
      return { response: { statusCode: r.status, headers: { "content-type": "application/xml", ...r.headers }, body } };
    }) as never,
    { step: "deserialize", priority: "low", name: "testScriptedS3" },
  );
  return seen;
}

const client = (maxAttempts = 3) => createS3Client("ap-south-1", { maxAttempts, credentials: async () => ({ accessKeyId: "AKIATEST", secretAccessKey: "s" }) });
const pdf = Buffer.from("%PDF-1.4\n% retry test\n%%EOF\n");
const sha = sha256Hex(pdf);
const storageOf = (s3: S3Client) => new S3DocumentStorage(s3, { bucket: "b", sse: "AES256" });

describe("S3 retry behaviour of the application client (real SDK retry strategy)", () => {
  it("retries throttling (503 SlowDown) and succeeds within the attempt budget", async () => {
    const s3 = client(3);
    const seen = scripted(s3, [{ status: 503, code: "SlowDown" }, { status: 503, code: "SlowDown" }, { status: 200 }]);
    const r = await storageOf(s3).putPdfOnce("k.pdf", pdf, sha);
    expect(r.verification).toBe("UPLOADED");
    expect(seen).toHaveLength(3);
    // Every retry re-sends the conditional header and the precomputed checksum: no overwrite risk.
    for (const s of seen) {
      expect(s.headers["if-none-match"]).toBe("*");
      expect(s.headers["x-amz-checksum-sha256"]).toBe(Buffer.from(sha, "hex").toString("base64"));
    }
  });

  it("gives up after S3_MAX_ATTEMPTS on persistent throttling and classifies it as throttled", async () => {
    const s3 = client(3);
    const seen = scripted(s3, [{ status: 503, code: "SlowDown" }]);
    const err = await storageOf(s3)
      .putPdfOnce("k.pdf", pdf, sha)
      .catch((e) => e);
    expect(seen).toHaveLength(3);
    expect(err.$metadata.attempts).toBe(3);
    expect(s3ErrorClass(err)).toBe("throttled");
  });

  it("retries a 500 InternalError (transient)", async () => {
    const s3 = client(3);
    const seen = scripted(s3, [{ status: 500, code: "InternalError" }, { status: 200 }]);
    await storageOf(s3).putPdfOnce("k.pdf", pdf, sha);
    expect(seen).toHaveLength(2);
  });

  it("never retries permanent errors: 403 AccessDenied is one attempt", async () => {
    const s3 = client(3);
    const seen = scripted(s3, [{ status: 403, code: "AccessDenied" }]);
    const err = await storageOf(s3)
      .putPdfOnce("k.pdf", pdf, sha)
      .catch((e) => e);
    expect(seen).toHaveLength(1);
    expect(s3ErrorClass(err)).toBe("forbidden");
  });

  it("412 is not retried by the SDK: one PUT, then the existing object's checksum is verified with one HEAD", async () => {
    const s3 = client(3);
    const b64 = Buffer.from(sha, "hex").toString("base64");
    const seen = scripted(s3, [
      { status: 412, code: "PreconditionFailed" },
      {
        status: 200,
        headers: { "x-amz-checksum-sha256": b64, "x-amz-checksum-type": "FULL_OBJECT", "x-amz-meta-sha256": sha, "content-length": String(pdf.length) },
      },
    ]);
    const r = await storageOf(s3).putPdfOnce("k.pdf", pdf, sha);
    expect(r.verification).toBe("EXISTING_HASH_MATCH");
    expect(seen.map((s) => s.method)).toEqual(["PUT", "HEAD"]);
  });

  it("409 ConditionalRequestConflict is NOT retried by the SDK: it surfaces as a transient 'conflict' for the BullMQ job to retry", async () => {
    const s3 = client(3);
    const seen = scripted(s3, [{ status: 409, code: "ConditionalRequestConflict" }]);
    const err = await storageOf(s3)
      .putPdfOnce("k.pdf", pdf, sha)
      .catch((e) => e);
    // Observed with the pinned SDK: one PUT, no SDK retry, nothing written by this call. The PDF job
    // treats it as transient (not a DocumentConsistencyError); its retry then gets 412 and verifies
    // the winner's bytes by hash (covered by the 412 test above and the real-S3 race test).
    expect(seen.map((s) => s.method)).toEqual(["PUT"]);
    expect(s3ErrorClass(err)).toBe("conflict");
    expect(err.name).toBe("ConditionalRequestConflict");
  });

  it("a HeadObject 404 is not retried", async () => {
    const s3 = client(3);
    const seen = scripted(s3, [{ status: 404 }]);
    await expect(s3.send(new HeadObjectCommand({ Bucket: "b", Key: "missing" }))).rejects.toBeTruthy();
    expect(seen).toHaveLength(1);
  });

  it("putPdfOnce hands the caller's PDF buffer to the SDK by reference (no copy before upload)", async () => {
    // Measured (docs/s3-performance): upload memory tracks c x size in arrayBuffers, i.e. one copy
    // per in-flight PDF. This pins that property: a Buffer.from(body) here would double it.
    let sent: unknown;
    const fake = { send: async (cmd: { input: { Body?: unknown } }) => ((sent = cmd.input.Body), {}) } as unknown as S3Client;
    await storageOf(fake).putPdfOnce("k.pdf", pdf, sha);
    expect(sent).toBe(pdf);
  });

  it("the precomputed SHA-256 is sent and the SDK adds no second checksum header", async () => {
    const s3 = client(1);
    const seen = scripted(s3, [{ status: 200 }]);
    await s3.send(
      new PutObjectCommand({ Bucket: "b", Key: "k", Body: pdf, ChecksumAlgorithm: "SHA256", ChecksumSHA256: Buffer.from(sha, "hex").toString("base64") }),
    );
    const checksumHeaders = Object.keys(seen[0]!.headers).filter((h) => h.startsWith("x-amz-checksum-"));
    expect(checksumHeaders).toEqual(["x-amz-checksum-sha256"]);
  });
});
