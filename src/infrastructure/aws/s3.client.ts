import { S3Client } from "@aws-sdk/client-s3";

export interface S3ClientOptions {
  /** SDK attempts per call (standard retry mode: throttling, 5xx and network errors only). */
  maxAttempts?: number;
  connectTimeoutMs?: number;
  /** Whole request/response budget for one attempt. */
  requestTimeoutMs?: number;
}

/**
 * Credentials come from the standard AWS env vars (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY).
 *
 * Timeouts: the SDK default is no timeout at all, so one hung socket could pin a PDF worker slot
 * indefinitely. Retry budget: at most `maxAttempts` SDK attempts per call; BullMQ then retries the
 * whole PDF job (attempts in queue.registry.ts). The worst case is bounded and multiplicative
 * (SDK attempts x job attempts), never an open-ended loop. Permanent errors (403, 404, 412) are
 * not retried by the SDK's standard retry strategy.
 */
export function createS3Client(region: string, opts: S3ClientOptions = {}): S3Client {
  return new S3Client({
    region,
    maxAttempts: opts.maxAttempts ?? 3,
    retryMode: "standard",
    requestHandler: {
      connectionTimeout: opts.connectTimeoutMs ?? 3_000,
      requestTimeout: opts.requestTimeoutMs ?? 20_000,
      throwOnRequestTimeout: true,
    },
  });
}
