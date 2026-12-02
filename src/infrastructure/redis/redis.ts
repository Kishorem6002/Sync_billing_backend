import { Redis } from "ioredis";
import { metrics } from "../monitoring/metrics";

/**
 * The small set of Redis operations used outside BullMQ (nonces, rate limits, sessions,
 * heartbeats). An interface so security tests can run against an in-memory store.
 * Every method throws when Redis is unavailable; callers decide to fail closed.
 */
export interface KeyValueStore {
  /** SET key NX EX ttl. True if this call created the key. */
  setIfAbsent(key: string, ttlSeconds: number): Promise<boolean>;
  /** INCR with expiry set on first increment. Returns the new count. */
  incrementWindow(key: string, ttlSeconds: number): Promise<number>;
  /** DECR with expiry set if the key has none (a refund never leaves an immortal key). Returns the new count. */
  decrementWindow(key: string, ttlSeconds: number): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  expire(key: string, ttlSeconds: number): Promise<void>;
  countKeys(pattern: string): Promise<number>;
  /** Values of at most `limit` keys matching `pattern` (SCAN + MGET; for small diagnostic key sets only). */
  getByPattern(pattern: string, limit: number): Promise<string[]>;
  ping(): Promise<void>;
}

/** Client settings used by createRedis. Exported for the capacity snapshot. */
export const REDIS_CLIENT_SETTINGS = {
  connectTimeoutMs: 5_000,
  /** BullMQ worker connections: null (blocking commands), offline queue on. */
  bullMaxRetriesPerRequest: null,
  /** Everything else fails fast so requests don't hang. */
  kvMaxRetriesPerRequest: 2,
} as const;

/**
 * Address family: ioredis 6 already defaults to `family: 0` (IPv4 + IPv6 lookup, see
 * node_modules/ioredis/built/redis/RedisOptions.js), which Railway's IPv6 private network needs.
 * It is therefore not set here; do not set `family: 4`.
 */
export function createRedis(url: string, opts: { forBullWorker?: boolean; name?: string } = {}): Redis {
  return new Redis(url, {
    connectionName: opts.name,
    // BullMQ workers require null (blocking commands); others fail fast so requests don't hang.
    maxRetriesPerRequest: opts.forBullWorker ? REDIS_CLIENT_SETTINGS.bullMaxRetriesPerRequest : REDIS_CLIENT_SETTINGS.kvMaxRetriesPerRequest,
    enableOfflineQueue: opts.forBullWorker ? true : false,
    connectTimeout: REDIS_CLIENT_SETTINGS.connectTimeoutMs,
    lazyConnect: false,
  });
}

export class RedisKeyValueStore implements KeyValueStore {
  constructor(private readonly redis: Redis) {}

  async setIfAbsent(key: string, ttlSeconds: number) {
    return (await metrics.time("redis_op_ms", () => this.redis.set(key, "1", "EX", ttlSeconds, "NX"), { op: "set_nx" })) === "OK";
  }

  async incrementWindow(key: string, ttlSeconds: number) {
    const res = await metrics.time("redis_op_ms", () => this.redis.multi().incr(key).expire(key, ttlSeconds, "NX").exec(), { op: "incr_window" });
    if (!res || res.length !== 2) throw new Error("Redis transaction aborted");
    const [inc, exp] = res as [[Error | null, unknown], [Error | null, unknown]];
    if (inc[0] || exp[0]) throw inc[0] ?? exp[0];
    return Number(inc[1]);
  }

  async decrementWindow(key: string, ttlSeconds: number) {
    const res = await metrics.time("redis_op_ms", () => this.redis.multi().decr(key).expire(key, ttlSeconds, "NX").exec(), { op: "decr_window" });
    if (!res || res.length !== 2) throw new Error("Redis transaction aborted");
    const [dec, exp] = res as [[Error | null, unknown], [Error | null, unknown]];
    if (dec[0] || exp[0]) throw dec[0] ?? exp[0];
    return Number(dec[1]);
  }

  get(key: string) {
    return this.redis.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number) {
    await this.redis.set(key, value, "EX", ttlSeconds);
  }

  async del(key: string) {
    await this.redis.del(key);
  }

  async expire(key: string, ttlSeconds: number) {
    await this.redis.expire(key, ttlSeconds);
  }

  async countKeys(pattern: string) {
    let cursor = "0";
    let n = 0;
    do {
      const [next, keys] = await this.redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
      cursor = next;
      n += keys.length;
    } while (cursor !== "0" && n < 10_000);
    return n;
  }

  async getByPattern(pattern: string, limit: number) {
    const keys: string[] = [];
    let cursor = "0";
    let scanned = 0;
    do {
      const [next, batch] = await this.redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
      cursor = next;
      keys.push(...batch);
      scanned++;
    } while (cursor !== "0" && keys.length < limit && scanned < 1_000);
    if (keys.length === 0) return [];
    const values = await this.redis.mget(...keys.slice(0, limit));
    return values.filter((v): v is string => v !== null);
  }

  async ping() {
    await this.redis.ping();
  }
}

/** In-process store for tests and local tooling. Not for production (not shared across replicas). */
export class MemoryKeyValueStore implements KeyValueStore {
  private readonly data = new Map<string, { value: string; expiresAt: number }>();
  available = true;

  private live(key: string) {
    if (!this.available) throw new Error("store unavailable");
    const e = this.data.get(key);
    if (e && e.expiresAt <= Date.now()) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }

  async setIfAbsent(key: string, ttlSeconds: number) {
    if (this.live(key)) return false;
    this.data.set(key, { value: "1", expiresAt: Date.now() + ttlSeconds * 1000 });
    return true;
  }

  async incrementWindow(key: string, ttlSeconds: number) {
    const e = this.live(key);
    const next = (e ? Number(e.value) : 0) + 1;
    this.data.set(key, { value: String(next), expiresAt: e?.expiresAt ?? Date.now() + ttlSeconds * 1000 });
    return next;
  }

  async decrementWindow(key: string, ttlSeconds: number) {
    const e = this.live(key);
    const next = (e ? Number(e.value) : 0) - 1;
    this.data.set(key, { value: String(next), expiresAt: e?.expiresAt ?? Date.now() + ttlSeconds * 1000 });
    return next;
  }

  async get(key: string) {
    return this.live(key)?.value ?? null;
  }

  async set(key: string, value: string, ttlSeconds: number) {
    this.live(key);
    this.data.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async del(key: string) {
    this.live(key);
    this.data.delete(key);
  }

  async expire(key: string, ttlSeconds: number) {
    const e = this.live(key);
    if (e) e.expiresAt = Date.now() + ttlSeconds * 1000;
  }

  async countKeys(pattern: string) {
    const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    return [...this.data.keys()].filter((k) => re.test(k) && this.live(k)).length;
  }

  async getByPattern(pattern: string, limit: number) {
    const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    return [...this.data.keys()]
      .filter((k) => re.test(k))
      .map((k) => this.live(k)?.value)
      .filter((v): v is string => v !== undefined)
      .slice(0, limit);
  }

  async ping() {
    if (!this.available) throw new Error("store unavailable");
  }
}
