import pino from "pino";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app";
import { MemoryKeyValueStore } from "../../src/infrastructure/redis/redis";
import { redisKeys } from "../../src/infrastructure/redis/redis-keys";
import { INTEGRATION_PREAUTH_FAILURES_PER_MIN } from "../../src/shared/config/constants";
import { loadEnv } from "../../src/shared/config/env";
import { SecretCipher } from "../../src/shared/security/encryption";
import type { ApiDeps } from "../../src/shared/types/deps";
import { clientSignRequest } from "../helpers/client-signing";

/**
 * /api/v1/integrations: the per-IP pre-authentication limiter runs before the API-key lookup and
 * HMAC verification, and counts only requests that fail to authenticate.
 */
const cipher = new SecretCipher(Buffer.alloc(32, 7).toString("base64"));
const keyId = "efiq_ats_dev_abcdefghij";
const secret = "sk_test_secret_value";
const PATH = "/api/v1/integrations/test-connection";
const PREAUTH_LIMIT = INTEGRATION_PREAUTH_FAILURES_PER_MIN;

function setup(opts: { integrationLimit?: number | null } = {}) {
  const key = {
    id: "k1",
    keyId,
    secretEnc: cipher.encrypt(secret),
    status: "ACTIVE",
    expiresAt: null,
    integration: { id: "i1", code: "EFIQ_ATS", name: "EFIQ ATS", status: "ACTIVE", permissions: [], rateLimitPerMin: opts.integrationLimit ?? null },
  };
  const db = {
    integrationApiKey: {
      findUnique: vi.fn(async ({ where }: { where: { keyId: string } }) => (where.keyId === keyId ? key : null)),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  };
  const kv = new MemoryKeyValueStore();
  const deps: ApiDeps = {
    env: loadEnv({ ...process.env, INTEGRATION_RATE_LIMIT_PER_MIN: "100000" }),
    db: db as never,
    kv,
    cipher,
    logger: pino({ level: "silent" }),
    storage: { putPdfOnce: vi.fn(), presignedGetUrl: vi.fn() },
    callbackPolicy: { privateHostSuffixes: [".railway.internal"] },
  };
  return { app: createApp(deps), db, kv };
}

const settle = () => new Promise((r) => setTimeout(r, 10));
/** The pre-auth counter for one client IP in the current window. */
const preAuthCount = async (kv: MemoryKeyValueStore, ip: string) =>
  Number((await kv.get(redisKeys.rateLimit("int-preauth", ip, Math.floor(Date.now() / 60_000)))) ?? 0);

function signedPost(app: ReturnType<typeof setup>["app"], ip: string, signingSecret = secret, id = keyId) {
  const body = "{}";
  return request(app)
    .post(PATH)
    .set("X-Forwarded-For", ip)
    .set("Content-Type", "application/json")
    .set(clientSignRequest({ keyId: id, secret: signingSecret }, "POST", PATH, body))
    .send(body);
}

/**
 * The pre-auth limiter uses fixed 60 s windows aligned to the clock. A test that counts within one
 * window must not straddle a boundary, so each test starts at least 10 s before the next one.
 */
async function startInFreshWindow() {
  const msLeft = 60_000 - (Date.now() % 60_000);
  if (msLeft < 10_000) await new Promise((r) => setTimeout(r, msLeft + 50));
}

describe("integration API pre-authentication rate limit", () => {
  beforeEach(startInFreshWindow, 15_000);
  it("rejects repeated unauthenticated requests with 429 before any API-key lookup", async () => {
    const { app, db } = setup();
    const statuses = [];
    for (let i = 0; i < PREAUTH_LIMIT + 3; i++) statuses.push((await signedPost(app, "203.0.113.10", secret, "efiq_unknown_dev_zzzzzzzzzz")).status);
    expect(statuses).toEqual([...Array(PREAUTH_LIMIT).fill(401), 429, 429, 429]);
    // Only the requests admitted by the limiter reached the database.
    expect(db.integrationApiKey.findUnique).toHaveBeenCalledTimes(PREAUTH_LIMIT);
  });

  it("counts bad signatures too, and the 429 carries Retry-After", async () => {
    const { app } = setup();
    for (let i = 0; i < PREAUTH_LIMIT; i++) expect((await signedPost(app, "203.0.113.11", "sk_wrong_secret_value")).status).toBe(401);
    const limited = await signedPost(app, "203.0.113.11", "sk_wrong_secret_value");
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThanOrEqual(0);
  });

  it("successful requests consume nothing: sequential traffic beyond the quota is never throttled", async () => {
    const { app, kv } = setup();
    for (let i = 0; i < PREAUTH_LIMIT + 50; i++) expect((await signedPost(app, "203.0.113.12")).status).toBe(200);
    await settle();
    expect(await preAuthCount(kv, "203.0.113.12")).toBe(0);
  });

  it("successful requests consume nothing: a concurrent burst of 200 signed requests all succeed", async () => {
    const { app, kv } = setup();
    const res = await Promise.all(Array.from({ length: 200 }, () => signedPost(app, "203.0.113.15")));
    expect(res.map((r) => r.status).filter((s) => s !== 200)).toEqual([]);
    await settle();
    expect(await preAuthCount(kv, "203.0.113.15")).toBe(0);
  });

  it("only failed authentications consume the quota, and exactly one unit each", async () => {
    const { app, kv } = setup();
    for (let i = 0; i < 7; i++) await signedPost(app, "203.0.113.16");
    for (let i = 0; i < 3; i++) expect((await signedPost(app, "203.0.113.16", "sk_wrong_secret_value")).status).toBe(401);
    for (let i = 0; i < 2; i++) expect((await request(app).post(PATH).set("X-Forwarded-For", "203.0.113.16").send("{}")).status).toBe(401); // no auth headers
    for (let i = 0; i < 7; i++) await signedPost(app, "203.0.113.16");
    await settle();
    expect(await preAuthCount(kv, "203.0.113.16")).toBe(5);
  });

  it("is per client IP: another client's failures do not affect a legitimate caller", async () => {
    const { app } = setup();
    const w0 = Math.floor(Date.now() / 60_000);
    for (let i = 0; i < PREAUTH_LIMIT + 2; i++) await signedPost(app, "198.51.100.66", "sk_wrong_secret_value");
    expect(Math.floor(Date.now() / 60_000)).toBe(w0); // still inside the window the failures were counted in
    expect((await signedPost(app, "198.51.100.66")).status).toBe(429);
    expect((await signedPost(app, "203.0.113.13")).status).toBe(200);
  });

  it("keeps the per-integration limit after authentication", async () => {
    const { app } = setup({ integrationLimit: 2 });
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await signedPost(app, "203.0.113.14")).status);
    expect(statuses).toEqual([200, 200, 429]);
  });
});
