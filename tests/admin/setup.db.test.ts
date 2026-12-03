import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/infrastructure/database/prisma";
import { ensureInitialAdmin, setupInitialAdmin } from "../../src/modules/auth/auth.service";
import { verifyPassword } from "../../src/modules/auth/password.service";
import { AppError } from "../../src/shared/errors/app.error";
import { buildApp, client, closeClients, dbSkipReason, hasDb, ORIGIN, PASSWORD, resetAdmins, seedAccount } from "./helpers";

const STATUS = "/api/admin/auth/setup-status";
const SETUP = "/api/admin/auth/setup";
const body = (over: object = {}) => ({ name: "First Admin", email: "First.Admin@Example.com", password: PASSWORD, ...over });

describe.skipIf(!hasDb)(`first-administrator setup (disposable DB)${hasDb ? "" : ` [NOT EXECUTED: ${dbSkipReason}]`}`, () => {
  let db: Db;
  beforeAll(() => {
    db = client();
  });
  beforeEach(async () => {
    await resetAdmins(db);
  });
  afterAll(async () => {
    await resetAdmins(db);
    await closeClients();
  });

  it("setup-status is true with zero accounts and returns nothing else", async () => {
    const { app } = buildApp(db);
    const res = await request(app).get(STATUS);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ needsSetup: true });
  });

  it("setup-status is false once an administrator exists, without exposing it", async () => {
    await seedAccount(db, "ADMIN", "existing@example.com");
    const { app } = buildApp(db);
    const res = await request(app).get(STATUS);
    expect(res.body).toEqual({ needsSetup: false });
    expect(JSON.stringify(res.body)).not.toContain("existing");
  });

  it("setup-status is false when only a non-admin account exists (setup never escalates past it)", async () => {
    await seedAccount(db, "FINANCE");
    const { app } = buildApp(db);
    expect((await request(app).get(STATUS)).body).toEqual({ needsSetup: false });
    expect((await request(app).post(SETUP).set("Origin", ORIGIN).send(body())).status).toBe(409);
  });

  it("creates the first ADMIN with a hashed password and a normalised email, without starting a session", async () => {
    const { app } = buildApp(db);
    const res = await request(app).post(SETUP).set("Origin", ORIGIN).send(body());
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ email: "first.admin@example.com", name: "First Admin", role: "ADMIN" });
    expect(res.headers["set-cookie"]).toBeUndefined();

    const row = await db.adminUser.findUniqueOrThrow({ where: { email: "first.admin@example.com" } });
    expect(row.role).toBe("ADMIN");
    expect(row.status).toBe("ACTIVE");
    expect(row.passwordHash).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, row.passwordHash)).toBe(true);
    expect(await verifyPassword("wrong password!!", row.passwordHash)).toBe(false);

    const auditRow = await db.auditLog.findFirst({ where: { action: "ADMIN_USER_SEEDED", entityId: row.id } });
    expect(auditRow?.details).toMatchObject({ role: "ADMIN", method: "setup" });
    expect(JSON.stringify(auditRow?.details)).not.toContain(PASSWORD);

    expect((await request(app).get(STATUS)).body).toEqual({ needsSetup: false });
    // The new administrator can sign in normally.
    const login = await request(app).post("/api/admin/auth/login").set("Origin", ORIGIN).send({ email: "first.admin@example.com", password: PASSWORD });
    expect(login.status).toBe(200);
  });

  it.each([
    ["invalid email", { email: "not-an-email" }],
    ["short password", { password: "short" }],
    ["too-long password", { password: "x".repeat(257) }],
    ["empty name", { name: "   " }],
    ["client-supplied role", { role: "ADMIN" }],
    ["unknown field", { isSuperuser: true }],
  ])("rejects %s with 422 and creates nothing", async (_label, over) => {
    const { app } = buildApp(db);
    const res = await request(app).post(SETUP).set("Origin", ORIGIN).send(body(over));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(JSON.stringify(res.body)).not.toContain(PASSWORD);
    expect(await db.adminUser.count()).toBe(0);
  });

  it("requires the portal Origin on setup (missing or foreign Origin is rejected)", async () => {
    const { app } = buildApp(db);
    expect((await request(app).post(SETUP).send(body())).status).toBe(403);
    expect((await request(app).post(SETUP).set("Origin", "https://evil.example").send(body())).status).toBe(403);
    expect(await db.adminUser.count()).toBe(0);
  });

  it("rejects a second setup with 409", async () => {
    const { app } = buildApp(db);
    expect((await request(app).post(SETUP).set("Origin", ORIGIN).send(body())).status).toBe(201);
    const again = await request(app)
      .post(SETUP)
      .set("Origin", ORIGIN)
      .send(body({ email: "second@example.com" }));
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("CONFLICT");
    expect(await db.adminUser.count()).toBe(1);
  });

  it("a seed-created administrator (ensureInitialAdmin) closes public setup", async () => {
    await ensureInitialAdmin(db, { email: "seed@example.com", name: "Seed", role: "ADMIN", password: PASSWORD });
    const { app } = buildApp(db);
    expect((await request(app).get(STATUS)).body).toEqual({ needsSetup: false });
    expect((await request(app).post(SETUP).set("Origin", ORIGIN).send(body())).status).toBe(409);
    expect(await db.adminUser.count()).toBe(1);
  });

  it("simultaneous setup requests from separate pools create exactly one administrator", async () => {
    const pools = [client(5), client(5), client(5)];
    const attempts = Array.from({ length: 12 }, (_, i) =>
      setupInitialAdmin(pools[i % pools.length]!, { name: `Racer ${i}`, email: `racer${i}@example.com`, password: PASSWORD }, {}),
    );
    const results = await Promise.allSettled(attempts);
    const ok = results.filter((r) => r.status === "fulfilled");
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(11);
    for (const f of failed) (expect(f.reason).toBeInstanceOf(AppError), expect((f.reason as AppError).code).toBe("CONFLICT"));
    expect(await db.adminUser.count()).toBe(1);
  });

  it("simultaneous setup and seed create exactly one administrator", async () => {
    const results = await Promise.allSettled([
      setupInitialAdmin(client(2), { name: "Setup", email: "setup@example.com", password: PASSWORD }, {}),
      ensureInitialAdmin(client(2), { name: "Seed", email: "seed@example.com", role: "ADMIN", password: PASSWORD }),
    ]);
    expect(await db.adminUser.count()).toBe(1);
    const seed = results[1];
    const setup = results[0];
    // Either the seed won (setup -> 409) or setup won (seed finds the admin and creates nothing).
    if (setup.status === "fulfilled") expect(seed).toMatchObject({ status: "fulfilled", value: { created: false } });
    else expect(seed).toMatchObject({ status: "fulfilled", value: { created: true } });
  });

  it("a failed transaction leaves no partial administrator", async () => {
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION sb_test_fail_setup_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected audit failure'; END $$`);
    await db.$executeRawUnsafe(`
      CREATE TRIGGER sb_test_fail_setup_audit BEFORE INSERT ON "audit_log" FOR EACH ROW
      WHEN (NEW.action = 'ADMIN_USER_SEEDED') EXECUTE FUNCTION sb_test_fail_setup_audit()`);
    try {
      const { app } = buildApp(db);
      const res = await request(app).post(SETUP).set("Origin", ORIGIN).send(body());
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain(PASSWORD);
      expect(await db.adminUser.count()).toBe(0);
      expect((await request(app).get(STATUS)).body).toEqual({ needsSetup: true });
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS sb_test_fail_setup_audit ON "audit_log"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS sb_test_fail_setup_audit()`);
    }
  });

  it("rate-limits setup attempts per client", async () => {
    await seedAccount(db, "ADMIN");
    const { app } = buildApp(db);
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await request(app).post(SETUP).set("Origin", ORIGIN).send(body())).status);
    expect(codes.slice(0, 10).every((c) => c === 409)).toBe(true);
    expect(codes[10]).toBe(429);
  });
});
