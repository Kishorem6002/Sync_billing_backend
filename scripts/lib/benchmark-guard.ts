/**
 * Benchmark target guard. Every script that writes to, resets or loads a database, Redis or S3
 * calls guardBenchmark() (or assertBenchmarkTarget() + verifyBenchmarkDatabase()) BEFORE its
 * first connection. It refuses to run unless the operator has explicitly named a disposable
 * benchmark environment and every resolved target matches that declaration exactly.
 *
 * IMPORT THIS MODULE FIRST. It snapshots process.env at import time, before any module
 * (src/shared/config/env.ts loads `.env` via dotenv/config; test setup loads `.env.test`) can add
 * values from files. The confirmation must come from that snapshot, i.e. from the shell that
 * launched the script, never from a dotenv file.
 *
 * Required configuration (all explicit; there are no defaults and no fallbacks):
 *   SB_BENCHMARK_CONFIRM       = I_UNDERSTAND_THIS_TARGETS_A_DISPOSABLE_BENCHMARK_ENVIRONMENT  (shell only)
 *   Database targets:
 *     SB_BENCHMARK_DB_HOSTS    comma list of host:port allowed for the benchmark database
 *     SB_BENCHMARK_DB_NAME     the exact database name (a name containing "test" proves nothing)
 *     SB_BENCHMARK_DB_MARKER   secret-free token (>= 16 chars). The database must carry the comment
 *                              COMMENT ON DATABASE <name> IS 'sync-billing-benchmark:<token>'
 *                              which is checked with one read-only query before any write.
 *   Redis targets:
 *     SB_BENCHMARK_REDIS_HOSTS comma list of host:port allowed for the benchmark Redis
 *   S3 targets:
 *     SB_BENCHMARK_S3_BUCKETS  comma list of allowed buckets
 *     SB_BENCHMARK_S3_REGIONS  comma list of allowed regions
 *     SB_BENCHMARK_S3_ROLE_ARNS comma list of allowed role ARNs (required when S3_ROLE_ARN is set)
 *
 * Refuses when: APP_ENV/NODE_ENV says production or staging; any allowlist is missing, empty or
 * contains a wildcard; a URL cannot be parsed, names several hosts, or overrides its host through
 * query parameters; libpq PG* variables could redirect the connection; DATABASE_URL / REDIS_URL
 * (used by child processes and loadEnv) disagree with the benchmark target; or the database
 * marker does not match.
 */
import pg from "pg";

/** Environment as the shell provided it, before any dotenv file was loaded. */
const STARTUP_ENV: Readonly<Record<string, string | undefined>> = Object.freeze({ ...process.env });

export const BENCHMARK_CONFIRMATION = "I_UNDERSTAND_THIS_TARGETS_A_DISPOSABLE_BENCHMARK_ENVIRONMENT";
export const DB_MARKER_PREFIX = "sync-billing-benchmark:";
const FORBIDDEN_ENVS = new Set(["production", "prod", "staging", "stage"]);
const PG_REDIRECT_VARS = ["PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGSERVICE", "PGSERVICEFILE"];

export class BenchmarkGuardError extends Error {
  override name = "BenchmarkGuardError";
}

export interface BenchmarkRequirements {
  /** Script name, printed with the resolved target. */
  script: string;
  /** PostgreSQL URL the script will connect to (and pass to child processes). */
  databaseUrl?: string;
  /** Redis URL the script will connect to (and pass to child processes). */
  redisUrl?: string;
  /** S3 target the script will write to. */
  s3?: { bucket: string; region: string; roleArn?: string | undefined };
}

export interface ResolvedBenchmarkTarget {
  script: string;
  database?: { host: string; port: number; name: string };
  redis?: { host: string; port: number; db: number; tls: boolean };
  s3?: { bucket: string; region: string; assumedRole: boolean };
}

type Env = Record<string, string | undefined>;

function refuse(msg: string): never {
  throw new BenchmarkGuardError(`Benchmark guard refused to run: ${msg}`);
}

function allowlist(env: Env, name: string, normalize: (v: string) => string = (v) => v): Set<string> {
  const raw = env[name];
  if (!raw || !raw.trim()) return refuse(`${name} is required and must list the allowed benchmark targets explicitly`);
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) return refuse(`${name} is empty`);
  for (const i of items) if (/[*?]/.test(i)) refuse(`${name} must not contain wildcards (${i})`);
  return new Set(items.map(normalize));
}

const hostKey = (host: string, port: number) => `${host.toLowerCase()}:${port}`;
const normalizeHostEntry = (defaultPort: number) => (entry: string) => {
  const m = /^\[?([^\]]+?)\]?(?::(\d{1,5}))?$/.exec(entry);
  if (!m) return refuse(`invalid host allowlist entry "${entry}"`);
  return hostKey(m[1]!, m[2] ? Number(m[2]) : defaultPort);
};

