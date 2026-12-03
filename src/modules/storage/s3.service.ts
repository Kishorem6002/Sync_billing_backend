import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectVersionsCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createHash } from "node:crypto";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { sha256Hex } from "../../shared/security/hmac";
import {
  DocumentConsistencyError,
  ObjectTooLargeError,
  StorageDeleteError,
  type DocumentStorage,
  type PutPdfOptions,
  type StoredObject,
} from "./storage.types";

export interface S3StorageConfig {
  bucket: string;
  sse: "AES256" | "aws:kms";
  kmsKeyId?: string;
  /** Upper bound when an existing object must be downloaded to hash it (PDF_MAX_BYTES). */
  maxObjectBytes?: number;
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * SHA-256 of a downloaded object without holding it in memory: a streaming body (Node Readable,
 * as the SDK returns) is hashed chunk by chunk and aborted beyond `limit` bytes (also when S3 did
 * not report a Content-Length). Other body types fall back to one byte array, hashed in place.
 */
async function hashBody(body: unknown, limit: number, key: string): Promise<string> {
  const hash = createHash("sha256");
  if (body && typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function") {
    let bytes = 0;
    const stream = body as AsyncIterable<Uint8Array> & { destroy?: () => void };
    for await (const chunk of stream) {
      bytes += chunk.byteLength;
      if (bytes > limit) {
        stream.destroy?.();
        throw new DocumentConsistencyError("UNVERIFIABLE", `Existing object ${key} has no S3 checksum and exceeds ${limit} bytes`, { key });
      }
      hash.update(chunk);
    }
    return hash.digest("hex");
  }
  const bytes = await (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray();
  if (bytes.byteLength > limit)
    throw new DocumentConsistencyError("UNVERIFIABLE", `Existing object ${key} has no S3 checksum and exceeds ${limit} bytes`, { key });
  return hash.update(bytes).digest("hex");
}

const isPreconditionFailed = (e: unknown) =>
  (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 412 || (e as Error).name === "PreconditionFailed";

/** Low-cardinality error class for metrics. */
export function s3ErrorClass(e: unknown): string {
  const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  const name = (e as Error)?.name ?? "";
  if (status === 412) return "precondition_failed";
  if (status === 409) return "conflict";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429 || name === "SlowDown" || name === "ThrottlingException") return "throttled";
  if (status && status >= 500) return "server_error";
  if (name === "TimeoutError" || /timeout/i.test(name)) return "timeout";
  return status ? `http_${Math.floor(status / 100)}xx` : "network";
}

/**
 * Private S3 (ap-south-1). Object Lock retention is the bucket default (configured in AWS,
 * decision B-09). Uploads are conditional (If-None-Match: *) so a retry can never replace a
 * stored invoice PDF; no code path deletes objects.
 *
 * Integrity: the upload carries x-amz-checksum-sha256, so S3 rejects the request unless the
 * received bytes hash to exactly the value recorded in PostgreSQL. On 412 (key exists) the
 * existing object's content hash is established independently of custom metadata, from the
 * S3-computed full-object checksum or, if absent, by downloading and hashing the bytes.
 */
export class S3DocumentStorage implements DocumentStorage {
  constructor(
    private readonly s3: S3Client,
    private readonly cfg: S3StorageConfig,
  ) {}

  async putPdfOnce(key: string, body: Buffer, sha256: string, opts: PutPdfOptions = {}): Promise<StoredObject> {
    return this.putOnce(key, body, sha256, "application/pdf", opts);
  }

  /** Branding images: same conditional, checksum-verified, never-overwrite upload as PDFs. */
  async putObjectOnce(key: string, body: Buffer, sha256: string, contentType: string): Promise<StoredObject> {
    return this.putOnce(key, body, sha256, contentType, {});
  }

  /** Streams an object into memory, aborting beyond `maxBytes`. */
  async getObject(key: string, maxBytes: number): Promise<Buffer> {
    let obj;
    try {
      obj = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
    } catch (e) {
      metrics.inc("s3_errors_total", { op: "get", class: s3ErrorClass(e) });
      throw e;
    }
    if ((obj.ContentLength ?? 0) > maxBytes) throw new ObjectTooLargeError(key, maxBytes);
    if (!obj.Body) throw new Error(`Object ${key} returned no body`);
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of obj.Body as AsyncIterable<Uint8Array>) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        (obj.Body as { destroy?: () => void }).destroy?.();
        throw new ObjectTooLargeError(key, maxBytes);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, bytes);
  }

