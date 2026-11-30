export interface StoredObject {
  key: string;
  sha256: string;
  /** false when an identical key already existed (idempotent retry after a crash). */
  created: boolean;
}

export interface DocumentStorage {
  /** Write-once upload. Never overwrites an existing object. */
  putPdfOnce(key: string, body: Buffer, sha256: string): Promise<StoredObject>;
  /** Short-lived, read-only link. */
  presignedGetUrl(key: string, filename: string, ttlSeconds: number): Promise<{ url: string; expiresAt: Date }>;
}
