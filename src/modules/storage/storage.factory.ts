import { createS3ClientFromEnv } from "../../infrastructure/aws/s3.client";
import type { Env } from "../../shared/config/env";
import { FilesystemDocumentStorage } from "./filesystem-storage.service";
import { S3DocumentStorage } from "./s3.service";
import type { DocumentStorage } from "./storage.types";

/** S3 in every deployed environment (env validation enforces it); write-once files for local tests. */
export function createDocumentStorage(env: Env): DocumentStorage {
  if (env.DOCUMENT_STORAGE_DRIVER === "filesystem") return new FilesystemDocumentStorage(env.DOCUMENT_STORAGE_DIR);
  // One client per process (API and worker each call this once at startup); with S3_ROLE_ARN it
  // signs every S3 operation with the assumed role's temporary credentials.
  const s3 = createS3ClientFromEnv(env);
  return new S3DocumentStorage(s3, { bucket: env.S3_INVOICES_BUCKET, sse: env.S3_SSE, kmsKeyId: env.S3_KMS_KEY_ID, maxObjectBytes: env.PDF_MAX_BYTES });
}
