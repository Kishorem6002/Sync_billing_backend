import { randomUUID } from "node:crypto";
import pino from "pino";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app";
import { MemoryKeyValueStore } from "../../src/infrastructure/redis/redis";
import { createAdminUser } from "../../src/modules/auth/auth.service";
import { PERMISSIONS, ROLE_PERMISSIONS, type Permission } from "../../src/modules/auth/permissions";
import { adminAuthConfig } from "../../src/modules/auth/token.service";
import { acceptEvent } from "../../src/modules/events/event.service";
import { issueInvoiceForEvent } from "../../src/modules/invoices/invoice.service";
import { loadEnv } from "../../src/shared/config/env";
import type { ApiDeps } from "../../src/shared/types/deps";
import { cookieHeader, mintAccess, setCookies } from "../helpers/admin-auth";
import { adminRouteTable } from "../helpers/admin-routes";
import { cipher, hasDb, invoiceRequest, policy, resetDb, seedIntegration, seedProduct, seedSupplier, testDb } from "../helpers/db";

/**
 * Two-role RBAC (ADMIN, FINANCE) enforced by the backend, against real PostgreSQL over HTTP.
 * Every route in the admin router is exercised for both roles; nothing here trusts the client.
 */

const ADMIN = { email: "admin@example.com", password: "admin-password-123" };
const FINANCE = { email: "finance@example.com", password: "finance-password-123" };

/** What FINANCE may do. Anything else must be 403 (deny by default). */
const FINANCE_ALLOWED: Permission[] = ["session:read", "invoices:read", "documents:download", "analytics:read"];

type Agent = ReturnType<typeof request.agent>;

