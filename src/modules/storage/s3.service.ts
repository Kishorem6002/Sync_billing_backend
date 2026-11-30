import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { DocumentStorage, StoredObject } from "./storage.types";

export interface S3StorageConfig {
  bucket: string;
  sse: "AES256" | "aws:kms";
  kmsKeyId?: string;
}

/**
 * Private S3 (ap-south-1). Object Lock retention is the bucket default (configured in AWS,
 * decision B-09). Uploads are conditional (If-None-Match: *) so a retry can never replace a
 * stored invoice PDF; no code path deletes objects.
 */
export class S3DocumentStorage implements DocumentStorage {
  constructor(
    private readonly s3: S3Client,
    private readonly cfg: S3StorageConfig,
  ) {}

  async putPdfOnce(key: string, body: Buffer, sha256: string): Promise<StoredObject> {
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.cfg.bucket,
          Key: key,
          Body: body,
          ContentType: "application/pdf",
          IfNoneMatch: "*",
          ServerSideEncryption: this.cfg.sse,
          ...(this.cfg.sse === "aws:kms" && { SSEKMSKeyId: this.cfg.kmsKeyId }),
          ChecksumAlgorithm: "SHA256",
          Metadata: { sha256 },
        }),
      );
      return { key, sha256, created: true };
    } catch (e) {
      const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status !== 412 && (e as Error).name !== "PreconditionFailed") throw e;
      // Already uploaded by an earlier attempt: keep the stored object and its hash.
      const head = await this.s3.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      const stored = head.Metadata?.["sha256"];
      if (!stored || !/^[0-9a-f]{64}$/.test(stored)) throw new Error(`Existing object ${key} has no sha256 metadata`);
      return { key, sha256: stored, created: false };
    }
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
