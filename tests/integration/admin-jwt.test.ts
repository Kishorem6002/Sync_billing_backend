import pino from "pino";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app";
import { MemoryKeyValueStore } from "../../src/infrastructure/redis/redis";
import { ensureInitialAdmin, resetAdminPassword, setAdminStatus } from "../../src/modules/auth/auth.service";
import { purgeExpiredRefreshTokens, revokeFamily } from "../../src/modules/auth/refresh-token.repository";
import { issueTokensForLogin, rotateRefreshToken } from "../../src/modules/auth/token.service";
import { loadEnv } from "../../src/shared/config/env";
import type { ApiDeps } from "../../src/shared/types/deps";
import { authConfig, cookieHeader, setCookies } from "../helpers/admin-auth";
import { cipher, hasDb, policy, resetDb, systemActor, testDb } from "../helpers/db";

const EMAIL = "admin@example.com";
const PASSWORD = "jwt-admin-password-1";

describe.skipIf(!hasDb)("admin JWT access/refresh lifecycle (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  let deps: ApiDeps;
  let app: ReturnType<typeof createApp>;
  const cfg = () => authConfig(deps.env);

  beforeEach(async () => {
    await resetDb(db);
    deps = {
      env: loadEnv({ ...process.env }),
      db,
      kv: new MemoryKeyValueStore(),
      cipher,
      logger: pino({ level: "silent" }),
      storage: { putPdfOnce: vi.fn(), presignedGetUrl: vi.fn() },
      callbackPolicy: policy,
    };
    app = createApp(deps);
    await ensureInitialAdmin(db, { email: EMAIL, name: "Admin", role: "ADMIN", password: PASSWORD });
  });
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  async function login() {
    const res = await request(app)
      .post("/api/admin/auth/login")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ email: EMAIL, password: PASSWORD }));
    expect(res.status).toBe(200);
    const c = setCookies(res.headers);
    return { access: c["sb_at"]!.value, refresh: c["sb_rt"]!.value, csrf: res.body.csrfToken as string, body: res.body };
  }
  const refresh = (rt: string) =>
    request(app)
      .post("/api/admin/auth/refresh")
      .set("Cookie", cookieHeader({ sb_rt: rt }));
  const me = (at: string) =>
    request(app)
      .get("/api/admin/me")
      .set("Cookie", cookieHeader({ sb_at: at }));
  const logout = (cookies: Record<string, string>, csrf?: string) => {
    const r = request(app).post("/api/admin/auth/logout").set("Cookie", cookieHeader(cookies));
    return csrf ? r.set("X-CSRF-Token", csrf) : r;
  };
  const familyRows = (familyId: string) => db.adminRefreshToken.findMany({ where: { familyId }, orderBy: { issuedAt: "asc" } });
  const adminId = async () => (await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } })).id;

  describe("login", () => {
    it("persists only a SHA-256 hash of the refresh token, never the JWT", async () => {
      const s = await login();
      const rows = await db.adminRefreshToken.findMany();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      const dump = JSON.stringify(await db.$queryRaw`SELECT * FROM admin_refresh_token`);
      expect(dump).not.toContain(s.refresh);
      expect(dump).not.toContain(s.access);
      expect(rows[0]!.expiresAt.getTime() - rows[0]!.issuedAt.getTime()).toBe(deps.env.JWT_REFRESH_TTL * 1000);
    });

    it("locked and disabled accounts get no tokens", async () => {
      await db.adminUser.update({ where: { email: EMAIL }, data: { lockedUntil: new Date(Date.now() + 60_000) } });
      const locked = await request(app)
        .post("/api/admin/auth/login")
        .set("Content-Type", "application/json")
        .send(JSON.stringify({ email: EMAIL, password: PASSWORD }));
      expect(locked.status).toBe(423);
      expect(locked.headers["set-cookie"]).toBeUndefined();
      await db.adminUser.update({ where: { email: EMAIL }, data: { lockedUntil: null, status: "DISABLED" } });
      const disabled = await request(app)
        .post("/api/admin/auth/login")
        .set("Content-Type", "application/json")
        .send(JSON.stringify({ email: EMAIL, password: PASSWORD }));
      expect(disabled.status).toBe(401);
      expect(disabled.headers["set-cookie"]).toBeUndefined();
      expect(await db.adminRefreshToken.count()).toBe(0);
    });
  });

  describe("refresh", () => {
    it("rotates: new refresh + access cookies, old row revoked as ROTATED and linked, same family and expiry", async () => {
      const s = await login();
      const res = await refresh(s.refresh);
      expect(res.status).toBe(200);
      const c = setCookies(res.headers);
      expect(c["sb_rt"]!.value).not.toBe(s.refresh);
      expect(c["sb_at"]!.value).not.toBe(s.access);
      expect(res.body).toMatchObject({ user: { email: EMAIL, role: "ADMIN" }, csrfToken: s.csrf });
      expect(JSON.stringify(res.body)).not.toContain(c["sb_rt"]!.value);
      expect(JSON.stringify(res.body)).not.toContain(c["sb_at"]!.value);

      const all = await db.adminRefreshToken.findMany({ orderBy: { issuedAt: "asc" } });
      expect(all).toHaveLength(2);
      const [old, next] = all as [(typeof all)[0], (typeof all)[0]];
      expect([old.revokedReason, old.replacedById]).toEqual(["ROTATED", next.id]);
      expect([next.revokedAt, next.familyId, next.expiresAt.getTime()]).toEqual([null, old.familyId, old.expiresAt.getTime()]);
      expect((await me(c["sb_at"]!.value)).status).toBe(200);
      // The rotated chain keeps working.
      expect((await refresh(c["sb_rt"]!.value)).status).toBe(200);
    });

    it("reuse of an already-rotated refresh token revokes the whole family and is audited", async () => {
      const s = await login();
      const rotated = setCookies((await refresh(s.refresh)).headers);
      const reuse = await refresh(s.refresh);
      expect(reuse.status).toBe(401);
      expect(reuse.body.error).toMatchObject({ code: "UNAUTHENTICATED", message: "Authentication required" });
      // Cookies are cleared on a failed refresh.
      expect(setCookies(reuse.headers)["sb_rt"]!.attrs).toMatch(/Expires=Thu, 01 Jan 1970/);
      const rows = await db.adminRefreshToken.findMany();
      expect(rows.every((r) => r.revokedAt !== null)).toBe(true);
      expect(rows.map((r) => r.revokedReason).sort()).toEqual(["REUSE_DETECTED", "ROTATED"]);
      // The legitimate successor and its access token are dead too.
      expect((await refresh(rotated["sb_rt"]!.value)).status).toBe(401);
      expect((await me(rotated["sb_at"]!.value)).status).toBe(401);
      expect((await me(s.access)).status).toBe(401);
      expect(await db.auditLog.count({ where: { action: "ADMIN_REFRESH_TOKEN_REUSE_DETECTED" } })).toBe(1);
    });

    it("concurrent refreshes with the same token: exactly one rotation, no double issuance, family revoked as reuse", async () => {
      const s = await login();
      const results = await Promise.all(Array.from({ length: 8 }, () => refresh(s.refresh)));
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status === 401)).toHaveLength(7);
      const rows = await db.adminRefreshToken.findMany();
      expect(rows).toHaveLength(2); // the original + exactly one successor
      expect(rows.filter((r) => r.revokedAt === null)).toHaveLength(0);
    });

    it("rejects an expired refresh token", async () => {
      const id = await adminId();
      const old = await issueTokensForLogin(db, cfg(), id, Date.now() - (deps.env.JWT_REFRESH_TTL + 60) * 1000);
      expect((await refresh(old.refreshToken)).status).toBe(401);
      await expect(rotateRefreshToken(db, cfg(), old.refreshToken)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    });

    it("rejects a revoked refresh token and a token whose family was revoked", async () => {
      const a = await login();
      await db.adminRefreshToken.updateMany({ data: { revokedAt: new Date(), revokedReason: "LOGOUT" } });
      expect((await refresh(a.refresh)).status).toBe(401);
      expect((await db.adminRefreshToken.findMany()).map((r) => r.revokedReason)).toEqual(["LOGOUT"]); // not treated as reuse

      const b = await login();
      const famB = (await db.adminRefreshToken.findFirstOrThrow({ where: { revokedAt: null } })).familyId;
      await revokeFamily(db, famB, "LOGOUT");
      expect((await refresh(b.refresh)).status).toBe(401);
      expect((await me(b.access)).status).toBe(401);
    });

    it("rejects a refresh token whose row is missing (e.g. purged) or forged with the access key", async () => {
      const s = await login();
      await db.adminRefreshToken.deleteMany();
      expect((await refresh(s.refresh)).status).toBe(401);
      expect((await refresh(s.access)).status).toBe(401);
    });

    it("refresh does not authenticate admin routes, and access tokens are not refresh tokens", async () => {
      const s = await login();
      expect(
        (
          await request(app)
            .get("/api/admin/me")
            .set("Cookie", cookieHeader({ sb_at: s.refresh }))
        ).status,
      ).toBe(401);
      expect((await refresh(s.access)).status).toBe(401);
    });
  });

  describe("logout", () => {
    it("revokes the family, clears both cookies, and the tokens cannot be reused", async () => {
      const s = await login();
      const res = await logout({ sb_at: s.access, sb_rt: s.refresh }, s.csrf);
      expect(res.status).toBe(204);
      const c = setCookies(res.headers);
      for (const k of ["sb_at", "sb_rt"]) expect(c[k]!.attrs).toMatch(/Expires=Thu, 01 Jan 1970/);
      expect((await db.adminRefreshToken.findMany()).map((r) => r.revokedReason)).toEqual(["LOGOUT"]);
      expect((await refresh(s.refresh)).status).toBe(401);
      expect((await me(s.access)).status).toBe(401);
      expect(await db.auditLog.count({ where: { action: "LOGOUT" } })).toBe(1);
    });

    it("works with only the refresh cookie (expired access token) and needs the CSRF token", async () => {
      const s = await login();
      expect((await logout({ sb_rt: s.refresh })).status).toBe(403);
      expect((await db.adminRefreshToken.findFirstOrThrow()).revokedAt).toBeNull();
      expect((await logout({ sb_rt: s.refresh }, s.csrf)).status).toBe(204);
      expect((await refresh(s.refresh)).status).toBe(401);
    });

    it("only ends its own family; another login stays valid", async () => {
      const a = await login();
      const b = await login();
      expect((await logout({ sb_at: a.access, sb_rt: a.refresh }, a.csrf)).status).toBe(204);
      expect((await me(b.access)).status).toBe(200);
      expect((await refresh(b.refresh)).status).toBe(200);
    });
  });

  describe("account changes revoke tokens", () => {
    it("password reset revokes every family: refresh and access tokens stop working; the new password logs in", async () => {
      const a = await login();
      const b = await login();
      await resetAdminPassword(db, EMAIL, "brand-new-password-9");
      for (const s of [a, b]) {
        expect((await refresh(s.refresh)).status).toBe(401);
        expect((await me(s.access)).status).toBe(401);
      }
      expect((await db.adminRefreshToken.findMany()).map((r) => r.revokedReason)).toEqual(["PASSWORD_RESET", "PASSWORD_RESET"]);
      const audit = await db.auditLog.findFirstOrThrow({ where: { action: "ADMIN_PASSWORD_RESET" } });
      expect(audit.details).toMatchObject({ revokedTokens: 2 });
      const res = await request(app)
        .post("/api/admin/auth/login")
        .set("Content-Type", "application/json")
        .send(JSON.stringify({ email: EMAIL, password: "brand-new-password-9" }));
      expect(res.status).toBe(200);
    });

    it("disabling an account blocks its access token immediately and revokes its refresh tokens", async () => {
      const s = await login();
      const id = await adminId();
      const other = await db.adminUser.create({ data: { email: "other@example.com", name: "Other", role: "ADMIN", passwordHash: "x" } });
      await setAdminStatus(db, { ...systemActor, adminId: other.id }, id, "DISABLED");
      expect((await me(s.access)).status).toBe(401);
      expect((await refresh(s.refresh)).status).toBe(401);
      expect((await db.adminRefreshToken.findMany()).map((r) => r.revokedReason)).toEqual(["ACCOUNT_DISABLED"]);
    });

    it("a status flip made directly in the database still blocks access (status is checked per request)", async () => {
      const s = await login();
      await db.adminUser.update({ where: { email: EMAIL }, data: { status: "DISABLED" } });
      expect((await me(s.access)).status).toBe(401);
      expect((await refresh(s.refresh)).status).toBe(401);
    });
  });

  it("purges refresh-token rows that expired more than a day ago, keeping live ones", async () => {
    const id = await adminId();
    await issueTokensForLogin(db, cfg(), id, Date.now() - (deps.env.JWT_REFRESH_TTL + 2 * 86_400) * 1000);
    await login();
    expect(await purgeExpiredRefreshTokens(db)).toBe(1);
    expect(await db.adminRefreshToken.count()).toBe(1);
  });
});
