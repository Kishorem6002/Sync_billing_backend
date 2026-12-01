import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { beforeEach, describe, expect, it } from "vitest";
import { createS3Client } from "../../src/infrastructure/aws/s3.client";
import { metrics } from "../../src/infrastructure/monitoring/metrics";
import { S3DocumentStorage, s3ErrorClass } from "../../src/modules/storage/s3.service";
import { DocumentConsistencyError } from "../../src/modules/storage/storage.types";
import { sha256Hex } from "../../src/shared/security/hmac";

/**
 * MOCKED S3: these tests exercise S3DocumentStorage's decision logic against a fake client that
 * mimics S3's conditional-write and checksum behaviour. They are not evidence about real AWS
 * (see docs/system-design/production-readiness-blockers.md, "Real S3 tests: BLOCKED").
 */
class FakeS3 {
  objects = new Map<string, { body: Buffer; metadata: Record<string, string>; checksum?: string }>();
  calls: string[] = [];
  /** Optional failure injected into the next PutObject. */
  putError?: Error;
  omitChecksumOnHead = false;

  async send(cmd: unknown): Promise<unknown> {
    if (cmd instanceof PutObjectCommand) {
      this.calls.push("put");
      if (this.putError) {
        const e = this.putError;
        this.putError = undefined;
        throw e;
      }
      const i = cmd.input;
      const body = i.Body as Buffer;
      // Real S3 verifies a supplied checksum against the received bytes (400 BadDigest).
      if (i.ChecksumSHA256 && Buffer.from(sha256Hex(body), "hex").toString("base64") !== i.ChecksumSHA256) {
        throw Object.assign(new Error("BadDigest"), { name: "BadDigest", $metadata: { httpStatusCode: 400 } });
      }
      if (i.IfNoneMatch === "*" && this.objects.has(i.Key!)) {
        throw Object.assign(new Error("At least one of the pre-conditions you specified did not hold"), {
          name: "PreconditionFailed",
          $metadata: { httpStatusCode: 412 },
        });
      }
      this.objects.set(i.Key!, { body, metadata: i.Metadata ?? {}, checksum: i.ChecksumSHA256 });
      return {};
    }
    if (cmd instanceof HeadObjectCommand) {
      this.calls.push("head");
      const o = this.objects.get(cmd.input.Key!);
      if (!o) throw Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
      const withChecksum = cmd.input.ChecksumMode === "ENABLED" && o.checksum && !this.omitChecksumOnHead;
      return { Metadata: o.metadata, ContentLength: o.body.length, ...(withChecksum && { ChecksumSHA256: o.checksum, ChecksumType: "FULL_OBJECT" }) };
    }
    if (cmd instanceof GetObjectCommand) {
      this.calls.push("get");
      const o = this.objects.get(cmd.input.Key!)!;
      return { Body: { transformToByteArray: async () => new Uint8Array(o.body) } };
    }
    throw new Error("unexpected command");
  }
}

const KEY = "test/invoices/2627/TEST-2627-00001.pdf";
const pdfA = Buffer.from("%PDF-1.4 invoice A");
const pdfB = Buffer.from("%PDF-1.4 invoice B (different content)");

