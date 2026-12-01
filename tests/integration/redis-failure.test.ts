import { afterAll, describe, expect, it } from "vitest";
import { createRedis, RedisKeyValueStore } from "../../src/infrastructure/redis/redis";
import { redisKeys } from "../../src/infrastructure/redis/redis-keys";
import { verifySignedRequest } from "../../src/modules/integrations/integration.service";
import { claimNonce } from "../../src/shared/security/nonce";
import { clientSignRequest } from "../helpers/client-signing";
import { cipher, hasDb, resetDb, seedIntegration, seedSupplier, testDb } from "../helpers/db";

const url = process.env["TEST_REDIS_URL"];

/**
 * REAL Redis behaviour. The "unavailable" cases point a real ioredis client at a closed port
 * (connection refused), which is what the API sees while Redis restarts.
 */
describe.skipIf(!url)("Redis failure behaviour (real Redis)", () => {
  const clients: ReturnType<typeof createRedis>[] = [];
  /** Fail-fast client exactly as the API builds it (no offline queue). */
  const raw = (u: string) => {
    const c = createRedis(u, { name: "test-kv" });
    c.on("error", () => undefined);
    clients.push(c);
    return c;
  };
  const store = async (u = url!) => {
    const c = raw(u);
    if (c.status !== "ready") await new Promise((r) => c.once("ready", r));
    return new RedisKeyValueStore(c);
  };
  afterAll(() => clients.forEach((c) => c.disconnect()));

  it("commands issued before the connection is ready (startup, reconnect) fail immediately rather than queueing", async () => {
    const c = raw(url!);
    await expect(new RedisKeyValueStore(c).setIfAbsent("sb:test:early", 5)).rejects.toThrow(/enableOfflineQueue/);
  });

  it("Redis unavailable: nonce and rate-limit operations throw promptly instead of hanging (fail closed)", async () => {
    const down = new RedisKeyValueStore(raw("redis://127.0.0.1:1/0"));
    const t = Date.now();
    await expect(claimNonce(down, "key", "n".repeat(20))).rejects.toThrow();
    await expect(down.incrementWindow("sb:rl:test:x:1", 61)).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(6_000);
  });

  it.skipIf(!hasDb)("a correctly signed request is refused with DEPENDENCY_UNAVAILABLE when replay protection (Redis) is down", async () => {
    const db = testDb();
    await resetDb(db);
    await seedSupplier(db);
    const integration = await seedIntegration(db);
    const body = JSON.stringify({ ping: true });
    const h = clientSignRequest({ keyId: integration.keyId, secret: integration.apiSecret }, "POST", "/api/v1/integrations/test-connection", body);
    const signed = { keyId: h["X-API-Key-ID"], timestamp: h["X-Timestamp"], nonce: h["X-Nonce"], signature: h["X-Signature"], method: "POST", pathWithQuery: "/api/v1/integrations/test-connection", rawBody: Buffer.from(body) };
    const down = new RedisKeyValueStore(raw("redis://127.0.0.1:1/0"));
    await expect(verifySignedRequest({ db, cipher, kv: down }, signed)).rejects.toMatchObject({ code: "DEPENDENCY_UNAVAILABLE" });
    // The same request is accepted once Redis is reachable (the nonce was never consumed).
    expect(await verifySignedRequest({ db, cipher, kv: await store() }, signed)).toMatchObject({ integrationId: integration.id });
    await db.$disconnect();
  });

  it("nonces are single-use across API replicas and expire after their TTL", async () => {
    const a = await store();
    const b = await store();
    const key = redisKeys.nonce("k-replica", `n-${Date.now()}-abcdefgh`);
    expect(await a.setIfAbsent(key, 1)).toBe(true);
    expect(await b.setIfAbsent(key, 1)).toBe(false); // second replica sees the replay
    await new Promise((r) => setTimeout(r, 1_200));
    expect(await b.setIfAbsent(key, 1)).toBe(true); // outside the window the signature timestamp check rejects it anyway
  });

  it("the fixed-window rate limit is shared by all replicas (one counter per integration per window)", async () => {
    const replicas = await Promise.all([store(), store(), store()]);
    const key = redisKeys.rateLimit("int", `integration-${Date.now()}`, 1);
    const counts = await Promise.all(Array.from({ length: 300 }, (_, i) => replicas[i % 3]!.incrementWindow(key, 61)));
    expect(new Set(counts).size).toBe(300);
    expect(Math.max(...counts)).toBe(300);
  });

  it("worker heartbeats expire when a worker stops refreshing them", async () => {
    const s = await store();
    const id = `test-worker-${Date.now()}`;
    await s.set(redisKeys.workerHeartbeat(id), new Date().toISOString(), 1);
    expect(await s.get(redisKeys.workerHeartbeat(id))).not.toBeNull();
    await new Promise((r) => setTimeout(r, 1_200));
    expect(await s.get(redisKeys.workerHeartbeat(id))).toBeNull();
  });
});