  /**
   * Deletes every version (and delete marker) of exactly `key`, then verifies none is left. On a
   * versioned bucket a plain DeleteObject would only hide the object behind a delete marker, so
   * versions are removed explicitly. BypassGovernanceRetention is never sent: a version under
   * Object Lock retention or legal hold fails the call (AccessDenied), and the purge stays pending.
   */
  async deleteTestObject(key: string): Promise<"DELETED" | "NOT_FOUND"> {
    const versions = await this.listExactVersions(key);
    if (versions.length === 0) return "NOT_FOUND";
    for (const versionId of versions) {
      try {
        await this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key, VersionId: versionId }));
      } catch (e) {
        metrics.inc("s3_errors_total", { op: "delete", class: s3ErrorClass(e) });
        throw new StorageDeleteError("DeleteObject", key, e, versionId);
      }
    }
    const left = await this.listExactVersions(key);
    if (left.length > 0) {
      const err = Object.assign(new Error(`S3 still holds ${left.length} version(s) of ${key} after deletion`), { name: "VersionsRemain" });
      throw new StorageDeleteError("VerifyDeleted", key, err);
    }
    return "DELETED";
  }

  /** Version ids (including delete markers and the "null" version of unversioned buckets) of exactly `key`. */
  private async listExactVersions(key: string): Promise<string[]> {
    const ids: string[] = [];
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    for (;;) {
      let r;
      try {
        r = await this.s3.send(new ListObjectVersionsCommand({ Bucket: this.cfg.bucket, Prefix: key, KeyMarker: keyMarker, VersionIdMarker: versionIdMarker }));
      } catch (e) {
        metrics.inc("s3_errors_total", { op: "list_versions", class: s3ErrorClass(e) });
        throw new StorageDeleteError("ListObjectVersions", key, e);
      }
      for (const v of [...(r.Versions ?? []), ...(r.DeleteMarkers ?? [])]) if (v.Key === key && v.VersionId) ids.push(v.VersionId);
      if (!r.IsTruncated) return ids;
      keyMarker = r.NextKeyMarker;
      versionIdMarker = r.NextVersionIdMarker;
    }
  }

  private async putOnce(key: string, body: Buffer, sha256: string, contentType: string, opts: PutPdfOptions): Promise<StoredObject> {
    if (!HEX64.test(sha256)) throw new Error("putPdfOnce: sha256 must be 64 lowercase hex characters");
    const started = performance.now();
    const object = contentType === "application/pdf" ? "pdf" : "asset";
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.cfg.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          IfNoneMatch: "*",
          ServerSideEncryption: this.cfg.sse,
          ...(this.cfg.sse === "aws:kms" && { SSEKMSKeyId: this.cfg.kmsKeyId }),
          ChecksumAlgorithm: "SHA256",
          // Precomputed from the exact buffer: S3 verifies it against the bytes it receives.
          ChecksumSHA256: Buffer.from(sha256, "hex").toString("base64"),
          Metadata: { sha256, ...(opts.sourceSha256 && { "source-sha256": opts.sourceSha256 }) },
        }),
      );
      metrics.observe("s3_put_ms", performance.now() - started, { outcome: "created" });
      metrics.inc("s3_put_total", { object, outcome: "created" });
      return { key, sha256, created: true, verification: "UPLOADED" };
    } catch (e) {
      if (!isPreconditionFailed(e)) {
        metrics.observe("s3_put_ms", performance.now() - started, { outcome: "error" });
        metrics.inc("s3_errors_total", { op: "put", class: s3ErrorClass(e) });
        metrics.inc("s3_put_total", { object, outcome: "error" });
        throw e;
      }
      metrics.inc("s3_precondition_failed_total");
    }

    // The key already exists (an earlier attempt uploaded it, or a concurrent duplicate job).
    const existing = await this.existingObjectHash(key);
    if (existing.sha256 !== sha256) {
      metrics.inc("pdf_checksum_mismatch_total");
      metrics.inc("s3_put_total", { object, outcome: "hash_mismatch" });
      throw new DocumentConsistencyError("HASH_MISMATCH", `Existing object ${key} has different content than the regenerated document`, {
        key,
        expectedSha256: sha256,
        existingSha256: existing.sha256,
        ...(existing.sourceSha256 && { existingSourceSha256: existing.sourceSha256 }),
        ...(opts.sourceSha256 && { newSourceSha256: opts.sourceSha256 }),
      });
    }
    metrics.inc("s3_put_total", { object, outcome: "existing_verified" });
    return { key, sha256, created: false, verification: "EXISTING_HASH_MATCH" };
  }

  /** Content hash of the stored object, never taken from custom metadata alone. */
  private async existingObjectHash(key: string): Promise<{ sha256: string; sourceSha256?: string }> {
    let head;
    try {
      head = await this.s3.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key, ChecksumMode: "ENABLED" }));
    } catch (e) {
      metrics.inc("s3_errors_total", { op: "head", class: s3ErrorClass(e) });
      throw e;
    }
    const metaSha = head.Metadata?.["sha256"];
    const sourceSha256 = head.Metadata?.["source-sha256"];
    let actual: string | undefined;
    // Single-part uploads carry a FULL_OBJECT checksum computed and verified by S3 itself.
    if (head.ChecksumSHA256 && head.ChecksumType !== "COMPOSITE" && !head.ChecksumSHA256.includes("-")) {
      actual = Buffer.from(head.ChecksumSHA256, "base64").toString("hex");
    } else {
      const limit = this.cfg.maxObjectBytes ?? 50 * 1024 * 1024;
      if ((head.ContentLength ?? 0) > limit) {
        throw new DocumentConsistencyError("UNVERIFIABLE", `Existing object ${key} has no S3 checksum and exceeds ${limit} bytes`, { key });
      }
      let obj;
      try {
        obj = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      } catch (e) {
        metrics.inc("s3_errors_total", { op: "get", class: s3ErrorClass(e) });
        throw e;
      }
      if (!obj.Body) throw new DocumentConsistencyError("UNVERIFIABLE", `Existing object ${key} returned no body`, { key });
      actual = await hashBody(obj.Body, limit, key);
    }
    if (!HEX64.test(actual)) throw new DocumentConsistencyError("UNVERIFIABLE", `Existing object ${key} has an unreadable checksum`, { key });
    if (metaSha !== undefined && metaSha !== actual) {
      metrics.inc("pdf_checksum_mismatch_total");
      throw new DocumentConsistencyError("METADATA_MISMATCH", `Existing object ${key}: sha256 metadata does not match its content`, {
        key,
        existingSha256: actual,
      });
    }
    return { sha256: actual, ...(sourceSha256 && { sourceSha256 }) };
  }

  async presignedGetUrl(key: string, filename: string, ttlSeconds: number) {
    const safeName = filename.replace(/[^A-Za-z0-9._-]/g, "_");
    const url = await getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        ResponseContentType: "application/pdf",
        ResponseContentDisposition: `inline; filename="${safeName}"`,
      }),
      { expiresIn: ttlSeconds },
    );
    return { url, expiresAt: new Date(Date.now() + ttlSeconds * 1000) };
  }
}