function parseUrl(raw: string, what: string): URL {
  try {
    return new URL(raw);
  } catch {
    return refuse(`${what} is not a valid URL`);
  }
}

function checkEnvironmentName(env: Env) {
  for (const k of ["APP_ENV", "NODE_ENV"]) {
    const v = env[k]?.trim().toLowerCase();
    if (v && FORBIDDEN_ENVS.has(v)) refuse(`${k}=${v}; benchmarks never run with a production or staging environment name`);
  }
}

function checkDatabase(env: Env, url: string): NonNullable<ResolvedBenchmarkTarget["database"]> {
  const u = parseUrl(url, "database URL");
  if (u.protocol !== "postgresql:" && u.protocol !== "postgres:") refuse(`database URL must use postgresql:// (got ${u.protocol})`);
  // libpq-style multi-host lists ("h1,h2") and ?host= / ?hostaddr= / ?service= overrides make the
  // real target ambiguous, as do PG* variables that pg reads when a URL part is missing.
  if (u.host.includes(",")) refuse("database URL must name exactly one host");
  if (!u.hostname) refuse("database URL must name its host explicitly");
  for (const p of ["host", "hostaddr", "port", "dbname", "service"])
    if (u.searchParams.has(p)) refuse(`database URL must not override "${p}" via query parameters`);
  for (const v of PG_REDIRECT_VARS) if (env[v]) refuse(`${v} is set; unset libpq variables so the URL alone decides the target`);
  const name = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!name || name.includes("/")) refuse("database URL must name exactly one database");
  const port = u.port ? Number(u.port) : 5432;
  const host = u.hostname.replace(/^\[|\]$/g, "");

  const hosts = allowlist(env, "SB_BENCHMARK_DB_HOSTS", normalizeHostEntry(5432));
  if (!hosts.has(hostKey(host, port))) refuse(`database host ${hostKey(host, port)} is not in SB_BENCHMARK_DB_HOSTS`);
  const expected = env["SB_BENCHMARK_DB_NAME"]?.trim();
  if (!expected) refuse("SB_BENCHMARK_DB_NAME is required (the exact disposable database name)");
  if (name !== expected) refuse(`database name "${name}" does not equal SB_BENCHMARK_DB_NAME`);
  const marker = env["SB_BENCHMARK_DB_MARKER"]?.trim() ?? "";
  if (marker.length < 16) refuse("SB_BENCHMARK_DB_MARKER is required (at least 16 characters)");

  // loadEnv() and spawned API/worker processes read DATABASE_URL: it must be the same target.
  const appUrl = env["DATABASE_URL"];
  if (appUrl !== undefined && appUrl !== url) refuse("DATABASE_URL differs from the benchmark database URL (inconsistent targets)");
  return { host, port, name };
}

