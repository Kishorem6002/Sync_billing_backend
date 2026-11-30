import pino from "pino";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app";
import { MemoryKeyValueStore } from "../../src/infrastructure/redis/redis";
import { loadEnv } from "../../src/shared/config/env";
import type { ApiDeps } from "../../src/shared/types/deps";
import { setCookies } from "../helpers/admin-auth";
import { clientSignRequest } from "../helpers/client-signing";
import { cipher, hasDb, invoiceRequest, policy, resetDb, seedAdmin, seedIntegration, seedProduct, seedSupplier, testDb } from "../helpers/db";

describe.skipIf(!hasDb)("HTTP API (Express + PostgreSQL)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  let kv: MemoryKeyValueStore;
  let deps: ApiDeps;
  let integ: Awaited<ReturnType<typeof seedIntegration>>;

  const makeDeps = (over: Partial<ApiDeps> = {}): ApiDeps => ({
    env: loadEnv({ ...process.env }),
    db,
    kv,
    cipher,
    logger: pino({ level: "silent" }),
    storage: { putPdfOnce: vi.fn(), presignedGetUrl: vi.fn(async () => ({ url: "https://s3.example/signed", expiresAt: new Date(Date.now() + 300_000) })) },
    callbackPolicy: policy,
    ...over,
  });

  beforeEach(async () => {
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    integ = await seedIntegration(db);
    kv = new MemoryKeyValueStore();
    deps = makeDeps();
  });
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  const signedPost = (app: ReturnType<typeof createApp>, path: string, body: unknown, key: string, creds = integ) => {
    const raw = JSON.stringify(body);
    return request(app)
      .post(path)
      .set(clientSignRequest({ keyId: creds.keyId, secret: creds.apiSecret }, "POST", path, raw))
      .set("Content-Type", "application/json")
      .set("Idempotency-Key", key)
      .send(raw);
  };
  const signedGet = (app: ReturnType<typeof createApp>, path: string, creds = integ) =>
    request(app)
      .get(path)
      .set(clientSignRequest({ keyId: creds.keyId, secret: creds.apiSecret }, "GET", path, ""));

  describe("integration routes", () => {
    it("accepts a signed invoice request with 202 and the documented body", async () => {
      const app = createApp(deps);
      const res = await signedPost(app, "/api/v1/integrations/invoices", invoiceRequest({ source_transaction_id: "txn_1" }), "EFIQ_ATS-txn_1");
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ success: true, status: "PROCESSING" });
      expect(res.body.event_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.headers["x-request-id"]).toBeTruthy();
      const status = await signedGet(app, "/api/v1/integrations/transactions/txn_1");
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({ event_id: res.body.event_id, status: "ACCEPTED" });
    });

    it("idempotent retry returns the same event; changed body with the same key returns 409", async () => {
      const app = createApp(deps);
      const p = invoiceRequest();
      const a = await signedPost(app, "/api/v1/integrations/invoices", p, "EFIQ_ATS-same");
      const b = await signedPost(app, "/api/v1/integrations/invoices", p, "EFIQ_ATS-same");
      expect(b.status).toBe(202);
      expect(b.body.event_id).toBe(a.body.event_id);
      const c = await signedPost(app, "/api/v1/integrations/invoices", { ...p, transaction: { ...p.transaction, description: "changed" } }, "EFIQ_ATS-same");
      expect(c.status).toBe(409);
      expect(c.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    });

    it("rejects tampering, replay, missing idempotency key and invalid bodies", async () => {
      const app = createApp(deps);
      const path = "/api/v1/integrations/invoices";
      const raw = JSON.stringify(invoiceRequest());
      const headers = clientSignRequest({ keyId: integ.keyId, secret: integ.apiSecret }, "POST", path, raw);
      const tampered = await request(app)
        .post(path)
        .set(headers)
        .set("Content-Type", "application/json")
        .set("Idempotency-Key", "EFIQ_ATS-t1")
        .send(raw.replace("1000.00", "1.00"));
      expect(tampered.status).toBe(401);
      expect(tampered.body.error.code).toBe("SIGNATURE_INVALID");

      const ok = await request(app).post(path).set(headers).set("Content-Type", "application/json").set("Idempotency-Key", "EFIQ_ATS-t1").send(raw);
      expect(ok.status).toBe(202);
      const replay = await request(app).post(path).set(headers).set("Content-Type", "application/json").set("Idempotency-Key", "EFIQ_ATS-t1").send(raw);
      expect(replay.status).toBe(401);
      expect(replay.body.error.code).toBe("NONCE_REUSED");

      expect((await signedPost(app, path, invoiceRequest(), "")).status).toBe(400);
      const bad = await signedPost(app, path, { ...invoiceRequest(), items: [] }, "EFIQ_ATS-bad1");
      expect(bad.status).toBe(422);
      expect(bad.body.error.code).toBe("VALIDATION_FAILED");
      const floats = await signedPost(
        app,
        path,
        { ...invoiceRequest(), items: [{ product_code: "ATS_PRO", name: "x", quantity: 1, unit_price: 10.5 }] },
        "EFIQ_ATS-bad2",
      );
      expect(floats.status).toBe(422);
      const override = await signedPost(app, path, { ...invoiceRequest(), branding: { logo: "evil" } }, "EFIQ_ATS-bad3");
      expect(override.status).toBe(422); // body cannot carry identity/branding
    });

    it("enforces per-integration permissions and activation", async () => {
      const readOnly = await seedIntegration(db, "EFIQ_ONE", { permissions: ["invoices:read"] });
      const pending = await seedIntegration(db, "EFIQ_BIOMETRIC", { activate: false });
      const app = createApp(deps);
      const denied = await signedPost(app, "/api/v1/integrations/invoices", invoiceRequest(), "EFIQ_ONE-1", readOnly);
      expect(denied.status).toBe(403);
      const notActive = await signedPost(app, "/api/v1/integrations/invoices", invoiceRequest(), "EFIQ_BIOMETRIC-1", pending);
      expect(notActive.status).toBe(403);
      const tc = await signedPost(app, "/api/v1/integrations/test-connection", {}, "EFIQ_BIOMETRIC-tc", pending);
      expect(tc.status).toBe(200);
      expect(tc.body).toEqual({ success: true, integration: "EFIQ_BIOMETRIC" });
    });

    it("an integration can only read its own invoices", async () => {
      const other = await seedIntegration(db, "REWARDS");
      const app = createApp(deps);
      await signedPost(app, "/api/v1/integrations/invoices", invoiceRequest({ source_transaction_id: "txn_own" }), "EFIQ_ATS-own");
      expect((await signedGet(app, "/api/v1/integrations/transactions/txn_own", other)).status).toBe(404);
      const fakeInvoice = "3f1f8a52-6d2c-4b6e-9a3e-2f0d9b7c1a11";
      expect((await signedGet(app, `/api/v1/integrations/invoices/${fakeInvoice}/document`, other)).status).toBe(404);
    });

    it("revocation is immediate", async () => {
      const app = createApp(deps);
      await db.integrationApiKey.updateMany({ where: { keyId: integ.keyId }, data: { status: "REVOKED" } });
      const res = await signedPost(app, "/api/v1/integrations/test-connection", {}, "x-revoked-1");
      expect(res.status).toBe(401);
    });

    it("fails closed with 503 when Redis (nonce store) is down", async () => {
      kv.available = false;
      const res = await signedPost(createApp(deps), "/api/v1/integrations/invoices", invoiceRequest(), "EFIQ_ATS-down");
      expect(res.status).toBe(503);
      expect(await db.integrationEvent.count()).toBe(0);
    });

    it("rate-limits per integration", async () => {
      await db.integration.update({ where: { id: integ.id }, data: { rateLimitPerMin: 2 } });
      const app = createApp(deps);
      const codes = [];
      for (let i = 0; i < 3; i++) codes.push((await signedPost(app, "/api/v1/integrations/test-connection", {}, `rl-key-${i}0000`)).status);
      expect(codes).toEqual([200, 200, 429]);
    });
  });

  describe("host routing", () => {
    it("serves admin only on the public host and integrations only privately", async () => {
      const app = createApp(makeDeps({ env: loadEnv({ ...process.env, ENFORCE_HOST_ROUTING: "true" }) }));
      const pub = deps.env.PUBLIC_HOST;
      expect((await request(app).post("/api/v1/integrations/test-connection").set("Host", pub)).status).toBe(404);
      expect((await request(app).get("/api/admin/me").set("Host", "sync-billing-api.railway.internal:8080")).status).toBe(404);
      expect((await request(app).get("/api/admin/me").set("Host", pub)).status).toBe(401);
      expect((await request(app).get("/api/admin/me").set("Host", "evil.example").set("X-Forwarded-Host", pub)).status).toBe(404);
      expect((await request(app).get("/health/live").set("Host", pub)).status).toBe(200);
    });
  });

  describe("admin authentication, CSRF and the single ADMIN role", () => {
    const origin = () => deps.env.CORS_ORIGIN;

    async function loginAdmin() {
      const user = await seedAdmin(db);
      const agent = request.agent(createApp(deps));
      const res = await agent.post("/api/admin/auth/login").set("Origin", origin()).send({ email: user.email, password: user.password });
      expect(res.status).toBe(200);
      return { agent, csrf: res.body.csrfToken as string, user };
    }

    it("logs in with access/refresh cookies that are HttpOnly and SameSite=Strict", async () => {
      const user = await seedAdmin(db);
      const res = await request(createApp(deps)).post("/api/admin/auth/login").set("Origin", origin()).send({ email: user.email, password: user.password });
      const cookies = setCookies(res.headers);
      expect(cookies["sb_at"]!.attrs).toMatch(/Path=\/api\/admin(;|$)/);
      expect(cookies["sb_rt"]!.attrs).toMatch(/Path=\/api\/admin\/auth(;|$)/);
      for (const c of Object.values(cookies)) {
        expect(c.attrs).toMatch(/HttpOnly/i);
        expect(c.attrs).toMatch(/SameSite=Strict/i);
      }
    });

    it("rejects bad passwords, locks after repeated failures, and audits", async () => {
      const user = await seedAdmin(db);
      const app = createApp(deps);
      for (let i = 0; i < 10; i++) {
        expect(
          (await request(app).post("/api/admin/auth/login").set("Origin", origin()).send({ email: user.email, password: "wrong-password-x" })).status,
        ).toBe(401);
      }
      const locked = await request(app).post("/api/admin/auth/login").set("Origin", origin()).send({ email: user.email, password: user.password });
      expect(locked.status).toBe(423);
      expect(await db.auditLog.count({ where: { action: "LOGIN_FAILED" } })).toBe(10);
    });

    it("requires the CSRF token on state-changing requests and rejects foreign origins", async () => {
      const { agent, csrf } = await loginAdmin();
      const body = { code: "P1", name: "P1", hsnSac: "998314", gstRateBp: 1800 };
      expect((await agent.post("/api/admin/products").set("Origin", origin()).send(body)).status).toBe(403);
      expect((await agent.post("/api/admin/products").set("Origin", "https://evil.example").set("X-CSRF-Token", csrf).send(body)).status).toBe(403);
      expect((await agent.post("/api/admin/products").set("Origin", origin()).set("X-CSRF-Token", csrf).send(body)).status).toBe(201);
      expect(
        (await request(createApp(deps)).post("/api/admin/auth/login").set("Origin", "https://evil.example").send({ email: "a@b.co", password: "x" })).status,
      ).toBe(403);
    });

    it("ADMIN has full access: manages integrations (secrets shown once) and finance operations", async () => {
      const adm = await loginAdmin();
      expect((await adm.agent.get("/api/admin/integrations")).status).toBe(200);
      expect((await adm.agent.get("/api/admin/invoices")).status).toBe(200);
      const created = await adm.agent
        .post("/api/admin/integrations")
        .set("Origin", origin())
        .set("X-CSRF-Token", adm.csrf)
        .send({ code: "NEW_APP", name: "New App", permissions: ["invoices:create"], callbackUrl: "https://new.example.com/hook" });
      expect(created.status).toBe(201);
      expect(created.body.credentials.apiSecret).toMatch(/^sk_/);
      const fetched = await adm.agent.get(`/api/admin/integrations/${created.body.integration.id}`);
      expect(JSON.stringify(fetched.body)).not.toContain(created.body.credentials.apiSecret);
      expect(JSON.stringify(fetched.body)).not.toContain("secretEnc");
      expect(JSON.stringify(fetched.body)).not.toContain("webhookSecretEnc");
    });

    it("disabling a user ends their access immediately", async () => {
      const { agent, user } = await loginAdmin();
      expect((await agent.get("/api/admin/me")).status).toBe(200);
      await db.adminUser.update({ where: { id: user.id }, data: { status: "DISABLED" } });
      expect((await agent.get("/api/admin/me")).status).toBe(401);
    });
  });
});
