import pino from "pino";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app";
import { MemoryKeyValueStore } from "../../src/infrastructure/redis/redis";
import { SecretCipher } from "../../src/shared/security/encryption";
import { loadEnv } from "../../src/shared/config/env";
import type { ApiDeps } from "../../src/shared/types/deps";

/**
 * Reproduces the Thunder Client "VALIDATION_FAILED: email/password undefined" report without a
 * database: express.json() parses only Content-Type application/json, so the same JSON text
 * sent as text/plain (or as a form) never reaches the validator.
 */
function app() {
  const db = {
    adminUser: { findUnique: vi.fn(async () => null) },
    auditLog: { create: vi.fn(async () => ({})) },
  };
  const deps: ApiDeps = {
    env: loadEnv({ ...process.env }),
    db: db as never,
    kv: new MemoryKeyValueStore(),
    cipher: new SecretCipher(Buffer.alloc(32, 3).toString("base64")),
    logger: pino({ level: "silent" }),
    storage: { putPdfOnce: vi.fn(), presignedGetUrl: vi.fn() },
    callbackPolicy: { privateHostSuffixes: [".railway.internal"] },
  };
  return { app: createApp(deps), db };
}

/** Browsers always send Origin on POST; login requires it (see the Origin tests in admin-jwt.test.ts). */
const PORTAL = process.env["CORS_ORIGIN"]!;
const body = JSON.stringify({ email: "admin@example.com", password: "not-the-password-123" });

describe("admin login request body handling", () => {
  it("parses application/json and reaches the credential check (401, not 422)", async () => {
    const { app: a, db } = app();
    const res = await request(a).post("/api/admin/auth/login").set("Origin", PORTAL).set("Content-Type", "application/json").send(body);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
    expect(db.adminUser.findUnique).toHaveBeenCalledWith({ where: { email: "admin@example.com" } });
  });

  it("accepts application/json with a charset parameter", async () => {
    const res = await request(app().app).post("/api/admin/auth/login").set("Origin", PORTAL).set("Content-Type", "application/json; charset=utf-8").send(body);
    expect(res.status).toBe(401);
  });

  it("rejects JSON text sent as text/plain with a clear 400 instead of undefined-field errors", async () => {
    const { app: a, db } = app();
    const res = await request(a).post("/api/admin/auth/login").set("Origin", PORTAL).set("Content-Type", "text/plain").send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: "MALFORMED_REQUEST", message: "Content-Type must be application/json" });
    expect(db.adminUser.findUnique).not.toHaveBeenCalled();
  });

  it("rejects form-encoded credentials the same way", async () => {
    const res = await request(app().app)
      .post("/api/admin/auth/login")
      .set("Origin", PORTAL)
      .type("form")
      .send({ email: "admin@example.com", password: "x".repeat(12) });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("MALFORMED_REQUEST");
  });

  it("keeps strict validation: an empty or incomplete JSON body is still 422", async () => {
    const empty = await request(app().app).post("/api/admin/auth/login").set("Origin", PORTAL).set("Content-Type", "application/json").send("{}");
    expect(empty.status).toBe(422);
    expect(empty.body.error.code).toBe("VALIDATION_FAILED");
    const extra = await request(app().app)
      .post("/api/admin/auth/login")
      .set("Origin", PORTAL)
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ email: "admin@example.com", password: "x".repeat(12), role: "ADMIN" }));
    expect(extra.status).toBe(422);
  });

  it("rejects malformed JSON with 400 and does not leak the body", async () => {
    const res = await request(app().app)
      .post("/api/admin/auth/login")
      .set("Origin", PORTAL)
      .set("Content-Type", "application/json")
      .send('{"email": "admin@example.com", "password": ');
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("admin@example.com");
  });

  it("rejects a foreign Origin on login", async () => {
    const res = await request(app().app).post("/api/admin/auth/login").set("Origin", "https://evil.example").set("Content-Type", "application/json").send(body);
    expect(res.status).toBe(403);
  });
});
