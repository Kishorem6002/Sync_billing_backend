import { S3Client } from "@aws-sdk/client-s3";
import { fromEnv, fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import type { Env } from "../../shared/config/env";

type AwsCredentialIdentityProvider = ReturnType<typeof fromTemporaryCredentials>;
type SourceCredentials = NonNullable<Parameters<typeof fromTemporaryCredentials>[0]["masterCredentials"]>;

export interface S3ClientOptions {
  /** SDK attempts per call (standard retry mode: throttling, 5xx and network errors only). */
  maxAttempts?: number;
  connectTimeoutMs?: number;
  /** Whole request/response budget for one attempt. */
  requestTimeoutMs?: number;
  /** Overrides the SDK default credential chain (used for the assumed-role provider). */
  credentials?: AwsCredentialIdentityProvider;
}

/**
 * Timeouts: the SDK default is no timeout at all, so one hung socket could pin a PDF worker slot
 * indefinitely. Retry budget: at most `maxAttempts` SDK attempts per call; BullMQ then retries the
 * whole PDF job (attempts in queue.registry.ts). The worst case is bounded and multiplicative
 * (SDK attempts x job attempts), never an open-ended loop. Permanent errors (403, 404, 412) are
 * not retried by the SDK's standard retry strategy.
 *
 * Without `credentials` the SDK default chain is used (local development and tests only; env
 * validation requires S3_ROLE_ARN in production and staging).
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
    ...(opts.credentials && { credentials: opts.credentials }),
  });
}

/** Role sessions last one hour (the IAM default maximum session duration). */
export const S3_ROLE_SESSION_SECONDS = 3600;

export interface AssumeRoleCredentialsOptions {
  region: string;
  roleArn: string;
  roleSessionName: string;
  maxAttempts?: number;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Long-term source credentials for sts:AssumeRole. Default: AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY only. */
  sourceCredentials?: SourceCredentials;
  /** Replaces the STS HTTP handler (tests). */
  stsRequestHandler?: unknown;
}

/**
 * Temporary credentials for `roleArn` via sts:AssumeRole.
 *
 * - Source credentials come from the environment variables only (fromEnv), never from the SDK's
 *   default chain (profiles, SSO, instance metadata), so a missing key fails loudly instead of
 *   silently authenticating as some other identity.
 * - The provider itself does not cache. The S3Client that owns it memoizes the result and calls
 *   STS again only when the credentials are within 5 minutes of expiry, so one long-lived client
 *   makes roughly one STS call per session hour and concurrent requests share one refresh.
 * - A failed AssumeRole fails the S3 call with the STS error. There is no fallback identity.
 */
export function createAssumeRoleCredentials(o: AssumeRoleCredentialsOptions): AwsCredentialIdentityProvider {
  return fromTemporaryCredentials({
    params: { RoleArn: o.roleArn, RoleSessionName: o.roleSessionName, DurationSeconds: S3_ROLE_SESSION_SECONDS },
    masterCredentials: o.sourceCredentials ?? fromEnv(),
    clientConfig: {
      region: o.region,
      maxAttempts: o.maxAttempts ?? 3,
      requestHandler: (o.stsRequestHandler ?? {
        connectionTimeout: o.connectTimeoutMs ?? 3_000,
        requestTimeout: o.requestTimeoutMs ?? 20_000,
        throwOnRequestTimeout: true,
      }) as never,
    },
  });
}

/**
 * The process's S3 client, built from validated configuration. With S3_ROLE_ARN every S3
 * operation (uploads, HeadObject, GetObject, presigned URLs) is signed with the assumed role's
 * temporary credentials. Build it once per process and share it.
 */
export function createS3ClientFromEnv(
  env: Pick<Env, "AWS_REGION" | "S3_ROLE_ARN" | "S3_ROLE_SESSION_NAME" | "S3_MAX_ATTEMPTS" | "S3_CONNECT_TIMEOUT_MS" | "S3_REQUEST_TIMEOUT_MS">,
  deps: Pick<AssumeRoleCredentialsOptions, "sourceCredentials" | "stsRequestHandler"> = {},
): S3Client {
  const timeouts = { maxAttempts: env.S3_MAX_ATTEMPTS, connectTimeoutMs: env.S3_CONNECT_TIMEOUT_MS, requestTimeoutMs: env.S3_REQUEST_TIMEOUT_MS };
  const credentials = env.S3_ROLE_ARN
    ? createAssumeRoleCredentials({ region: env.AWS_REGION, roleArn: env.S3_ROLE_ARN, roleSessionName: env.S3_ROLE_SESSION_NAME, ...timeouts, ...deps })
    : undefined;
  return createS3Client(env.AWS_REGION, { ...timeouts, ...(credentials && { credentials }) });
}
