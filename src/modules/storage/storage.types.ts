export interface StoredObject {
  key: string;
  /** SHA-256 (hex) of the bytes actually stored under `key`. */
  sha256: string;
  /** false when the key already existed (idempotent retry after a crash). */
  created: boolean;
  /**
   * UPLOADED: this call wrote the object (S3 verified the supplied checksum against the bytes).
   * EXISTING_HASH_MATCH: the key already existed and its independently established content hash
   * equals the hash of the PDF this call would have written.
   */
  verification: "UPLOADED" | "EXISTING_HASH_MATCH";
}

export interface PutPdfOptions {
  /** SHA-256 of the rendered HTML; stored as metadata for operator diagnostics only (never trusted for acceptance). */
  sourceSha256?: string;
}

export interface DocumentStorage {
  /**
   * Write-once upload. Never overwrites an existing object. When the key already exists, the
   * existing object is accepted only if its actual content hash equals `sha256`; otherwise a
   * DocumentConsistencyError is thrown.
   */
  putPdfOnce(key: string, body: Buffer, sha256: string, opts?: PutPdfOptions): Promise<StoredObject>;
  /** Short-lived, read-only link. */
  presignedGetUrl(key: string, filename: string, ttlSeconds: number): Promise<{ url: string; expiresAt: Date }>;
  /**
   * Write-once upload of a non-PDF object (branding images), with the same never-overwrite and
   * hash-verification contract as putPdfOnce. Optional so narrow test doubles stay valid; both
   * real drivers implement it.
   */
  putObjectOnce?(key: string, body: Buffer, sha256: string, contentType: string): Promise<StoredObject>;
  /** Reads a whole object, refusing anything larger than `maxBytes`. */
  getObject?(key: string, maxBytes: number): Promise<Buffer>;
  /**
   * Test-invoice purge only (development/staging; the caller validates the key against the
   * document key rules first). Removes every stored version of exactly `key` and verifies that
   * none remains. Never bypasses Object Lock or retention: a protected version makes this throw.
   * Resolves "NOT_FOUND" when nothing was stored (already deleted). Optional so narrow test
   * doubles stay valid; both real drivers implement it.
   */
  deleteTestObject?(key: string): Promise<"DELETED" | "NOT_FOUND">;
}

/**
 * A test-purge storage call failed. Keeps the original SDK error as `cause` plus the fields an
 * operator needs to tell which permission or protection refused it (e.g. AccessDenied on
 * ListObjectVersions = missing s3:ListBucketVersions; on DeleteObject = missing
 * s3:DeleteObjectVersion, or Object Lock retention / legal hold).
 */
export class StorageDeleteError extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  readonly requestId?: string;

  constructor(
    readonly operation: "ListObjectVersions" | "DeleteObject" | "VerifyDeleted",
    readonly key: string,
    cause: unknown,
    readonly versionId?: string,
  ) {
    const meta = (cause as { $metadata?: { httpStatusCode?: number; requestId?: string } } | undefined)?.$metadata;
    const code = (cause as Error | undefined)?.name || "Error";
    const detail = (cause as Error | undefined)?.message || String(cause);
    super(
      `${operation} ${key}${versionId ? ` (version ${versionId})` : ""} failed: ${code}${meta?.httpStatusCode ? ` (HTTP ${meta.httpStatusCode})` : ""}: ${detail}`,
      { cause },
    );
    this.name = "StorageDeleteError";
    this.code = code;
    if (meta?.httpStatusCode !== undefined) this.httpStatus = meta.httpStatusCode;
    if (meta?.requestId !== undefined) this.requestId = meta.requestId;
  }

  /** One line for test_invoice_purge.last_error. */
  summary(): string {
    const cause = this.cause as Error | undefined;
    return (
      `${this.code}${this.httpStatus ? ` (HTTP ${this.httpStatus})` : ""} on ${this.operation} ${this.key}` +
      `${this.versionId ? ` version ${this.versionId}` : ""}${this.requestId ? ` [requestId ${this.requestId}]` : ""}` +
      `${cause?.message ? `: ${cause.message}` : ""}`
    );
  }
}

/** The stored object exceeds the caller's limit (never read into memory beyond it). */
export class ObjectTooLargeError extends Error {
  constructor(
    readonly key: string,
    readonly limit: number,
  ) {
    super(`Object ${key} exceeds ${limit} bytes`);
    this.name = "ObjectTooLargeError";
  }
}

/**
 * A stored financial document does not match what this system would store for it now. Never
 * retried automatically and never resolved by overwriting: an operator must investigate
 * (see docs/system-design/failure-injection-runbook.md, "S3 consistency error").
 */
export class DocumentConsistencyError extends Error {
  constructor(
    readonly kind: "HASH_MISMATCH" | "METADATA_MISMATCH" | "UNVERIFIABLE",
    message: string,
    readonly details: { key: string; expectedSha256?: string; existingSha256?: string; existingSourceSha256?: string; newSourceSha256?: string },
  ) {
    super(message);
    this.name = "DocumentConsistencyError";
  }
}

/** The renderer produced more bytes than PDF_MAX_BYTES. Permanent for the same document and template. */
export class DocumentTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly limit: number,
  ) {
    super(`Rendered PDF is ${bytes} bytes, above the ${limit}-byte limit`);
    this.name = "DocumentTooLargeError";
  }
}
