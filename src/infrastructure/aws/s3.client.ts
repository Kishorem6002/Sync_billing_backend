import { S3Client } from "@aws-sdk/client-s3";

/** Credentials come from the standard AWS env vars (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY). */
export function createS3Client(region: string): S3Client {
  return new S3Client({ region, maxAttempts: 3 });
}
