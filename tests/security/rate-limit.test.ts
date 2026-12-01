import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { errorHandler } from "../../src/api/middleware/error.middleware";
import { rateLimit, refundableRateLimit, type RateLimitOptions } from "../../src/api/middleware/rate-limit.middleware";
import { redisKeys } from "../../src/infrastructure/redis/redis-keys";
import { MemoryKeyValueStore, type KeyValueStore } from "../../src/infrastructure/redis/redis";

/** A minimal app wired like the real one: one trusted proxy hop, the shared error handler. */
function appWith(kv: KeyValueStore, opts: RateLimitOptions, handler: express.RequestHandler = (_req, res) => void res.json({ ok: true })) {
  const app = express();
  app.set("trust proxy", 1);
  app.get("/r", rateLimit(kv, opts), handler);
  app.use(errorHandler(pino({ level: "silent" })));
  return app;
}

const settle = () => new Promise((r) => setImmediate(r));

describe("Redis-backed rate limiter (express-rate-limit over KeyValueStore)", () => {
  it("returns 429 RATE_LIMITED with Retry-After and RateLimit headers once the limit is exceeded", async () => {
    const app = appWith(new MemoryKeyValueStore(), { bucket: "t1", windowSeconds: 60, limit: 3 });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const ok = await request(app).get("/r");
      statuses.push(ok.status);
      expect(ok.headers["ratelimit-limit"]).toBe("3");
      expect(ok.headers["ratelimit-remaining"]).toBe(String(2 - i));
    }
    const limited = await request(app).get("/r");
    expect([...statuses, limited.status]).toEqual([200, 200, 200, 429]);
    expect(limited.body).toEqual({ error: { code: "RATE_LIMITED", message: "Too many requests" } });
    const retryAfter = Number(limited.headers["retry-after"]);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(limited.headers["ratelimit-remaining"]).toBe("0");
  });

  it("admits exactly `limit` of many concurrent requests", async () => {
    const app = appWith(new MemoryKeyValueStore(), { bucket: "t2", windowSeconds: 60, limit: 15 });
    const res = await Promise.all(Array.from({ length: 40 }, () => request(app).get("/r")));
    expect(res.filter((r) => r.status === 200)).toHaveLength(15);
    expect(res.filter((r) => r.status === 429)).toHaveLength(25);
  });

  it("identifies clients by the trusted proxy hop: forged left-most X-Forwarded-For entries do not create new budgets", async () => {
    const app = appWith(new MemoryKeyValueStore(), { bucket: "t3", windowSeconds: 60, limit: 2 });
    const from = (xff: string) => request(app).get("/r").set("X-Forwarded-For", xff);
    expect((await from("203.0.113.7")).status).toBe(200);
    expect((await from("198.51.100.1, 203.0.113.7")).status).toBe(200); // same client, forged prefix
    expect((await from("192.0.2.99, 203.0.113.7")).status).toBe(429);
    expect((await from("203.0.113.8")).status).toBe(200); // a different client has its own budget
  });

  it("keeps the previous per-address key: IPv6 addresses are counted individually, as before", async () => {
    const app = appWith(new MemoryKeyValueStore(), { bucket: "t4", windowSeconds: 60, limit: 1 });
    const from = (ip: string) => request(app).get("/r").set("X-Forwarded-For", ip);
    expect((await from("2001:db8:aa:bb00::1")).status).toBe(200);
    expect((await from("2001:db8:aa:bb00::2")).status).toBe(200);
    expect((await from("2001:db8:aa:bb00::1")).status).toBe(429);
  });

  it("uses the same Redis key layout and expiry as the previous limiter (rolling-deploy compatible)", async () => {
    const kv = new MemoryKeyValueStore();
    const app = appWith(kv, { bucket: "adm", windowSeconds: 60, limit: 300 });
    await request(app).get("/r").set("X-Forwarded-For", "203.0.113.30");
    const window = Math.floor(Date.now() / 1000 / 60);
    expect(await kv.get(redisKeys.rateLimit("adm", "203.0.113.30", window))).toBe("1");
  });

  it("fails closed: 503 DEPENDENCY_UNAVAILABLE with Retry-After when the store (Redis) is unavailable", async () => {
    const kv = new MemoryKeyValueStore();
    kv.available = false;
    let reached = false;
    const app = appWith(kv, { bucket: "t5", windowSeconds: 60, limit: 100 }, (_req, res) => {
      reached = true;
      res.json({ ok: true });
    });
    const res = await request(app).get("/r");
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("DEPENDENCY_UNAVAILABLE");
    expect(res.headers["retry-after"]).toBe("5");
    expect(reached).toBe(false);
  });

  it("supports per-request limits and keys (per-integration budgets)", async () => {
    const app = appWith(new MemoryKeyValueStore(), {
      bucket: "t6",
      windowSeconds: 60,
      subject: (req) => String(req.headers["x-tenant"]),
      limit: (req) => (req.headers["x-tenant"] === "big" ? 4 : 1),
    });
    const as = (t: string) => request(app).get("/r").set("X-Tenant", t);
    expect([(await as("small")).status, (await as("small")).status]).toEqual([200, 429]);
    const big = [];
    for (let i = 0; i < 5; i++) big.push((await as("big")).status);
    expect(big).toEqual([200, 200, 200, 200, 429]);
  });

  it("refundable limiter: requests refunded after a successful step never consume the budget", async () => {
    const kv = new MemoryKeyValueStore();
    const { limit, refund } = refundableRateLimit(kv, { bucket: "t7", windowSeconds: 3600, limit: 3 });
    const app = express();
    app.set("trust proxy", 1);
    const authenticate: express.RequestHandler = (req, _res, next) =>
      req.headers["x-auth"] === "ok" ? next() : next(Object.assign(new Error("unauthenticated"), { status: 401 }));
    app.get("/r", limit, authenticate, refund, (_req, res) => void res.json({ ok: true }));
    app.use(((err, _req, res, next) => (err.status === 401 ? res.status(401).end() : next(err))) as express.ErrorRequestHandler);
    app.use(errorHandler(pino({ level: "silent" })));
    const IP = "203.0.113.40";
    const get = () => request(app).get("/r").set("X-Forwarded-For", IP);
    const key = () => redisKeys.rateLimit("t7", IP, Math.floor(Date.now() / 3_600_000));

    for (let i = 0; i < 20; i++) expect((await get().set("X-Auth", "ok")).status).toBe(200);
    await settle();
    expect(await kv.get(key())).toBe("0"); // 20 successes, net consumption 0

    const failures = [];
    for (let i = 0; i < 4; i++) failures.push((await get()).status);
    expect(failures).toEqual([401, 401, 401, 429]);
    expect(await kv.get(key())).toBe("4"); // only the failed attempts (and the rejected one) count
    // The client is now over budget for this window, authenticated or not.
    expect((await get().set("X-Auth", "ok")).status).toBe(429);
  });
});
