/**
 * Local/operator password reset for the single development ADMIN (admin@example.com).
 * There is deliberately no HTTP endpoint for this.
 *
 * Interactive (recommended; input is hidden and asked twice):
 *   npm run admin:reset-password
 * Non-interactive: set RESET_ADMIN_PASSWORD for the one command (see README).
 *
 * Changes only the password hash and the failed-login / lockout fields. Never prints the
 * password or its hash.
 */
import "dotenv/config";
import { createPrisma } from "../src/infrastructure/database/prisma";
import { resetAdminPassword, resetPasswordSchema } from "../src/modules/auth/auth.service";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "../src/modules/auth/password.service";

const TARGET_EMAIL = "admin@example.com";

function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return Promise.reject(new Error("No interactive terminal: set RESET_ADMIN_PASSWORD for this command instead."));
  process.stdout.write(prompt);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (err?: Error) => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("Cancelled."));
        if (ch === "\u0008" || ch === "\u007f") value = Array.from(value).slice(0, -1).join("");
        else if (ch >= " ") value += ch;
      }
    };
    stdin.setEncoding("utf8");
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

async function obtainPassword(): Promise<string> {
  const fromEnv = process.env["RESET_ADMIN_PASSWORD"];
  delete process.env["RESET_ADMIN_PASSWORD"];
  if (fromEnv !== undefined) return fromEnv;
  const first = await readHidden(`New password for ${TARGET_EMAIL} (min ${PASSWORD_MIN_LENGTH} characters): `);
  if (!resetPasswordSchema.safeParse(first).success) throw new Error(`Password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`);
  const second = await readHidden("Repeat the new password: ");
  if (first !== second) throw new Error("The passwords do not match. Nothing changed.");
  return first;
}

async function main() {
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("DATABASE_URL is required.");
  const target = new URL(url);
  const password = await obtainPassword();
  console.log(`Database: ${target.hostname}:${target.port || "5432"}${target.pathname}`);
  const db = createPrisma(url, 2);
  try {
    await resetAdminPassword(db, TARGET_EMAIL, password);
    console.log(`Password reset for ${TARGET_EMAIL}. Failed-login counter and lockout cleared; role and status unchanged.`);
    console.log("Existing sessions stay valid until they expire or you log out.");
  } finally {
    await db.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
