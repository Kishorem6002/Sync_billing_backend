/**
 * Creates the first ADMIN user when no ADMIN exists. Idempotent and safe to re-run: it never
 * overwrites an existing account or password, never resets passwords, and never creates a
 * second account. ADMIN is the only administrative role. SEED_ADMIN_PASSWORD must be at least
 * 8 characters (same policy as creation and reset); there is no default password. Supplier legal details, products and integrations are business data entered
 * through the admin API, not seed data.
 *
 *   SEED_ADMIN_EMAIL / SEED_ADMIN_NAME / SEED_ADMIN_PASSWORD, then: npm run db:seed
 */
import "dotenv/config";
import { createPrisma } from "../src/infrastructure/database/prisma";
import { createAdminSchema, ensureInitialAdmin } from "../src/modules/auth/auth.service";

async function main() {
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("DATABASE_URL is required");
  const target = new URL(url);
  // Say which database is being seeded, so runs against different databases are obvious.
  console.log(`Database: ${target.hostname}:${target.port || "5432"}${target.pathname}`);
  const db = createPrisma(url, 2);
  try {
    const existing = await db.adminUser.findFirst({ where: { role: "ADMIN" }, select: { email: true } });
    if (existing) {
      console.log(`An ADMIN already exists (${existing.email}); nothing changed.`);
      return;
    }
    const input = createAdminSchema.parse({
      email: process.env["SEED_ADMIN_EMAIL"],
      name: process.env["SEED_ADMIN_NAME"],
      password: process.env["SEED_ADMIN_PASSWORD"],
      role: "ADMIN",
    });
    const result = await ensureInitialAdmin(db, input);
    console.log(
      result.created
        ? `Created ADMIN ${result.email}. Remove SEED_ADMIN_PASSWORD from the environment now.`
        : `An ADMIN already exists (${result.email}); nothing changed.`,
    );
  } finally {
    await db.$disconnect();
  }
}

main().catch((e) => {
  // zod errors list field paths and messages only; the password value is never echoed.
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
