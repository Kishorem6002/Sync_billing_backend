import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ensureInitialAdmin } from "../../src/modules/auth/auth.service";
import { adminAuthConfig, issueTokensForLogin } from "../../src/modules/auth/token.service";
import { loadEnv } from "../../src/shared/config/env";
import { hasDb, resetDb, testDb } from "../helpers/db";

/**
 * Refresh-token rotation across separate OS processes (as across API replicas): each child has
 * its own Node runtime, Prisma client and PostgreSQL connections. The test holds the presented
 * token's row lock until every child is blocked on it, so all of them contend at once.
 */
describe.skipIf(!hasDb)("refresh-token rotation across processes (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  const TSX = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
  const CHILD = join(process.cwd(), "tests", "helpers", "refresh-rotate-child.ts");
  const children: ChildProcessWithoutNullStreams[] = [];

  beforeEach(async () => {
    await resetDb(db);
  });
  afterAll(async () => {
    for (const c of children) if (c.exitCode === null) c.kill();
    if (hasDb) await db.$disconnect();
  });

  interface ChildResult {
    pid: number;
    ok: boolean;
    refreshSha?: string;
    graceReplay?: boolean;
    code?: string;
  }

  function startChild(token: string) {
    const child = spawn(process.execPath, [TSX, CHILD], { env: { ...process.env, REFRESH_TOKEN: token }, cwd: process.cwd() });
    children.push(child);
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const ready = new Promise<void>((resolve, reject) => {
      const t = setInterval(() => {
        if (out.includes("ready\n")) {
          clearInterval(t);
          resolve();
        }
      }, 20);
      child.once("exit", (code) => {
        clearInterval(t);
        reject(new Error(`child exited early (${code}): ${err}`));
      });
    });
    const result = new Promise<ChildResult>((resolve, reject) =>
      child.once("exit", (code) => {
        const line = out.split("\n").find((l) => l.startsWith("{"));
        if (code !== 0 || !line) return reject(new Error(`child failed (${code}): ${err}`));
        resolve(JSON.parse(line) as ChildResult);
      }),
    );
    return { child, ready, result };
  }

  const lockWaiters = async () =>
    (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0]!
      .n;

  it("N processes present the same refresh token at once: one rotation, all receive the same current token, family stays active", async () => {
    const N = 4;
    const env = loadEnv({ ...process.env });
    const cfg = adminAuthConfig(env);
    await ensureInitialAdmin(db, { email: "xproc@example.com", name: "Admin", role: "ADMIN", password: "cross-process-pw-1" });
    const admin = await db.adminUser.findUniqueOrThrow({ where: { email: "xproc@example.com" } });
    const login = await issueTokensForLogin(db, cfg, { id: admin.id, role: "ADMIN" });
    const jti = (await db.adminRefreshToken.findFirstOrThrow()).id;

    const procs = Array.from({ length: N }, () => startChild(login.refreshToken));
    await Promise.all(procs.map((p) => p.ready));

    await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM admin_refresh_token WHERE id = ${jti}::uuid FOR UPDATE`;
        for (const p of procs) p.child.stdin.write("go\n");
        const end = Date.now() + 4_000; // children's lock_timeout is 5 s
        while ((await lockWaiters()) < N) {
          if (Date.now() > end) throw new Error("children did not all block on the row lock");
          await new Promise((r) => setTimeout(r, 10));
        }
      },
      { timeout: 30_000 },
    );
    const results = await Promise.all(procs.map((p) => p.result));

    expect(new Set(results.map((r) => r.pid)).size).toBe(N); // genuinely separate processes
    expect(results.every((r) => r.ok)).toBe(true);
    expect(new Set(results.map((r) => r.refreshSha)).size).toBe(1);
    expect(results.filter((r) => !r.graceReplay)).toHaveLength(1); // exactly one real rotation

    const rows = await db.adminRefreshToken.findMany({ orderBy: { issuedAt: "asc" } });
    expect(rows).toHaveLength(2);
    const current = rows.find((r) => r.revokedAt === null)!;
    // Every process received exactly the token that is current (its SHA-256 is the stored hash).
    expect(current.tokenHash).toBe(results[0]!.refreshSha);
    expect(rows.find((r) => r.id === jti)!.revokedReason).toBe("ROTATED");
    expect(await db.auditLog.count({ where: { action: "ADMIN_REFRESH_TOKEN_GRACE_REUSE" } })).toBe(N - 1);
    expect(await db.auditLog.count({ where: { action: "ADMIN_REFRESH_TOKEN_REUSE_DETECTED" } })).toBe(0);
  }, 120_000);

  it("outside the window, a second process presenting the rotated token triggers family revocation", async () => {
    const env = loadEnv({ ...process.env });
    const cfg = adminAuthConfig(env);
    await ensureInitialAdmin(db, { email: "xproc2@example.com", name: "Admin", role: "ADMIN", password: "cross-process-pw-2" });
    const admin = await db.adminUser.findUniqueOrThrow({ where: { email: "xproc2@example.com" } });
    const login = await issueTokensForLogin(db, cfg, { id: admin.id, role: "ADMIN" });

    const first = startChild(login.refreshToken);
    await first.ready;
    first.child.stdin.write("go\n");
    expect(await first.result).toMatchObject({ ok: true, graceReplay: false });
    await db.adminRefreshToken.updateMany({
      where: { revokedReason: "ROTATED" },
      data: { revokedAt: new Date(Date.now() - (env.JWT_REFRESH_REUSE_GRACE_SECONDS + 1) * 1000) },
    });

    const second = startChild(login.refreshToken);
    await second.ready;
    second.child.stdin.write("go\n");
    expect(await second.result).toMatchObject({ ok: false, code: "UNAUTHENTICATED" });
    expect(await db.adminRefreshToken.count({ where: { revokedAt: null } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "ADMIN_REFRESH_TOKEN_REUSE_DETECTED" } })).toBe(1);
  }, 120_000);
});
