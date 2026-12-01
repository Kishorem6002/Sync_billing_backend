import pino from "pino";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app";
import { MemoryKeyValueStore } from "../../src/infrastructure/redis/redis";
import { ensureInitialAdmin, resetAdminPassword } from "../../src/modules/auth/auth.service";
import { verifyPassword } from "../../src/modules/auth/password.service";
import { loadEnv } from "../../src/shared/config/env";
import type { ApiDeps } from "../../src/shared/types/deps";
import { setCookies } from "../helpers/admin-auth";
import { adminRouteTable } from "../helpers/admin-routes";
import { cipher, hasDb, policy, resetDb, testDb } from "../helpers/db";

const EMAIL = "admin@example.com";
const PASSWORD = "initial-admin-password-1";
const NEW_PASSWORD = "brand-new-admin-password-2";
const SEVEN = "short77"; // 7 characters: below the minimum
const EIGHT = "exactly8"; // 8 characters: the minimum

describe.skipIf(!hasDb)("single ADMIN: seed, password reset, JWT login, CSRF (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  let deps: ApiDeps;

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
  });
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  const seed = (over: Partial<{ email: string; password: string }> = {}) =>
    ensureInitialAdmin(db, { email: over.email ?? EMAIL, name: "Admin", role: "ADMIN", password: over.password ?? PASSWORD });
  const loginReq = (a: ReturnType<typeof createApp> | ReturnType<typeof request.agent>, password: string) =>
    (a as ReturnType<typeof request.agent>)
      .post("/api/admin/auth/login")
      .set("Origin", deps.env.CORS_ORIGIN)
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ email: EMAIL, password }));

  describe("initial ADMIN seed", () => {
    it("creates exactly one ADMIN, is idempotent, and never overwrites the password", async () => {
      expect(await seed()).toEqual({ created: true, email: EMAIL });
      const before = await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } });
      expect(await seed({ password: "some-other-password-9" })).toEqual({ created: false, email: EMAIL });
      expect(await seed({ email: "second-admin@example.com" })).toEqual({ created: false, email: EMAIL });
      const after = await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } });
      expect(after.passwordHash).toBe(before.passwordHash);
      expect(await db.adminUser.count()).toBe(1);
      expect(await db.adminUser.count({ where: { role: "ADMIN" } })).toBe(1);
      expect(await db.auditLog.count({ where: { action: "ADMIN_USER_SEEDED" } })).toBe(1);
    });

    it("rejects a bootstrap password under 8 characters and creates nothing; accepts exactly 8", async () => {
      await expect(seed({ password: SEVEN })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(await db.adminUser.count()).toBe(0);
      expect(await seed({ password: EIGHT })).toEqual({ created: true, email: EMAIL });
      const u = await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } });
      expect(u.role).toBe("ADMIN");
      expect(u.passwordHash).not.toContain(EIGHT);
      expect(await verifyPassword(EIGHT, u.passwordHash)).toBe(true);
    });

    it("concurrent seed runs (even with different emails) create one ADMIN", async () => {
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => seed({ email: `admin${i}@example.com` })));
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(await db.adminUser.count()).toBe(1);
    });

    it("stores scrypt hashes with the existing parameters", async () => {
      await seed();
      const u = await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } });
      expect(u.passwordHash.startsWith("scrypt$131072$8$1$")).toBe(true);
      expect(u.passwordHash).not.toContain(PASSWORD);
      expect(await verifyPassword(PASSWORD, u.passwordHash)).toBe(true);
    });
  });

  describe("password reset", () => {
    it("replaces only the hash and clears failure/lockout fields; role and status unchanged", async () => {
      await seed();
      await db.adminUser.update({ where: { email: EMAIL }, data: { failedLoginCount: 7, lockedUntil: new Date(Date.now() + 15 * 60_000) } });
      const before = await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } });
      await resetAdminPassword(db, EMAIL, NEW_PASSWORD);
      const after = await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } });
      expect(after.passwordHash).not.toBe(before.passwordHash);
      expect(after.passwordHash.startsWith("scrypt$131072$8$1$")).toBe(true);
      expect([after.failedLoginCount, after.lockedUntil]).toEqual([0, null]);
      expect([after.role, after.status, after.name, after.email, after.lastLoginAt]).toEqual([
        before.role,
        before.status,
        before.name,
        before.email,
        before.lastLoginAt,
      ]);
      expect(await verifyPassword(NEW_PASSWORD, after.passwordHash)).toBe(true);
      const auditRow = await db.auditLog.findFirstOrThrow({ where: { action: "ADMIN_PASSWORD_RESET" } });
      expect(JSON.stringify(auditRow, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).not.toContain(NEW_PASSWORD);
    });

    it("does not re-enable a disabled account", async () => {
      await seed();
      await db.adminUser.update({ where: { email: EMAIL }, data: { status: "DISABLED" } });
      await resetAdminPassword(db, EMAIL, NEW_PASSWORD);
      expect((await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } })).status).toBe("DISABLED");
    });

    it("fails for a missing account (creating none) and for passwords under 8 characters, changing nothing", async () => {
      await expect(resetAdminPassword(db, EMAIL, NEW_PASSWORD)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await db.adminUser.count()).toBe(0);
      await seed();
      const before = await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } });
      await expect(resetAdminPassword(db, EMAIL, SEVEN)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect((await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } })).passwordHash).toBe(before.passwordHash);
      expect(await db.auditLog.count({ where: { action: "ADMIN_PASSWORD_RESET" } })).toBe(0);
    });

    it("accepts an 8-character password, updates the same account in place, and login works with it", async () => {
      await seed();
      const before = await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } });
      await resetAdminPassword(db, EMAIL, EIGHT);
      const after = await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } });
      expect(await db.adminUser.count()).toBe(1);
      expect([after.id, after.role, after.status]).toEqual([before.id, "ADMIN", before.status]);
      expect(after.passwordHash).not.toContain(EIGHT);
      const app = createApp(deps);
      expect((await loginReq(request(app) as never, PASSWORD)).status).toBe(401);
      const ok = await loginReq(request(app) as never, EIGHT);
      expect(ok.status).toBe(200);
      expect(ok.body.user).toMatchObject({ email: EMAIL, role: "ADMIN" });
    });

    it("unlocks a locked account: login works with the new password, not the old one", async () => {
      await seed();
      const app = createApp(deps);
      for (let i = 0; i < 10; i++) expect((await loginReq(request(app) as never, "wrong-password-xx")).status).toBe(401);
      expect((await loginReq(request(app) as never, PASSWORD)).status).toBe(423);
      await resetAdminPassword(db, EMAIL, NEW_PASSWORD);
      expect((await loginReq(request(app) as never, PASSWORD)).status).toBe(401);
      expect((await loginReq(request(app) as never, NEW_PASSWORD)).status).toBe(200);
    });
  });

  describe("login, access token, CSRF and logout", () => {
    it("full Thunder Client flow", async () => {
      await seed();
      const agent = request.agent(createApp(deps));

      // 1-2. Login succeeds with user info and a CSRF token, and sets the sb_at (access) and
      // sb_rt (refresh) HttpOnly cookies. Thunder Client must send the portal Origin header
      // explicitly (browsers always do); a missing Origin is rejected (see admin-jwt security tests).
      const login = await loginReq(agent, PASSWORD);
      expect(login.status).toBe(200);
      expect(login.body.user).toMatchObject({ email: EMAIL, role: "ADMIN", name: "Admin" });
      expect(login.body.user.passwordHash).toBeUndefined();
      expect(login.body.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const cookies = setCookies(login.headers);
      expect(cookies["sb_at"]!.attrs).toMatch(/Path=\/api\/admin(;|$)/);
      expect(cookies["sb_rt"]!.attrs).toMatch(/Path=\/api\/admin\/auth(;|$)/);
      for (const c of [cookies["sb_at"]!, cookies["sb_rt"]!]) {
        expect(c.attrs).toMatch(/HttpOnly/i);
        expect(c.attrs).toMatch(/SameSite=Strict/i);
        expect(c.attrs).not.toMatch(/;\s*Secure/i); // development over http
        expect(JSON.stringify(login.body)).not.toContain(c.value);
      }

      // 3. /me returns the authenticated ADMIN.
      const me = await agent.get("/api/admin/me");
      expect(me.status).toBe(200);
      expect(me.body.user).toMatchObject({ email: EMAIL, role: "ADMIN" });

      // 5. State-changing endpoints need the CSRF token.
      const product = { code: "P1", name: "P1", hsnSac: "998314", gstRateBp: 1800 };
      expect((await agent.post("/api/admin/products").send(product)).status).toBe(403);
      expect((await agent.post("/api/admin/products").set("X-CSRF-Token", "x".repeat(43)).send(product)).status).toBe(403);
      expect((await agent.post("/api/admin/products").set("X-CSRF-Token", login.body.csrfToken).send(product)).status).toBe(201);

      // 6. Logout (needs CSRF) revokes the token family, even if the old access cookie is replayed.
      expect((await agent.post("/api/admin/auth/logout").set("Origin", deps.env.CORS_ORIGIN)).status).toBe(403);
      const oldAccess = `sb_at=${cookies["sb_at"]!.value}`;
      expect((await agent.post("/api/admin/auth/logout").set("Origin", deps.env.CORS_ORIGIN).set("X-CSRF-Token", login.body.csrfToken)).status).toBe(204);
      expect((await agent.get("/api/admin/me")).status).toBe(401);
      expect((await request(createApp(deps)).get("/api/admin/me").set("Cookie", oldAccess)).status).toBe(401);
    });

    it("4. protected endpoints reject unauthenticated requests", async () => {
      const app = createApp(deps);
      for (const path of ["/api/admin/me", "/api/admin/users", "/api/admin/invoices", "/api/admin/integrations"]) {
        expect((await request(app).get(path)).status, path).toBe(401);
      }
      expect((await request(app).post("/api/admin/users").set("Content-Type", "application/json").send("{}")).status).toBe(401);
    });

    it("7. wrong password fails with a generic message and increments the counter", async () => {
      await seed();
      const res = await loginReq(request(createApp(deps)) as never, "wrong-password-xx");
      expect(res.status).toBe(401);
      expect(res.body.error).toMatchObject({ code: "UNAUTHENTICATED", message: "Invalid email or password" });
      expect(res.headers["set-cookie"]).toBeUndefined();
      expect((await db.adminUser.findUniqueOrThrow({ where: { email: EMAIL } })).failedLoginCount).toBe(1);
    });

    it("POST /api/admin/users requires authentication and CSRF", async () => {
      await seed();
      const other = { email: "second@example.com", name: "Second", role: "ADMIN", password: "second-password-1" };
      expect((await request(createApp(deps)).post("/api/admin/users").send(other)).status).toBe(401);
      const agent = request.agent(createApp(deps));
      const { body } = await loginReq(agent, PASSWORD);
      expect((await agent.post("/api/admin/users").send(other)).status).toBe(403);
      expect(await db.adminUser.count()).toBe(1);
      expect(body.csrfToken).toBeTruthy();
    });
  });

  describe("protected ADMIN creation (POST /api/admin/users)", () => {
    async function adminAgent() {
      await seed();
      const agent = request.agent(createApp(deps));
      const { body } = await loginReq(agent, PASSWORD);
      return { agent, csrf: body.csrfToken as string };
    }
    const create = (a: { agent: ReturnType<typeof request.agent>; csrf: string }, user: Record<string, unknown>) =>
      a.agent.post("/api/admin/users").set("X-CSRF-Token", a.csrf).send(user);

    it("rejects a password under 8 characters and creates nothing", async () => {
      const a = await adminAgent();
      const res = await create(a, { email: "new@example.com", name: "New", role: "ADMIN", password: SEVEN });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
      expect(JSON.stringify(res.body)).not.toContain(SEVEN);
      expect(await db.adminUser.count()).toBe(1);
    });

    it("accepts an 8-character password, creates an ADMIN with a scrypt hash, and the new account can log in", async () => {
      const a = await adminAgent();
      const res = await create(a, { email: "new@example.com", name: "New", role: "ADMIN", password: EIGHT });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ email: "new@example.com", role: "ADMIN", status: "ACTIVE" });
      expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|scrypt|exactly8/);
      const u = await db.adminUser.findUniqueOrThrow({ where: { email: "new@example.com" } });
      expect(u.passwordHash.startsWith("scrypt$131072$8$1$")).toBe(true);
      expect(u.passwordHash).not.toContain(EIGHT);
      const auditRow = await db.auditLog.findFirstOrThrow({ where: { action: "ADMIN_USER_CREATED" } });
      expect(JSON.stringify(auditRow, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).not.toContain(EIGHT);
      const login = await request(createApp(deps))
        .post("/api/admin/auth/login")
        .set("Origin", deps.env.CORS_ORIGIN)
        .set("Content-Type", "application/json")
        .send(JSON.stringify({ email: "new@example.com", password: EIGHT }));
      expect(login.status).toBe(200);
    });

    it("requires an explicit known role (no default) and rejects unknown roles; creates nothing", async () => {
      const a = await adminAgent();
      for (const role of [undefined, "finance", "admin", "SUPERADMIN", ""]) {
        const res = await create(a, {
          email: `r${String(role).toLowerCase()}@example.com`,
          name: "R",
          ...(role !== undefined && { role }),
          password: "long-enough-password",
        });
        expect(res.status, role).toBe(422);
        expect(res.body.error.code).toBe("VALIDATION_FAILED");
      }
      expect(await db.adminUser.count()).toBe(1);
    });

    it("the database enforces exactly two roles: ADMIN and FINANCE", async () => {
      const labels = await db.$queryRaw<Array<{ enumlabel: string }>>`
        SELECT e.enumlabel::text AS enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'AdminRole' ORDER BY e.enumsortorder`;
      expect(labels.map((l) => l.enumlabel)).toEqual(["ADMIN", "FINANCE"]);
      await expect(
        db.$executeRaw`INSERT INTO "admin_user" (id, email, name, password_hash, role, updated_at)
          VALUES (gen_random_uuid(), 'su@example.com', 'Su', 'x', 'SUPERADMIN', now())`,
      ).rejects.toThrow();
      expect(await db.adminUser.count({ where: { email: "su@example.com" } })).toBe(0);
    });
  });

  describe("ADMIN has access to every admin route (real database)", () => {
    it("no admin route rejects an ADMIN with 401/403, and every one rejects an anonymous caller with 401", async () => {
      await seed();
      const app = createApp(deps);
      const routes = adminRouteTable(deps);
      expect(routes.length).toBeGreaterThanOrEqual(36);
      for (const r of routes) {
        const anon = await request(app)[r.method](`/api/admin${r.path}`).set("Content-Type", "application/json").send("{}");
        expect(anon.status, `anonymous ${r.method.toUpperCase()} ${r.pattern}`).toBe(401);
      }
      const agent = request.agent(app);
      const { body } = await loginReq(agent, PASSWORD);
      for (const r of routes) {
        const res = await agent[r.method](`/api/admin${r.path}`).set("X-CSRF-Token", body.csrfToken).set("Content-Type", "application/json").send("{}");
        expect([401, 403], `ADMIN ${r.method.toUpperCase()} ${r.pattern} -> ${res.status} ${JSON.stringify(res.body)}`).not.toContain(res.status);
      }
    });
  });
});
