/**
 * Applies pending migrations (prisma migrate deploy) and then verifies that the integrity
 * guarantees the code relies on exist in the database. Used by CI and for local setup.
 * Production uses `npx prisma migrate deploy` as Railway's pre-deploy command.
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { Client } from "pg";

const REQUIRED_CONSTRAINTS = ["invoice_reservation_no_overlap", "invoice_series_length_chk", "invoice_amounts_chk", "invoice_supply_chk"];
const REQUIRED_TRIGGERS = ["invoice_guard", "invoice_no_delete", "audit_log_no_update", "invoice_series_guard", "reserved_number_guard"];

async function main() {
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("DATABASE_URL is required");
  execFileSync(process.platform === "win32" ? "npx.cmd" : "npx", ["prisma", "migrate", "deploy"], { stdio: "inherit", shell: process.platform === "win32" });

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const c = await client.query<{ conname: string }>(`SELECT conname FROM pg_constraint WHERE conname = ANY($1)`, [REQUIRED_CONSTRAINTS]);
    const t = await client.query<{ tgname: string }>(`SELECT tgname FROM pg_trigger WHERE tgname = ANY($1)`, [REQUIRED_TRIGGERS]);
    const missing = [
      ...REQUIRED_CONSTRAINTS.filter((n) => !c.rows.some((r) => r.conname === n)),
      ...REQUIRED_TRIGGERS.filter((n) => !t.rows.some((r) => r.tgname === n)),
    ];
    if (missing.length) throw new Error(`Integrity objects missing after migration: ${missing.join(", ")}`);
    console.log("Migrations applied; integrity constraints and triggers verified.");
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
