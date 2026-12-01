import type { PrismaClient } from "../../generated/prisma/client";
import { metrics } from "../monitoring/metrics";

/** Interactive transaction client. Repositories accept this so they compose inside one transaction. */
export type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

export interface TxOptions {
  /** Max wait for a row lock before failing (keeps contention bounded). */
  lockTimeoutMs?: number;
  /** Total transaction time budget. */
  timeoutMs?: number;
  /** Low-cardinality metric label (e.g. "issue_invoice"). */
  name?: string;
}

/**
 * Runs `fn` in a short READ COMMITTED transaction with bounded lock waits.
 * Never perform network I/O (HTTP, S3, PDF) inside `fn`.
 */
export async function withTransaction<T>(db: PrismaClient, fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  const lockTimeout = opts.lockTimeoutMs ?? 5_000;
  const name = opts.name ?? "tx";
  const started = performance.now();
  try {
    const result = await db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeout)}ms'`);
        return fn(tx);
      },
      { maxWait: 5_000, timeout: opts.timeoutMs ?? 10_000, isolationLevel: "ReadCommitted" },
    );
    metrics.observe("db_tx_ms", performance.now() - started, { name, outcome: "commit" });
    return result;
  } catch (e) {
    metrics.observe("db_tx_ms", performance.now() - started, { name, outcome: "rollback" });
    const cls = classifyDbError(e);
    if (cls !== "other") metrics.inc("db_tx_errors_total", { name, class: cls });
    throw e;
  }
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

/**
 * Transient database failures that a later retry can resolve. None of them can have committed
 * anything: the whole transaction (including any number taken from a series) was rolled back.
 */
export type DbErrorClass = "lock_timeout" | "deadlock" | "serialization" | "statement_timeout" | "pool_timeout" | "connection" | "other";

export function classifyDbError(e: unknown): DbErrorClass {
  const code = pgErrorCode(e);
  if (code === "55P03") return "lock_timeout";
  if (code === "40P01") return "deadlock";
  if (code === "40001") return "serialization";
  if (code === "57014") return "statement_timeout";
  if (code && /^08/.test(code)) return "connection";
  if (code === "57P01" || code === "57P02" || code === "57P03") return "connection"; // admin shutdown / crash / cannot connect now
  const msg = String((e as Error)?.message ?? "");
  const prismaCode = (e as { code?: string })?.code;
  if (prismaCode === "P2024" || /timeout exceeded when trying to connect|Timed out fetching a new connection/i.test(msg)) return "pool_timeout";
  if (prismaCode === "P2028" || /Transaction API error|Unable to start a transaction/i.test(msg)) return "pool_timeout";
  if (/ECONNREFUSED|ECONNRESET|Connection terminated|server closed the connection|EPIPE/i.test(msg)) return "connection";
  return "other";
}
