import type { PrismaClient } from "../../generated/prisma/client";

/** Interactive transaction client. Repositories accept this so they compose inside one transaction. */
export type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

export interface TxOptions {
  /** Max wait for a row lock before failing (keeps contention bounded). */
  lockTimeoutMs?: number;
  /** Total transaction time budget. */
  timeoutMs?: number;
}

/**
 * Runs `fn` in a short READ COMMITTED transaction with bounded lock waits.
 * Never perform network I/O (HTTP, S3, PDF) inside `fn`.
 */
export async function withTransaction<T>(db: PrismaClient, fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  const lockTimeout = opts.lockTimeoutMs ?? 5_000;
  return db.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeout)}ms'`);
      return fn(tx);
    },
    { maxWait: 5_000, timeout: opts.timeoutMs ?? 10_000, isolationLevel: "ReadCommitted" },
  );
}

/** Postgres error helpers (driver-adapter errors carry the SQLSTATE in different places). */
export function pgErrorCode(e: unknown): string | undefined {
  const err = e as {
    code?: string;
    meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string; code?: string } } };
    cause?: { code?: string };
  };
  return (
    err?.meta?.driverAdapterError?.cause?.originalCode ??
    err?.meta?.code ??
    err?.cause?.code ??
    (typeof err?.code === "string" && /^[0-9A-Z]{5}$/.test(err.code) ? err.code : undefined)
  );
}

export const isUniqueViolation = (e: unknown) => pgErrorCode(e) === "23505" || (e as { code?: string })?.code === "P2002";
export const isExclusionViolation = (e: unknown) =>
  pgErrorCode(e) === "23P01" || String((e as Error)?.message ?? "").includes("invoice_reservation_no_overlap");