describe("S3DocumentStorage write-once upload and 412 hash reconciliation (mocked S3)", () => {
  let s3: FakeS3;
  let storage: S3DocumentStorage;
  beforeEach(() => {
    metrics.reset();
    s3 = new FakeS3();
    storage = new S3DocumentStorage(s3 as unknown as S3Client, { bucket: "b", sse: "AES256", maxObjectBytes: 1024 * 1024 });
  });

  it("uploads with If-None-Match:* and the SHA-256 of the exact buffer as the S3-verified checksum", async () => {
    const sha = sha256Hex(pdfA);
    const r = await storage.putPdfOnce(KEY, pdfA, sha, { sourceSha256: "a".repeat(64) });
    expect(r).toEqual({ key: KEY, sha256: sha, created: true, verification: "UPLOADED" });
    const stored = s3.objects.get(KEY)!;
    expect(stored.checksum).toBe(Buffer.from(sha, "hex").toString("base64"));
    expect(stored.metadata).toEqual({ sha256: sha, "source-sha256": "a".repeat(64) });
  });

  it("S3 rejects a body that does not match the declared hash (nothing stored)", async () => {
    await expect(storage.putPdfOnce(KEY, pdfA, sha256Hex(pdfB))).rejects.toThrow("BadDigest");
    expect(s3.objects.size).toBe(0);
  });

  it("412 with an identical existing object is accepted after HeadObject (retry after S3-ok/DB-failed)", async () => {
    const sha = sha256Hex(pdfA);
    await storage.putPdfOnce(KEY, pdfA, sha);
    const r = await storage.putPdfOnce(KEY, pdfA, sha);
    expect(r).toEqual({ key: KEY, sha256: sha, created: false, verification: "EXISTING_HASH_MATCH" });
    expect(s3.calls).toEqual(["put", "put", "head"]);
    expect(metrics.counter("s3_precondition_failed_total")).toBe(1);
  });

  it("412 with different existing content raises a consistency error and never overwrites", async () => {
    await storage.putPdfOnce(KEY, pdfA, sha256Hex(pdfA), { sourceSha256: "1".repeat(64) });
    const err = await storage.putPdfOnce(KEY, pdfB, sha256Hex(pdfB), { sourceSha256: "2".repeat(64) }).catch((e) => e);
    expect(err).toBeInstanceOf(DocumentConsistencyError);
    expect(err.kind).toBe("HASH_MISMATCH");
    expect(err.details).toMatchObject({ expectedSha256: sha256Hex(pdfB), existingSha256: sha256Hex(pdfA), existingSourceSha256: "1".repeat(64) });
    expect(s3.objects.get(KEY)!.body.equals(pdfA)).toBe(true);
    expect(s3.calls.filter((c) => c === "put")).toHaveLength(2); // the conditional one that failed; no unconditional put
    expect(metrics.counter("pdf_checksum_mismatch_total")).toBe(1);
  });

  it("does not trust custom metadata: forged sha256 metadata matching the new PDF is still rejected", async () => {
    // Object holds A's bytes but claims B's hash in metadata.
    s3.objects.set(KEY, { body: pdfA, metadata: { sha256: sha256Hex(pdfB) }, checksum: Buffer.from(sha256Hex(pdfA), "hex").toString("base64") });
    const err = await storage.putPdfOnce(KEY, pdfB, sha256Hex(pdfB)).catch((e) => e);
    expect(err).toBeInstanceOf(DocumentConsistencyError);
    expect(err.kind).toBe("METADATA_MISMATCH");
  });

  it("without an S3 checksum the existing bytes are downloaded and hashed", async () => {
    s3.objects.set(KEY, { body: pdfA, metadata: { sha256: sha256Hex(pdfA) } }); // legacy upload, no checksum
    expect((await storage.putPdfOnce(KEY, pdfA, sha256Hex(pdfA))).verification).toBe("EXISTING_HASH_MATCH");
    expect(s3.calls).toEqual(["put", "head", "get"]);
    const err = await storage.putPdfOnce(KEY, pdfB, sha256Hex(pdfB)).catch((e) => e);
    expect(err).toBeInstanceOf(DocumentConsistencyError);
  });

  it("an existing object without checksum and above the size bound is reported unverifiable", async () => {
    const big = Buffer.alloc(2 * 1024 * 1024, 1);
    s3.objects.set(KEY, { body: big, metadata: {} });
    const err = await storage.putPdfOnce(KEY, pdfA, sha256Hex(pdfA)).catch((e) => e);
    expect(err.kind).toBe("UNVERIFIABLE");
    expect(s3.calls).not.toContain("get");
  });

  it("S3 503 / throttling / timeouts propagate as transient errors and are classified for metrics", async () => {
    s3.putError = Object.assign(new Error("Service Unavailable"), { name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } });
    await expect(storage.putPdfOnce(KEY, pdfA, sha256Hex(pdfA))).rejects.toThrow("Service Unavailable");
    expect(metrics.counter("s3_errors_total", { op: "put", class: "server_error" })).toBe(1);
    expect(s3ErrorClass(Object.assign(new Error("x"), { name: "SlowDown", $metadata: { httpStatusCode: 503 } }))).toBe("throttled");
    expect(s3ErrorClass(Object.assign(new Error("x"), { name: "ThrottlingException" }))).toBe("throttled");
    expect(s3ErrorClass(Object.assign(new Error("x"), { name: "TimeoutError" }))).toBe("timeout");
    expect(s3.objects.size).toBe(0);
  });

  it("rejects a malformed expected hash before any network call", async () => {
    await expect(storage.putPdfOnce(KEY, pdfA, "XYZ")).rejects.toThrow("64 lowercase hex");
    expect(s3.calls).toHaveLength(0);
  });
});

describe("S3 client configuration", () => {
  it("sets bounded SDK attempts and connect/request timeouts (SDK default is no timeout)", async () => {
    const c = createS3Client("ap-south-1", { maxAttempts: 2, connectTimeoutMs: 1234, requestTimeoutMs: 5678 });
    expect(await c.config.maxAttempts()).toBe(2);
    const handler = c.config.requestHandler as unknown as { configProvider?: Promise<Record<string, unknown>>; config?: Record<string, unknown> };
    const cfg = handler.config ?? (await handler.configProvider);
    expect(cfg).toMatchObject({ connectionTimeout: 1234, requestTimeout: 5678, throwOnRequestTimeout: true });
    c.destroy();
  });
});
