import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { config } from "dotenv";
import { Client } from "pg";

/**
 * Prepares a dedicated PostgreSQL test database: creates it if missing, wipes it, and
 * applies the real migrations (including constraints and triggers). Refuses to touch any
 * database whose name does not contain "test".
 */
export default async function setup() {
  if (existsSync(".env.test")) config({ path: ".env.test", quiet: true });
  const url = process.env["TEST_DATABASE_URL"];
  if (!url) {
    console.warn("[tests] TEST_DATABASE_URL not set: PostgreSQL suites will be skipped.");
    return;
  }
  const parsed = new URL(url);
  const dbName = parsed.pathname.replace(/^\//, "");
  if (!/test/i.test(dbName)) throw new Error(`Refusing to use non-test database "${dbName}"`);

  const admin = new URL(url);
  admin.pathname = "/postgres";
  const adminClient = new Client({ connectionString: admin.toString() });
  await adminClient.connect();
  const exists = await adminClient.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
  if (exists.rowCount === 0) await adminClient.query(`CREATE DATABASE "${dbName.replace(/"/g, "")}"`);
  await adminClient.end();

  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  await client.end();

  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    stdio: "pipe",
    shell: true,
    env: { ...process.env, DATABASE_URL: url },
  });
}
