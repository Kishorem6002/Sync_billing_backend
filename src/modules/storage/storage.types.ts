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
