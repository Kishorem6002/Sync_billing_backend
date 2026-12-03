import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/infrastructure/database/prisma";
import { verifyPassword } from "../../src/modules/auth/password.service";
import { buildApp, client, closeClients, dbSkipReason, hasDb, ORIGIN, PASSWORD, postAdmin, resetAdmins, seedAccount, signIn } from "./helpers";

const newAdmin = (email: string, over: object = {}) => ({ name: "New Admin", email, password: PASSWORD, ...over });

describe.skipIf(!hasDb)(`additional administrators (disposable DB)${hasDb ? "" : ` [NOT EXECUTED: ${dbSkipReason}]`}`, () => {
  let db: Db;
  let adminId: string;
  let adminEmail: string;
  beforeAll(() => {
    db = client();
  });
  beforeEach(async () => {
    await resetAdmins(db);
    const a = await seedAccount(db, "ADMIN");
    adminId = a.id;
    adminEmail = a.email;
  });
  afterAll(async () => {
    await resetAdmins(db);
    await closeClients();
  });

  it("an authenticated administrator creates another ADMIN, audited with the creator", async () => {
    const { app } = buildApp(db);
    const s = await signIn(app, adminEmail);
    const res = await postAdmin(app, newAdmin("Second.Admin@Example.com"), s);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ email: "second.admin@example.com", name: "New Admin", role: "ADMIN", status: "ACTIVE" });
    expect(res.body.passwordHash).toBeUndefined();

    const row = await db.adminUser.findUniqueOrThrow({ where: { email: "second.admin@example.com" } });
    expect(row.passwordHash).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, row.passwordHash)).toBe(true);

    const auditRow = await db.auditLog.findFirstOrThrow({ where: { action: "ADMIN_USER_CREATED", entityId: row.id } });
    expect(auditRow.actorType).toBe("ADMIN");
    expect(auditRow.actorId).toBe(adminId);
    expect(auditRow.createdAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(JSON.stringify(auditRow.details)).not.toContain(PASSWORD);

    // The new administrator can sign in and has ADMIN permissions.
    const s2 = await signIn(app, "second.admin@example.com");
    expect((await postAdmin(app, newAdmin("third@example.com"), s2)).status).toBe(201);
  });

  it("creates several administrators sequentially", async () => {
    const { app } = buildApp(db);
    const s = await signIn(app, adminEmail);
    for (const e of ["a1@example.com", "a2@example.com", "a3@example.com"]) expect((await postAdmin(app, newAdmin(e), s)).status).toBe(201);
    expect(await db.adminUser.count({ where: { role: "ADMIN" } })).toBe(4);
  });

  it("rejects unauthenticated requests", async () => {
    const { app } = buildApp(db);
    const res = await postAdmin(app, newAdmin("anon@example.com"));
    expect(res.status).toBe(401);
    expect(await db.adminUser.count()).toBe(1);
  });

  it("rejects an authenticated non-admin (FINANCE) user with 403", async () => {
    const fin = await seedAccount(db, "FINANCE");
    const { app } = buildApp(db);
    const s = await signIn(app, fin.email);
    const res = await postAdmin(app, newAdmin("byfinance@example.com"), s);
    expect(res.status).toBe(403);
    expect(await db.adminUser.count({ where: { email: "byfinance@example.com" } })).toBe(0);
    const denied = await db.auditLog.findFirstOrThrow({ where: { action: "ACCESS_DENIED", actorId: fin.id }, orderBy: { id: "desc" } });
    expect(denied.details).toMatchObject({ role: "FINANCE", permission: "users:manage", route: "/api/admin/auth/admins" });
  });

  it("keeps CSRF protection: an admin session without the CSRF token is rejected", async () => {
    const { app } = buildApp(db);
    const s = await signIn(app, adminEmail);
    const res = await postAdmin(app, newAdmin("nocsrf@example.com"), s, { csrf: false });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("CSRF_INVALID");
    const foreign = await request(app)
      .post("/api/admin/auth/admins")
      .set("Origin", "https://evil.example")
      .set("Cookie", s.cookie)
      .set("X-CSRF-Token", s.csrf)
      .send(newAdmin("foreign@example.com"));
    expect(foreign.status).toBe(403);
    expect(await db.adminUser.count()).toBe(1);
  });

  it.each([["ADMIN"], ["FINANCE"], ["SUPERADMIN"]])("rejects a client-supplied role (%s) with 422", async (role) => {
    const { app } = buildApp(db);
    const s = await signIn(app, adminEmail);
    const res = await postAdmin(app, newAdmin("role@example.com", { role }), s);
    expect(res.status).toBe(422);
    expect(await db.adminUser.count()).toBe(1);
  });

  it("validates email and password", async () => {
    const { app } = buildApp(db);
    const s = await signIn(app, adminEmail);
    expect((await postAdmin(app, newAdmin("bad-email"), s)).status).toBe(422);
    expect((await postAdmin(app, newAdmin("ok@example.com", { password: "short" }), s)).status).toBe(422);
    expect(await db.adminUser.count()).toBe(1);
  });

  it("rejects a duplicate email (case-insensitive) with 409", async () => {
    const { app } = buildApp(db);
    const s = await signIn(app, adminEmail);
    expect((await postAdmin(app, newAdmin("dup@example.com"), s)).status).toBe(201);
    const again = await postAdmin(app, newAdmin("DUP@Example.COM"), s);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("CONFLICT");
    expect(await db.adminUser.count({ where: { email: "dup@example.com" } })).toBe(1);
  });

  it("concurrent duplicate-email requests create exactly one account", async () => {
    const { app } = buildApp(db);
    const s = await signIn(app, adminEmail);
    const res = await Promise.all(Array.from({ length: 8 }, () => postAdmin(app, newAdmin("race@example.com"), s)));
    const codes = res.map((r) => r.status).sort();
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(7);
    expect(await db.adminUser.count({ where: { email: "race@example.com" } })).toBe(1);
  });

  it("additional creation does not reopen public setup", async () => {
    const { app } = buildApp(db);
    const s = await signIn(app, adminEmail);
    await postAdmin(app, newAdmin("x@example.com"), s);
    expect((await request(app).get("/api/admin/auth/setup-status")).body).toEqual({ needsSetup: false });
    expect(
      (await request(app).post("/api/admin/auth/setup").set("Origin", ORIGIN).send({ name: "N", email: "n@example.com", password: PASSWORD })).status,
    ).toBe(409);
  });
});
