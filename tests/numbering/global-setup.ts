/**
 * Creates two disposable databases on a LOCAL PostgreSQL server and drops them after the run:
 *   - "full":   every migration applied (current schema)
 *   - "legacy": every migration EXCEPT 20261207000000 (pre-Phase-2 schema), for the upgrade test
 *
 * Safety: the server comes from NUMBERING_TEST_PG_URL or TEST_DATABASE_URL (.env.test). The host
 * must be 127.0.0.1/localhost/::1, databases are always new random names (sb_numbering_<hex>), and
 * only those names are ever dropped. No existing database is touched. When no server is
 * configured or reachable, DB tests are skipped and reported as NOT executed.
 *
 * Migrations are applied by executing each migration.sql in order (the same SQL prisma migrate
 * deploy runs), never against any non-disposable database.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";

const NEW_MIGRATION = "20261207000000_numbering_six_digit_streams";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

declare module "vitest" {
  export interface ProvidedContext {
    numberingDb: { fullUrl: string; legacyUrl: string; newMigrationSql: string } | null;
    numberingDbSkipReason: string;
  }
}

function serverUrl(): string | undefined {
  if (process.env["NUMBERING_TEST_PG_URL"]) return process.env["NUMBERING_TEST_PG_URL"];
  if (process.env["TEST_DATABASE_URL"]) return process.env["TEST_DATABASE_URL"];
  if (existsSync(".env.test")) {
    const m = /^TEST_DATABASE_URL=(.*)$/m.exec(readFileSync(".env.test", "utf8"));
    if (m) return m[1]!.trim();
  }
  return undefined;
}

const withDb = (base: string, db: string) => {
  const u = new URL(base);
  u.pathname = `/${db}`;
  return u.toString();
};

function migrationSql(): { name: string; sql: string }[] {
  const dir = join("prisma", "migrations");
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name, "migration.sql"), "utf8") }));
}

async function exec(url: string, sql: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

export default async function setup(project: TestProject) {
  const base = serverUrl();
  const skip = (reason: string) => {
    project.provide("numberingDb", null);
    project.provide("numberingDbSkipReason", reason);
    return () => undefined;
  };
  if (!base) return skip("no NUMBERING_TEST_PG_URL / TEST_DATABASE_URL configured");
  const host = new URL(base).hostname;
  if (!LOCAL_HOSTS.has(host)) return skip(`refusing non-local PostgreSQL host ${host}`);

  const admin = withDb(base, "postgres");
  const suffix = randomBytes(6).toString("hex");
  const names = { full: `sb_numbering_${suffix}_full`, legacy: `sb_numbering_${suffix}_legacy` };
  try {
    await exec(admin, `CREATE DATABASE ${names.full}`);
    await exec(admin, `CREATE DATABASE ${names.legacy}`);
  } catch (e) {
    return skip(`local PostgreSQL not reachable (${(e as Error).message})`);
  }

  const all = migrationSql();
  const newOne = all.find((m) => m.name === NEW_MIGRATION);
  if (!newOne) throw new Error(`${NEW_MIGRATION} not found`);
  const fullUrl = withDb(base, names.full);
  const legacyUrl = withDb(base, names.legacy);
  for (const m of all) await exec(fullUrl, m.sql);
  for (const m of all) if (m.name !== NEW_MIGRATION) await exec(legacyUrl, m.sql);

  project.provide("numberingDb", { fullUrl, legacyUrl, newMigrationSql: newOne.sql });
  project.provide("numberingDbSkipReason", "");

  return async () => {
    for (const n of [names.full, names.legacy]) {
      await exec(admin, `DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => undefined);
    }
  };
}
