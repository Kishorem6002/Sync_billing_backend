import type { Request, RequestHandler } from "express";
import { rateLimit as expressRateLimit, type IncrementResponse, type Options, type RateLimitInfo, type Store } from "express-rate-limit";
import type { KeyValueStore } from "../../infrastructure/redis/redis";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { redisKeys } from "../../infrastructure/redis/redis-keys";
import { AppError } from "../../shared/errors/app.error";

/**
 * express-rate-limit store over the shared KeyValueStore (Redis in production), so every API
 * replica counts against the same fixed-window counter. Keys, window alignment and TTL are
 * unchanged from the previous hand-written limiter (sb:rl:<bucket>:<subject>:<window>, expiry
 * window + 1 s), so old and new replicas share counters during a rolling deploy.
 *
 * Fails closed: when Redis is unavailable increment() throws DEPENDENCY_UNAVAILABLE (503 with
 * Retry-After: 5) and the request is rejected rather than served without a limit.
 */
export class KeyValueRateLimitStore implements Store {
  /** Counters live in Redis and are shared by all replicas. */
  readonly localKeys = false;
  private windowMs = 60_000;

  constructor(
    private readonly kv: KeyValueStore,
    private readonly bucket: string,
  ) {}

  init(options: Options): void {
    this.windowMs = options.windowMs;
  }

  private current() {
    const window = Math.floor(Date.now() / this.windowMs);
    return { window, ttlSeconds: Math.ceil(this.windowMs / 1000) + 1, resetTime: new Date((window + 1) * this.windowMs) };
  }

  async increment(key: string): Promise<IncrementResponse> {
    const { window, ttlSeconds, resetTime } = this.current();
    try {
      const totalHits = await this.kv.incrementWindow(redisKeys.rateLimit(this.bucket, key, window), ttlSeconds);
      return { totalHits, resetTime };
    } catch {
      metrics.inc("rate_limit_unavailable_total", { bucket: this.bucket });
      throw new AppError("DEPENDENCY_UNAVAILABLE", "Rate limiter unavailable");
    }
  }

  async decrement(key: string): Promise<void> {
    const { window, ttlSeconds } = this.current();
    await this.kv.decrementWindow(redisKeys.rateLimit(this.bucket, key, window), ttlSeconds);
  }

  async resetKey(key: string): Promise<void> {
    await this.kv.del(redisKeys.rateLimit(this.bucket, key, this.current().window));
  }
}

/** Client IP as seen by the first trusted proxy (Railway edge); the previous limiter's key, unchanged. */
export const clientIp = (req: Request) => req.ip ?? "unknown";

export interface RateLimitOptions {
  /** Redis key namespace and metrics label. One bucket per limiter. */
  bucket: string;
  windowSeconds: number;
  /** Requests allowed per window, fixed or per request (e.g. an integration's own limit). */
  limit: number | ((req: Request) => number);
  /** Who is counted. Default: clientIp (the trusted-proxy client address). */
  subject?: (req: Request) => string;
}

function build(store: KeyValueRateLimitStore, opts: RateLimitOptions, requestPropertyName?: string): RequestHandler {
  return expressRateLimit({
    windowMs: opts.windowSeconds * 1000,
    limit: opts.limit,
    store,
    keyGenerator: opts.subject ?? clientIp,
    // The key is deliberately the exact req.ip used before (no IPv6 /56 grouping), so existing
    // limits and Redis counters are preserved; express-rate-limit warns about that by default.
    validate: { keyGeneratorIpFallback: false },
    ...(requestPropertyName && { requestPropertyName }),
    standardHeaders: "draft-6", // RateLimit-Limit / -Remaining (as before) plus -Reset / -Policy
    legacyHeaders: false,
    passOnStoreError: false,
    handler: (_req, _res, next) => {
      metrics.inc("rate_limit_rejections_total", { bucket: opts.bucket });
      next(new AppError("RATE_LIMITED", "Too many requests"));
    },
  });
}

/**
 * Fixed-window rate limiter (express-rate-limit) shared by all API replicas through Redis.
 * Over the limit: 429 RATE_LIMITED with Retry-After and RateLimit-* headers.
 * Redis unavailable: 503 DEPENDENCY_UNAVAILABLE (fail closed).
 */
export function rateLimit(kv: KeyValueStore, opts: RateLimitOptions): RequestHandler {
  return build(new KeyValueRateLimitStore(kv, opts.bucket), opts);
}

/**
 * A limiter whose count can be given back later in the same request: `limit` counts every
 * request; `refund`, mounted after a step that proves the request legitimate (e.g. successful
 * authentication), returns that request's unit at once. Net effect: only requests that never
 * reach `refund` (failed authentication) consume the budget.
 */
export function refundableRateLimit(kv: KeyValueStore, opts: RateLimitOptions): { limit: RequestHandler; refund: RequestHandler } {
  const store = new KeyValueRateLimitStore(kv, opts.bucket);
  const property = `rateLimit_${opts.bucket}`;
  const refund: RequestHandler = (req, _res, next) => {
    const info = (req as unknown as Record<string, RateLimitInfo | undefined>)[property];
    // Same rule as express-rate-limit's own refunds: never touch a window that has already ended.
    if (info && !(info.resetTime && Date.now() >= info.resetTime.getTime())) {
      store.decrement(info.key).catch(() => metrics.inc("rate_limit_refund_failed_total", { bucket: opts.bucket }));
    }
    next();
  };
  return { limit: build(store, opts, property), refund };
}