function checkRedis(env: Env, url: string): NonNullable<ResolvedBenchmarkTarget["redis"]> {
  const u = parseUrl(url, "Redis URL");
  if (u.protocol !== "redis:" && u.protocol !== "rediss:") refuse(`Redis URL must use redis:// or rediss:// (got ${u.protocol})`);
  if (!u.hostname || u.host.includes(",")) refuse("Redis URL must name exactly one host");
  const port = u.port ? Number(u.port) : 6379;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const dbPath = u.pathname.replace(/^\//, "");
  if (dbPath && !/^\d{1,2}$/.test(dbPath)) refuse("Redis URL database index must be a number");
  const hosts = allowlist(env, "SB_BENCHMARK_REDIS_HOSTS", normalizeHostEntry(6379));
  if (!hosts.has(hostKey(host, port))) refuse(`Redis host ${hostKey(host, port)} is not in SB_BENCHMARK_REDIS_HOSTS`);
  const appUrl = env["REDIS_URL"];
  if (appUrl !== undefined && appUrl !== url) refuse("REDIS_URL differs from the benchmark Redis URL (inconsistent targets)");
  return { host, port, db: dbPath ? Number(dbPath) : 0, tls: u.protocol === "rediss:" };
}

function checkS3(env: Env, s3: NonNullable<BenchmarkRequirements["s3"]>): NonNullable<ResolvedBenchmarkTarget["s3"]> {
  if (!s3.bucket?.trim()) refuse("S3 bucket is not configured");
  if (!s3.region?.trim()) refuse("S3 region is not configured");
  const buckets = allowlist(env, "SB_BENCHMARK_S3_BUCKETS");
  if (!buckets.has(s3.bucket)) refuse(`S3 bucket "${s3.bucket}" is not in SB_BENCHMARK_S3_BUCKETS`);
  const regions = allowlist(env, "SB_BENCHMARK_S3_REGIONS", (v) => v.toLowerCase());
  if (!regions.has(s3.region.toLowerCase())) refuse(`S3 region "${s3.region}" is not in SB_BENCHMARK_S3_REGIONS`);
  if (s3.roleArn) {
    const roles = allowlist(env, "SB_BENCHMARK_S3_ROLE_ARNS");
    if (!roles.has(s3.roleArn)) refuse("S3_ROLE_ARN is not in SB_BENCHMARK_S3_ROLE_ARNS");
  }
  // A custom endpoint would send the traffic somewhere the allowlist does not describe.
  for (const v of ["AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_S3"])
    if (env[v]) refuse(`${v} is set; benchmark S3 targets must be described by bucket and region only`);
  return { bucket: s3.bucket, region: s3.region, assumedRole: !!s3.roleArn };
}

/**
 * Synchronous, connection-free checks. Throws BenchmarkGuardError on any problem. Pass `env` only
 * in tests; scripts use the live environment plus the startup snapshot for the confirmation.
 */
export function assertBenchmarkTarget(req: BenchmarkRequirements, env: Env = process.env, startupEnv: Env = STARTUP_ENV): ResolvedBenchmarkTarget {
  if (!req.databaseUrl && !req.redisUrl && !req.s3) refuse("no benchmark target declared");
  if (startupEnv["SB_BENCHMARK_CONFIRM"] !== BENCHMARK_CONFIRMATION) {
    refuse(`set SB_BENCHMARK_CONFIRM=${BENCHMARK_CONFIRMATION} in the shell that launches the script (dotenv files are not accepted)`);
  }
  checkEnvironmentName(env);
  const out: ResolvedBenchmarkTarget = { script: req.script };
  if (req.databaseUrl !== undefined) out.database = checkDatabase(env, req.databaseUrl);
  if (req.redisUrl !== undefined) out.redis = checkRedis(env, req.redisUrl);
  if (req.s3) out.s3 = checkS3(env, req.s3);
  return out;
}

/**
 * Positive identification: one read-only query confirms the connected database carries the
 * operator's benchmark marker. A production database never has it, whatever its name.
 */
export async function verifyBenchmarkDatabase(databaseUrl: string, env: Env = process.env): Promise<void> {
  const expectedName = env["SB_BENCHMARK_DB_NAME"]?.trim();
  const marker = env["SB_BENCHMARK_DB_MARKER"]?.trim();
  if (!expectedName || !marker) refuse("SB_BENCHMARK_DB_NAME and SB_BENCHMARK_DB_MARKER are required");
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    application_name: "sb-benchmark-guard",
  });
  try {
    await client.connect();
    const { rows } = await client.query<{ db: string; marker: string | null; ro: string }>(
      `SELECT current_database() AS db,
              shobj_description(d.oid, 'pg_database') AS marker,
              current_setting('transaction_read_only') AS ro
         FROM pg_database d WHERE d.datname = current_database()`,
    );
    const row = rows[0];
    if (!row || row.db !== expectedName) refuse("connected database name does not equal SB_BENCHMARK_DB_NAME");
    if (row.marker !== `${DB_MARKER_PREFIX}${marker}`) {
      refuse(`database is not marked as a disposable benchmark database (expected COMMENT ON DATABASE ... IS '${DB_MARKER_PREFIX}<SB_BENCHMARK_DB_MARKER>')`);
    }
  } catch (e) {
    if (e instanceof BenchmarkGuardError) throw e;
    refuse(`could not verify the benchmark database marker (${(e as Error).message})`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Prints the resolved target (never credentials, passwords or full URLs). */
export function printBenchmarkTarget(t: ResolvedBenchmarkTarget): void {
  const lines = [`[benchmark-guard] ${t.script}: target verified`];
  if (t.database) lines.push(`  database : ${t.database.host}:${t.database.port}/${t.database.name} (marker verified)`);
  if (t.redis) lines.push(`  redis    : ${t.redis.host}:${t.redis.port} db=${t.redis.db}${t.redis.tls ? " tls" : ""}`);
  if (t.s3) lines.push(`  s3       : bucket=${t.s3.bucket} region=${t.s3.region} assumedRole=${t.s3.assumedRole ? "yes" : "no"}`);
  // eslint-disable-next-line no-console
  console.log(lines.join("\n"));
}

/** Static checks, database marker verification (when a database is declared), then prints the target. */
export async function guardBenchmark(req: BenchmarkRequirements): Promise<ResolvedBenchmarkTarget> {
  const target = assertBenchmarkTarget(req);
  if (req.databaseUrl !== undefined) await verifyBenchmarkDatabase(req.databaseUrl);
  printBenchmarkTarget(target);
  return target;
}