describe.skipIf(!hasDb)("two-role RBAC: ADMIN and FINANCE (PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  let deps: ApiDeps;
  let adminId: string;
  let financeId: string;
  let invoiceId: string;
  const presign = vi.fn(async (key: string, name: string, ttl: number) => ({
    url: `https://s3.example/${key}?name=${encodeURIComponent(name)}`,
    expiresAt: new Date(Date.now() + ttl * 1000),
  }));

  function makeDeps(env: Record<string, string> = {}): ApiDeps {
    return {
      env: loadEnv({ ...process.env, ...env }),
      db,
      kv: new MemoryKeyValueStore(),
      cipher,
      logger: pino({ level: "silent" }),
      storage: { putPdfOnce: vi.fn(), presignedGetUrl: presign },
      callbackPolicy: policy,
    };
  }

  beforeEach(async () => {
    await resetDb(db);
    presign.mockClear();
    deps = makeDeps();
    adminId = (await createAdminUser(db, null, { email: ADMIN.email, name: "Admin", role: "ADMIN", password: ADMIN.password })).id;
    financeId = (await createAdminUser(db, null, { email: FINANCE.email, name: "Finance", role: "FINANCE", password: FINANCE.password })).id;
    await seedSupplier(db);
    await seedProduct(db);
    const integ = await seedIntegration(db, "EFIQ_ATS");
    const p = invoiceRequest();
    const { eventId } = await acceptEvent(db, {
      integrationId: integ.id,
      type: "INVOICE_REQUEST",
      idempotencyKey: `K-${p.source_transaction_id}`,
      sourceTransactionId: p.source_transaction_id,
      payload: p,
    });
    const out = await issueInvoiceForEvent({ db, invoicePrefix: "TEST", creditNotePrefix: "TCN" }, eventId, new Date("2026-12-01T06:00:00Z"));
    if (out.kind !== "ISSUED") throw new Error("seed invoice not issued");
    invoiceId = out.documentId;
    await db.invoice.update({
      where: { id: invoiceId },
      data: { documentStatus: "GENERATED", pdfS3Key: `invoices/${invoiceId}.pdf`, pdfSha256: "a".repeat(64), pdfGeneratedAt: new Date() },
    });
  });
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  async function login(app: ReturnType<typeof createApp>, who: { email: string; password: string }) {
    const agent = request.agent(app);
    const res = await agent.post("/api/admin/auth/login").set("Origin", deps.env.CORS_ORIGIN).set("Content-Type", "application/json").send(JSON.stringify(who));
    return { agent, res, csrf: res.body.csrfToken as string, cookies: setCookies(res.headers) };
  }
  const send = (a: Agent, method: "get" | "post" | "put" | "patch", path: string, csrf: string, body: unknown = {}, key?: string) => {
    let r = a[method](`/api/admin${path}`).set("X-CSRF-Token", csrf).set("Content-Type", "application/json");
    if (key) r = r.set("Idempotency-Key", key);
    return r.send(JSON.stringify(body));
  };
  const familyOf = (accessToken: string) => JSON.parse(Buffer.from(accessToken.split(".")[1]!, "base64url").toString("utf8")).fam as string;
  const counts = async () => ({
    invoices: await db.invoice.count(),
    creditNotes: await db.creditNote.count(),
    reservations: await db.invoiceReservation.count(),
    integrations: await db.integration.count(),
    keys: await db.integrationApiKey.count(),
    users: await db.adminUser.count(),
    products: await db.product.count(),
    suppliers: await db.supplier.count(),
    outbox: await db.outbox.count(),
  });

  describe("permission matrix", () => {
    it("is exactly what the requirement allows FINANCE; ADMIN has every permission", () => {
      expect([...ROLE_PERMISSIONS.FINANCE].sort()).toEqual([...FINANCE_ALLOWED].sort());
      expect([...ROLE_PERMISSIONS.ADMIN].sort()).toEqual([...PERMISSIONS].sort());
      // Financially consequential and administrative permissions are never FINANCE's by default.
      for (const p of [
        "invoices:cancel",
        "credit_notes:issue",
        "reservations:manage",
        "catalog:manage",
        "integrations:manage",
        "integrations:read",
        "users:manage",
        "audit:read",
      ] as const) {
        expect(ROLE_PERMISSIONS.FINANCE.has(p), p).toBe(false);
      }
    });

    it("every protected admin route declares exactly one permission (deny by default)", () => {
      const routes = adminRouteTable(deps);
      expect(routes.length).toBeGreaterThanOrEqual(40);
      for (const r of routes) expect(r.permissions, `${r.method.toUpperCase()} ${r.pattern}`).toHaveLength(1);
    });
  });

  describe("authentication", () => {
    it("ADMIN and FINANCE log in with email/password; /me returns the database role and its permissions", async () => {
      const app = createApp(deps);
      for (const [who, role] of [
        [ADMIN, "ADMIN"],
        [FINANCE, "FINANCE"],
      ] as const) {
        const { agent, res, csrf } = await login(app, who);
        expect(res.status, who.email).toBe(200);
        expect(res.body.user).toMatchObject({ email: who.email, role });
        expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|scrypt|sb_at|sb_rt/);
        const me = await agent.get("/api/admin/me");
        expect(me.status).toBe(200);
        expect(me.body.user.role).toBe(role);
        expect(me.body.permissions).toEqual(PERMISSIONS.filter((p) => ROLE_PERMISSIONS[role].has(p)));
        expect(me.body.csrfToken).toBe(csrf);
      }
      const ok = await db.auditLog.findMany({ where: { action: "LOGIN_SUCCEEDED" }, orderBy: { id: "asc" } });
      expect(ok.map((r) => [r.actorId, (r.details as { role: string }).role])).toEqual([
        [adminId, "ADMIN"],
        [financeId, "FINANCE"],
      ]);
    });

    it("invalid credentials: generic 401, no cookies, audited without the password", async () => {
      const app = createApp(deps);
      for (const body of [
        { email: FINANCE.email, password: "wrong-password-1" },
        { email: "nobody@example.com", password: FINANCE.password },
      ]) {
        const { res } = await login(app, body);
        expect(res.status).toBe(401);
        expect(res.body.error).toEqual({ code: "UNAUTHENTICATED", message: "Invalid email or password" });
        expect(res.headers["set-cookie"]).toBeUndefined();
      }
      const failed = await db.auditLog.findMany({ where: { action: "LOGIN_FAILED" } });
      expect(failed).toHaveLength(2);
      expect(JSON.stringify(failed, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).not.toMatch(/wrong-password-1|finance-password-123/);
    });

    it("disabling a FINANCE account ends its session immediately and blocks login and refresh", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const adm = await login(app, ADMIN);
      expect((await fin.agent.get("/api/admin/invoices")).status).toBe(200);
      expect((await send(adm.agent, "post", `/users/${financeId}/status`, adm.csrf, { status: "DISABLED" })).status).toBe(204);

      expect((await fin.agent.get("/api/admin/invoices")).status).toBe(401);
      const refresh = await fin.agent.post("/api/admin/auth/refresh").set("Origin", deps.env.CORS_ORIGIN);
      expect(refresh.status).toBe(401);
      expect((await login(app, FINANCE)).res.status).toBe(401);
      const revoked = await db.adminRefreshToken.findMany({ where: { adminUserId: financeId } });
      expect(revoked.every((t) => t.revokedAt !== null)).toBe(true);
      const disabled = await db.auditLog.findFirstOrThrow({ where: { action: "ADMIN_USER_DISABLED", entityId: financeId } });
      expect(disabled.actorId).toBe(adminId);
    });

    it("FINANCE refresh tokens rotate, keep the FINANCE role, and reuse of a rotated token revokes the family", async () => {
      deps = makeDeps({ JWT_REFRESH_REUSE_GRACE_SECONDS: "0" });
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const firstRefresh = fin.cookies["sb_rt"]!.value;

      const rotated = await fin.agent.post("/api/admin/auth/refresh").set("Origin", deps.env.CORS_ORIGIN);
      expect(rotated.status).toBe(200);
      expect(rotated.body.user).toMatchObject({ id: financeId, role: "FINANCE" });
      const second = setCookies(rotated.headers);
      expect(second["sb_rt"]!.value).not.toBe(firstRefresh);
      expect(JSON.parse(Buffer.from(second["sb_at"]!.value.split(".")[1]!, "base64url").toString()).role).toBe("FINANCE");
      expect((await fin.agent.get("/api/admin/invoices")).status).toBe(200);

      // Replaying the first (rotated) refresh token is theft: the whole family is revoked.
      const replay = await request(app)
        .post("/api/admin/auth/refresh")
        .set("Origin", deps.env.CORS_ORIGIN)
        .set("Cookie", cookieHeader({ sb_rt: firstRefresh }));
      expect(replay.status).toBe(401);
      expect((await fin.agent.get("/api/admin/invoices")).status).toBe(401);
      expect(await db.auditLog.count({ where: { action: "ADMIN_REFRESH_TOKEN_REUSE_DETECTED", actorId: financeId } })).toBe(1);
    });

    it("logout revokes the FINANCE session", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const at = fin.cookies["sb_at"]!.value;
      expect((await fin.agent.post("/api/admin/auth/logout").set("Origin", deps.env.CORS_ORIGIN).set("X-CSRF-Token", fin.csrf)).status).toBe(204);
      const res = await request(app)
        .get("/api/admin/invoices")
        .set("Cookie", cookieHeader({ sb_at: at }));
      expect(res.status).toBe(401);
    });
  });

  describe("authorization on every admin route", () => {
    it("FINANCE is allowed exactly the FINANCE permissions and gets 403 everywhere else; denials are audited", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const routes = adminRouteTable(deps);
      let denied = 0;
      for (const r of routes) {
        const res = await send(fin.agent, r.method, r.path, fin.csrf, {}, randomUUID());
        const label = `FINANCE ${r.method.toUpperCase()} ${r.pattern} -> ${res.status} ${JSON.stringify(res.body)}`;
        if (FINANCE_ALLOWED.includes(r.permissions[0]!)) {
          expect([401, 403], label).not.toContain(res.status);
        } else {
          expect(res.status, label).toBe(403);
          expect(res.body.error, label).toEqual({ code: "FORBIDDEN", message: "Insufficient role" });
          denied++;
        }
      }
      expect(denied).toBeGreaterThanOrEqual(30);
      const audits = await db.auditLog.findMany({ where: { action: "ACCESS_DENIED", actorId: financeId } });
      expect(audits).toHaveLength(denied);
      expect(audits[0]!.details).toMatchObject({
        role: "FINANCE",
        permission: expect.any(String),
        method: expect.any(String),
        route: expect.stringMatching(/^\/api\/admin\//),
      });
    });

    it("ADMIN passes authorization on every route", async () => {
      const app = createApp(deps);
      const adm = await login(app, ADMIN);
      for (const r of adminRouteTable(deps)) {
        const res = await send(adm.agent, r.method, r.path, adm.csrf, {}, randomUUID());
        expect([401, 403], `ADMIN ${r.method.toUpperCase()} ${r.pattern} -> ${res.status} ${JSON.stringify(res.body)}`).not.toContain(res.status);
      }
      expect(await db.auditLog.count({ where: { action: "ACCESS_DENIED" } })).toBe(0);
    });

    it("FINANCE cannot perform financially consequential or administrative actions even with valid requests; nothing changes", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const before = await counts();
      const attempts: [string, "post" | "put" | "patch", string, unknown][] = [
        ["cancel invoice", "post", `/invoices/${invoiceId}/cancel`, { reason: "Customer refund" }],
        ["full credit note", "post", `/invoices/${invoiceId}/credit-notes`, { kind: "FULL", reason: "Customer refund" }],
        [
          "partial credit note",
          "post",
          `/invoices/${invoiceId}/credit-notes`,
          { kind: "PARTIAL", reason: "Discount", lines: [{ line_no: 1, taxable_value: "10.00" }] },
        ],
        ["regenerate PDF", "post", `/documents/${invoiceId}/regenerate`, {}],
        ["create reservation", "post", "/reservations", { fyCode: "2627", startNo: 100, endNo: 105, purpose: "x" }],
        ["create integration", "post", "/integrations", { code: "EVIL", name: "Evil", permissions: ["invoices:create"], callbackUrl: "https://e.example/cb" }],
        ["create product", "post", "/products", { code: "X", name: "X", hsnSac: "998314", gstRateBp: 0 }],
        ["create user", "post", "/users", { email: "evil@example.com", name: "Evil", role: "ADMIN", password: "evil-password-1" }],
      ];
      for (const [name, method, path, body] of attempts) {
        const res = await send(fin.agent, method, path, fin.csrf, body, randomUUID());
        expect(res.status, name).toBe(403);
      }
      expect(await counts()).toEqual(before);
      const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      expect([inv.status, inv.creditedAmount]).toEqual(["ISSUED", 0n]);
    });
  });

  describe("privilege escalation", () => {
    it("FINANCE cannot make itself ADMIN, create an ADMIN, or re-enable itself through the API", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      expect((await send(fin.agent, "post", `/users/${financeId}/role`, fin.csrf, { role: "ADMIN" })).status).toBe(403);
      expect((await send(fin.agent, "post", `/users/${adminId}/role`, fin.csrf, { role: "FINANCE" })).status).toBe(403);
      expect((await send(fin.agent, "post", "/users", fin.csrf, { email: "x@example.com", name: "X", role: "ADMIN", password: "xxxxxxxx1" })).status).toBe(403);
      expect((await send(fin.agent, "post", `/users/${adminId}/status`, fin.csrf, { status: "DISABLED" })).status).toBe(403);
      // Extra fields in the login body (e.g. a role) are rejected, not honoured.
      const sneaky = await request(app)
        .post("/api/admin/auth/login")
        .set("Origin", deps.env.CORS_ORIGIN)
        .set("Content-Type", "application/json")
        .send(JSON.stringify({ ...FINANCE, role: "ADMIN" }));
      expect(sneaky.status).toBe(422);
      expect((await db.adminUser.findUniqueOrThrow({ where: { id: financeId } })).role).toBe("FINANCE");
      expect((await db.adminUser.findUniqueOrThrow({ where: { id: adminId } })).status).toBe("ACTIVE");
      expect(await db.adminUser.count()).toBe(2);
    });

    it("a validly signed token claiming ADMIN for a FINANCE account is rejected (the database role is authoritative)", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const fam = familyOf(fin.cookies["sb_at"]!.value);
      const cfg = adminAuthConfig(deps.env);
      const forged = mintAccess(cfg, financeId, fam, { claims: { role: "ADMIN" } });
      const res = await request(app)
        .get("/api/admin/users")
        .set("Cookie", cookieHeader({ sb_at: forged }));
      expect(res.status).toBe(401);
      // A tampered payload without re-signing fails signature verification.
      const [h, , s] = fin.cookies["sb_at"]!.value.split(".");
      const claims = JSON.parse(Buffer.from(fin.cookies["sb_at"]!.value.split(".")[1]!, "base64url").toString());
      const tampered = `${h}.${Buffer.from(JSON.stringify({ ...claims, role: "ADMIN" })).toString("base64url")}.${s}`;
      expect(
        (
          await request(app)
            .get("/api/admin/users")
            .set("Cookie", cookieHeader({ sb_at: tampered }))
        ).status,
      ).toBe(401);
    });

    it("ADMIN changes a role: sessions of the target are revoked, the change is audited, the new role applies at next login", async () => {
      const app = createApp(deps);
      const adm = await login(app, ADMIN);
      const fin = await login(app, FINANCE);
      expect((await fin.agent.get("/api/admin/invoices")).status).toBe(200);

      const res = await send(adm.agent, "post", `/users/${financeId}/role`, adm.csrf, { role: "ADMIN" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ changed: true });
      expect((await fin.agent.get("/api/admin/invoices")).status).toBe(401);
      expect((await fin.agent.post("/api/admin/auth/refresh").set("Origin", deps.env.CORS_ORIGIN)).status).toBe(401);
      const row = await db.auditLog.findFirstOrThrow({ where: { action: "ADMIN_USER_ROLE_CHANGED", entityId: financeId } });
      expect(row.actorId).toBe(adminId);
      expect(row.details).toMatchObject({ from: "FINANCE", to: "ADMIN" });

      const again = await login(app, FINANCE);
      expect(again.res.body.user.role).toBe("ADMIN");
      expect((await again.agent.get("/api/admin/users")).status).toBe(200);

      // Same role again is a no-op; own role cannot be changed; unknown roles are rejected.
      expect((await send(adm.agent, "post", `/users/${financeId}/role`, adm.csrf, { role: "ADMIN" })).body).toEqual({ changed: false });
      expect((await send(adm.agent, "post", `/users/${adminId}/role`, adm.csrf, { role: "FINANCE" })).status).toBe(409);
      expect((await send(adm.agent, "post", `/users/${financeId}/role`, adm.csrf, { role: "SUPERADMIN" })).status).toBe(422);
      expect((await send(adm.agent, "post", `/users/${randomUUID()}/role`, adm.csrf, { role: "FINANCE" })).status).toBe(404);
      expect(await db.auditLog.count({ where: { action: "ADMIN_USER_ROLE_CHANGED" } })).toBe(1);
    });

    it("ADMIN creates a FINANCE user (role required) who can log in with FINANCE access only", async () => {
      const app = createApp(deps);
      const adm = await login(app, ADMIN);
      const noRole = await send(adm.agent, "post", "/users", adm.csrf, { email: "f2@example.com", name: "F2", password: "f2-password-12" });
      expect(noRole.status).toBe(422);
      const created = await send(adm.agent, "post", "/users", adm.csrf, { email: "f2@example.com", name: "F2", role: "FINANCE", password: "f2-password-12" });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ email: "f2@example.com", role: "FINANCE", status: "ACTIVE" });
      const f2 = await login(app, { email: "f2@example.com", password: "f2-password-12" });
      expect(f2.res.body.user.role).toBe("FINANCE");
      expect((await f2.agent.get("/api/admin/users")).status).toBe(403);
      expect(await db.auditLog.count({ where: { action: "ADMIN_USER_CREATED", actorId: adminId } })).toBe(1);
    });
  });

  describe("FINANCE invoice operations", () => {
    it("lists, filters by date and reads invoice detail; unknown invoices are 404; no secrets in responses", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const list = await fin.agent.get("/api/admin/invoices?limit=10");
      expect(list.status).toBe(200);
      expect(list.body.items).toHaveLength(1);
      expect((await fin.agent.get("/api/admin/invoices?from=2026-12-01&to=2026-12-31")).body.items).toHaveLength(1);
      expect((await fin.agent.get("/api/admin/invoices?from=2027-01-01")).body.items).toHaveLength(0);
      expect((await fin.agent.get("/api/admin/invoices?from=2026-12-31&to=2026-12-01")).status).toBe(422);
      expect((await fin.agent.get("/api/admin/invoices?from=not-a-date")).status).toBe(422);

      const detail = await fin.agent.get(`/api/admin/invoices/${invoiceId}`);
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({ id: invoiceId, amounts: { taxable: "1000.00", total: "1180.00" }, customer: { name: "Asha Kumar" } });
      expect(detail.body.lines[0]).toMatchObject({ gstRatePercent: "18", taxable: "1000.00" });
      const text = JSON.stringify([list.body, detail.body]);
      expect(text).not.toMatch(/secret|Encrypted|passwordHash|apiKey|webhook/i);
      expect((await fin.agent.get(`/api/admin/invoices/${randomUUID()}`)).status).toBe(404);
      expect((await fin.agent.get("/api/admin/invoices/not-a-uuid")).status).toBe(404);
    });

    it("PDF download links: FINANCE and ADMIN get a link and every issue is audited; anonymous and not-ready are refused", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const res = await fin.agent.get(`/api/admin/invoices/${invoiceId}/document`);
      expect(res.status).toBe(200);
      expect(res.body.url).toContain(`invoices/${invoiceId}.pdf`);
      expect(presign).toHaveBeenCalledWith(`invoices/${invoiceId}.pdf`, "TEST/2627/00001.pdf", deps.env.DOCUMENT_URL_TTL_SECONDS);
      const row = await db.auditLog.findFirstOrThrow({ where: { action: "DOCUMENT_DOWNLOAD_LINK_ISSUED" } });
      expect([row.actorId, row.entityType, row.entityId]).toEqual([financeId, "invoice", invoiceId]);
      expect(JSON.stringify(row.details)).not.toContain("https://");

      expect((await request(app).get(`/api/admin/invoices/${invoiceId}/document`)).status).toBe(401);
      expect((await fin.agent.get(`/api/admin/invoices/${randomUUID()}/document`)).status).toBe(404);
      await db.$executeRaw`UPDATE "invoice" SET "document_status" = 'PENDING' WHERE "id" = ${invoiceId}::uuid`;
      presign.mockClear();
      const pending = await fin.agent.get(`/api/admin/invoices/${invoiceId}/document`);
      expect(pending.status).toBe(409);
      expect(pending.body.error.code).toBe("DOCUMENT_NOT_READY");
      expect(presign).not.toHaveBeenCalled();
      // FINANCE can never trigger regeneration.
      expect((await send(fin.agent, "post", `/documents/${invoiceId}/regenerate`, fin.csrf)).status).toBe(403);
    });

    it("invoice history shows document events only, without IPs or security events", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      await fin.agent.get(`/api/admin/invoices/${invoiceId}/document`);
      const res = await fin.agent.get(`/api/admin/invoices/${invoiceId}/history`);
      expect(res.status).toBe(200);
      const actions = res.body.items.map((i: { action: string }) => i.action);
      expect(actions).toEqual(expect.arrayContaining(["INVOICE_ISSUED", "DOCUMENT_DOWNLOAD_LINK_ISSUED"]));
      expect(actions).not.toContain("LOGIN_SUCCEEDED");
      for (const item of res.body.items) {
        expect(item).not.toHaveProperty("ip");
        expect(["invoice", "credit_note"]).toContain(item.entityType);
      }
      expect((await fin.agent.get(`/api/admin/invoices/${randomUUID()}/history`)).status).toBe(404);
      // The full audit log (logins, IPs, key rotations) stays ADMIN-only.
      expect((await fin.agent.get("/api/admin/audit")).status).toBe(403);
    });

    it("revenue analytics: aggregates only, correct sums, validated input", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const res = await fin.agent.get("/api/admin/analytics/revenue?from=2026-12-01&to=2026-12-31&groupBy=day");
      expect(res.status).toBe(200);
      expect(res.body.invoices.totals).toEqual({ count: 1, taxable: "1000.00", cgst: "90.00", sgst: "90.00", igst: "0.00", total: "1180.00" });
      expect(res.body.invoices.byPeriod).toEqual([
        { period: "2026-12-01", count: 1, taxable: "1000.00", cgst: "90.00", sgst: "90.00", igst: "0.00", total: "1180.00" },
      ]);
      expect(res.body.invoices.bySource).toEqual([expect.objectContaining({ source: "EFIQ_ATS", count: 1 })]);
      expect(res.body.creditNotes.totals.count).toBe(0);
      expect(res.body.invoiceStatusCounts).toEqual([{ status: "ISSUED", paymentStatus: "PAID", count: 1 }]);
      expect(JSON.stringify(res.body)).not.toMatch(/Asha|asha@|customer|secret/i);

      const month = await fin.agent.get("/api/admin/analytics/revenue?from=2026-04-01&to=2027-03-31");
      expect(month.body.invoices.byPeriod).toEqual([expect.objectContaining({ period: "2026-12", count: 1 })]);
      expect((await fin.agent.get("/api/admin/analytics/revenue?from=2026-12-01&to=2026-12-31&integration=EFIQ_ATS")).body.invoices.totals.count).toBe(1);
      expect((await fin.agent.get("/api/admin/analytics/revenue?from=2026-12-01&to=2026-12-31&integration=NOPE")).status).toBe(404);
      expect((await fin.agent.get("/api/admin/analytics/revenue?from=2026-12-31&to=2026-12-01")).status).toBe(422);
      expect((await fin.agent.get("/api/admin/analytics/revenue?from=2026-12-01")).status).toBe(422);
      expect((await fin.agent.get("/api/admin/analytics/revenue?from=2026-12-01&to=2026-12-31&groupBy=year")).status).toBe(422);
      expect((await fin.agent.get("/api/admin/analytics/revenue?from=2026-12-01&to=2026-12-31&x=1")).status).toBe(422);
      expect((await request(app).get("/api/admin/analytics/revenue?from=2026-12-01&to=2026-12-31")).status).toBe(401);
    });
  });

  describe("audit of financially consequential attempts", () => {
    it("a rejected ADMIN cancellation is audited with the outcome code; a successful one is audited as INVOICE_CANCELLED", async () => {
      const app = createApp(deps);
      const adm = await login(app, ADMIN);
      const bad = await send(adm.agent, "post", `/invoices/${invoiceId}/cancel`, adm.csrf, { reason: "x" }, randomUUID());
      expect(bad.status).toBe(422);
      const rejected = await db.auditLog.findFirstOrThrow({ where: { action: "INVOICE_CANCEL_REJECTED" } });
      expect([rejected.actorId, rejected.entityId, (rejected.details as { code: string }).code]).toEqual([adminId, invoiceId, "VALIDATION_FAILED"]);

      const ok = await send(adm.agent, "post", `/invoices/${invoiceId}/cancel`, adm.csrf, { reason: "Customer refund" }, randomUUID());
      expect(ok.status).toBe(201);
      expect(await db.auditLog.count({ where: { action: "INVOICE_CANCELLED", actorId: adminId } })).toBe(1);
      const again = await send(adm.agent, "post", `/invoices/${invoiceId}/cancel`, adm.csrf, { reason: "Customer refund" }, randomUUID());
      expect(again.status).toBeGreaterThanOrEqual(400);
      expect(await db.auditLog.count({ where: { action: "INVOICE_CANCEL_REJECTED" } })).toBe(2);
    });

    it("no audit row ever contains a password, token or CSRF value", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const adm = await login(app, ADMIN);
      await login(app, { email: FINANCE.email, password: "bad-password-x" });
      await send(fin.agent, "post", "/users", fin.csrf, { email: "e@example.com", name: "E", role: "ADMIN", password: "evil-password-9" });
      await send(adm.agent, "post", "/users", adm.csrf, { email: "n@example.com", name: "N", role: "FINANCE", password: "new-user-password-9" });
      await fin.agent.post("/api/admin/auth/refresh").set("Origin", deps.env.CORS_ORIGIN);
      const all = JSON.stringify(await db.auditLog.findMany(), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
      for (const secret of [
        FINANCE.password,
        ADMIN.password,
        "bad-password-x",
        "evil-password-9",
        "new-user-password-9",
        fin.csrf,
        adm.csrf,
        fin.cookies["sb_at"]!.value,
        fin.cookies["sb_rt"]!.value,
        adm.cookies["sb_rt"]!.value,
      ]) {
        expect(all).not.toContain(secret);
      }
    });
  });

  describe("concurrency", () => {
    it("concurrent requests from both roles are each authorized independently and correctly", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const adm = await login(app, ADMIN);
      const calls = Array.from({ length: 60 }, (_, i) => {
        switch (i % 4) {
          case 0:
            return fin.agent.get("/api/admin/invoices").then((r) => ["fin-read", r.status] as const);
          case 1:
            return fin.agent.get("/api/admin/users").then((r) => ["fin-admin", r.status] as const);
          case 2:
            return adm.agent.get("/api/admin/users").then((r) => ["adm-admin", r.status] as const);
          default:
            return fin.agent.get(`/api/admin/invoices/${invoiceId}`).then((r) => ["fin-detail", r.status] as const);
        }
      });
      const results = await Promise.all(calls);
      const expected = { "fin-read": 200, "fin-admin": 403, "adm-admin": 200, "fin-detail": 200 } as const;
      for (const [kind, status] of results) expect(status, kind).toBe(expected[kind]);
      expect(await db.auditLog.count({ where: { action: "ACCESS_DENIED", actorId: financeId } })).toBe(15);
    });

    it("concurrent requests while the account is disabled never succeed after the disable commits", async () => {
      const app = createApp(deps);
      const fin = await login(app, FINANCE);
      const adm = await login(app, ADMIN);
      expect((await send(adm.agent, "post", `/users/${financeId}/status`, adm.csrf, { status: "DISABLED" })).status).toBe(204);
      const after = await Promise.all(Array.from({ length: 20 }, () => fin.agent.get("/api/admin/invoices").then((r) => r.status)));
      expect(new Set(after)).toEqual(new Set([401]));
    });
  });
});
