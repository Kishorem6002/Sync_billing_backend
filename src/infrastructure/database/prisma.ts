import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "../../generated/prisma/client";
import { metrics } from "../monitoring/metrics";

export type Db = PrismaClient;

/** Pool behind each client, kept so its usage can be reported (total / idle / waiting). */
const pools = new WeakMap<PrismaClient, pg.Pool>();

/** Fixed pool timeouts (pool size comes from DB_POOL_MAX). Exported for the capacity snapshot. */
export const DB_POOL_SETTINGS = {
  idleTimeoutMs: 30_000,
  connectionTimeoutMs: 5_000,
  statementTimeoutMs: 15_000,
  idleInTransactionSessionTimeoutMs: 30_000,
} as const;

export function createPrisma(databaseUrl: string, poolMax: number): PrismaClient {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: poolMax,
    idleTimeoutMillis: DB_POOL_SETTINGS.idleTimeoutMs,
    // Bounded wait for a pooled connection; exhaustion surfaces as an error, never a hang.
    connectionTimeoutMillis: DB_POOL_SETTINGS.connectionTimeoutMs,
    // Guard rail: no single statement may run away with a connection.
    statement_timeout: DB_POOL_SETTINGS.statementTimeoutMs,
    // A connection left idle inside an open transaction (e.g. a crashed caller) is reclaimed.
    idle_in_transaction_session_timeout: DB_POOL_SETTINGS.idleInTransactionSessionTimeoutMs,
    application_name: "sync-billing",
    // The adapter sends DateTime parameters without a UTC offset, so PostgreSQL reads them in
    // the session time zone. Pin the session to UTC so every stored instant is correct
    // regardless of the server's configured TimeZone (a local install may be Asia/Calcutta).
    options: "-c TimeZone=UTC",
  });
  const adapter = new PrismaPg(pool, {
    disposeExternalPool: true,
    onPoolError: () => metrics.inc("db_pool_idle_client_errors_total"),
  });
  const client = new PrismaClient({ adapter });
  pools.set(client, pool);
  return client;
}

/** Current pool usage for gauges and health diagnostics. */
export function dbPoolStats(db: PrismaClient): { max: number; total: number; idle: number; waiting: number } | undefined {
  const pool = pools.get(db);
  if (!pool) return undefined;
  return { max: pool.options.max ?? 0, total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
}

export function recordDbPoolGauges(db: PrismaClient, labels: Record<string, string>) {
  const s = dbPoolStats(db);
  if (!s) return;
  metrics.gauge("db_pool_max", s.max, labels);
  metrics.gauge("db_pool_total", s.total, labels);
  metrics.gauge("db_pool_in_use", s.total - s.idle, labels);
  metrics.gauge("db_pool_waiting", s.waiting, labels);
}
