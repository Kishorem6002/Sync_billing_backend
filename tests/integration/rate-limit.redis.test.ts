import express from "express";
import type { Redis } from "ioredis";
import pino from "pino";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { errorHandler } from "../../src/api/middleware/error.middleware";
import { rateLimit, refundableRateLimit, type RateLimitOptions } from "../../src/api/middleware/rate-limit.middleware";
import { createRedis, RedisKeyValueStore } from "../../src/infrastructure/redis/redis";
import { redisKeys } from "../../src/infrastructure/redis/redis-keys";

const url = process.env["TEST_REDIS_URL"];

/** Needs a real Redis (CI service container / local test instance). Skipped when TEST_REDIS_URL is unset. */
describe.skipIf(!url)("rate limiting across API replicas (real Redis)", () => {
  const clients: Redis[] = [];
  const connect = async (u = url!) => {
    const c = createRedis(u, { name: "sb-test-rl" });
    c.on("error", () => undefined);
    clients.push(c);
    if (u === url && c.status !== "ready") await new Promise((r) => c.once("ready", r));
    return c;
  };
  /** One "replica": its own Express app and its own Redis connection. */
  const replica = async (opts: RateLimitOptions, handler: express.RequestHandler = (_req, res) => void res.json({ ok: true })) => {
    const kv = new RedisKeyValueStore(await connect());
    const app = express();
    app.set("trust proxy", 1);
    app.get("/r", rateLimit(kv, opts), handler);
    app.use(errorHandler(pino({ level: "silent" })));
    return app;
  };
  const bucket = (name: string) => `test-${name}-${process.pid}-${Date.now()}`;

  afterAll(() => {
    for (const c of clients) c.disconnect();
  });

  it("two replicas share one budget per client (sequential, alternating)", async () => {
    const opts = { bucket: bucket("seq"), windowSeconds: 3600, limit: 4 };
    const [a, b] = [await replica(opts), await replica(opts)];
    const statuses = [];
    for (const app of [a, b, a, b, a, b]) statuses.push((await request(app).get("/r").set("X-Forwarded-For", "203.0.113.20")).status);
    expect(statuses).toEqual([200, 200, 200, 200, 429, 429]);
  });

  it("concurrent requests spread over three replicas: exactly `limit` are admitted", async () => {
    const opts = { bucket: bucket("conc"), windowSeconds: 3600, limit: 25 };
    const apps = [await replica(opts), await replica(opts), await replica(opts)];
    const res = await Promise.all(
      Array.from({ length: 90 }, (_, i) =>
        request(apps[i % 3]!)
          .get("/r")
          .set("X-Forwarded-For", "203.0.113.21"),
      ),
    );
    expect(res.filter((r) => r.status === 200)).toHaveLength(25);
    expect(res.filter((r) => r.status === 429)).toHaveLength(65);
    for (const r of res.filter((x) => x.status === 429)) expect(Number(r.headers["retry-after"])).toBeGreaterThanOrEqual(0);
  });

  it("refunds authenticated requests in Redis across replicas; only failures consume the shared budget", async () => {
    const b = bucket("refund");
    const mk = async () => {
      const { limit, refund } = refundableRateLimit(new RedisKeyValueStore(await connect()), { bucket: b, windowSeconds: 3600, limit: 2 });
      const app = express();
      app.set("trust proxy", 1);
      app.get(
        "/r",
        limit,
        (req, res, next) => (req.headers["x-auth"] === "ok" ? next() : void res.status(401).end()),
        refund,
        (_req, res) => void res.status(200).end(),
      );
      app.use(errorHandler(pino({ level: "silent" })));
      return app;
    };
    const [a1, a2] = [await mk(), await mk()];
    const ip = "203.0.113.22";
    for (let i = 0; i < 10; i++) {
      expect(
        (
          await request(i % 2 ? a1 : a2)
            .get("/r")
            .set("X-Forwarded-For", ip)
            .set("X-Auth", "ok")
        ).status,
      ).toBe(200);
    }
    await new Promise((r) => setTimeout(r, 100)); // let the fire-and-forget refunds reach Redis
    const c = await connect();
    const key = redisKeys.rateLimit(b, ip, Math.floor(Date.now() / 3_600_000));
    expect(Number(await c.get(key))).toBe(0);
    const failures = [];
    for (const app of [a1, a2, a1]) failures.push((await request(app).get("/r").set("X-Forwarded-For", ip)).status);
    expect(failures).toEqual([401, 401, 429]);
    expect(Number(await c.get(key))).toBe(3);
    await c.del(key);
  });

  it("fails closed (503) when Redis is unreachable", async () => {
    const kv = new RedisKeyValueStore(await connect("redis://127.0.0.1:1/0"));
    const app = express();
    app.get("/r", rateLimit(kv, { bucket: bucket("down"), windowSeconds: 60, limit: 100 }), (_req, res) => void res.json({ ok: true }));
    app.use(errorHandler(pino({ level: "silent" })));
    const res = await request(app).get("/r");
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("DEPENDENCY_UNAVAILABLE");
  });

  it("decrementWindow never leaves a counter without an expiry", async () => {
    const c = await connect();
    const kv = new RedisKeyValueStore(c);
    const key = redisKeys.rateLimit(bucket("ttl"), "x", 1);
    expect(await kv.decrementWindow(key, 61)).toBe(-1); // key had already expired
    const ttl = await c.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(61);
    await c.del(key);
  });
});
