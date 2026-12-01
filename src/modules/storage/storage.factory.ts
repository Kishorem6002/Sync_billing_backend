import { createS3Client } from "../../infrastructure/aws/s3.client";
import type { Env } from "../../shared/config/env";
import { FilesystemDocumentStorage } from "./filesystem-storage.service";
import { S3DocumentStorage } from "./s3.service";
import type { DocumentStorage } from "./storage.types";

/** S3 in every deployed environment (env validation enforces it); write-once files for local tests. */
export function createDocumentStorage(env: Env): DocumentStorage {
  if (env.DOCUMENT_STORAGE_DRIVER === "filesystem") return new FilesystemDocumentStorage(env.DOCUMENT_STORAGE_DIR);
  const s3 = createS3Client(env.AWS_REGION, {
    maxAttempts: env.S3_MAX_ATTEMPTS,
    connectTimeoutMs: env.S3_CONNECT_TIMEOUT_MS,
    requestTimeoutMs: env.S3_REQUEST_TIMEOUT_MS,
  });
  return new S3DocumentStorage(s3, { bucket: env.S3_INVOICES_BUCKET, sse: env.S3_SSE, kmsKeyId: env.S3_KMS_KEY_ID, maxObjectBytes: env.PDF_MAX_BYTES });
}
