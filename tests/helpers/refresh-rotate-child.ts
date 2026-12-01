/**
 * Child process for tests/concurrency/refresh-token.concurrency.test.ts (not a test file).
 *
 * Runs as a separate OS process (its own Node runtime, Prisma client and PostgreSQL
 * connections), like a second API replica. Protocol on stdio:
 *   - env REFRESH_TOKEN: the refresh JWT to present (kept off the command line);
 *   - prints "ready" once connected, then waits for a "go" line on stdin;
 *   - calls rotateRefreshToken and prints one JSON result line.
 * The refresh token itself is never printed, only its SHA-256.
 */
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { createPrisma } from "../../src/infrastructure/database/prisma";
import { adminAuthConfig, rotateRefreshToken } from "../../src/modules/auth/token.service";
import { loadEnv } from "../../src/shared/config/env";

async function main() {
  const token = process.env["REFRESH_TOKEN"];
  const url = process.env["TEST_DATABASE_URL"];
  if (!token || !url || !/test/i.test(new URL(url).pathname)) throw new Error("REFRESH_TOKEN and a test TEST_DATABASE_URL are required");
  const cfg = adminAuthConfig(loadEnv());
  const db = createPrisma(url, 2);
  await db.$queryRaw`SELECT 1`;
  process.stdout.write("ready\n");
  const rl = createInterface({ input: process.stdin });
  await new Promise<void>((resolve) => rl.on("line", (l) => l.trim() === "go" && resolve()));
  rl.close();
  try {
    const t = await rotateRefreshToken(db, cfg, token, { requestId: `child-${process.pid}` });
    const sha = createHash("sha256").update(t.refreshToken).digest("hex");
    process.stdout.write(`${JSON.stringify({ pid: process.pid, ok: true, refreshSha: sha, graceReplay: t.graceReplay })}\n`);
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ pid: process.pid, ok: false, code: (e as { code?: string }).code ?? String(e) })}\n`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((e) => {
  process.stderr.write(`${String(e)}\n`);
  process.exit(1);
});
