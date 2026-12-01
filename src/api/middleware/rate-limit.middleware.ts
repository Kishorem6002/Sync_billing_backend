import type { Request, RequestHandler } from "express";
import type { KeyValueStore } from "../../infrastructure/redis/redis";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { redisKeys } from "../../infrastructure/redis/redis-keys";
import { AppError } from "../../shared/errors/app.error";

export interface RateLimitOptions {
  bucket: string;
  windowSeconds: number;
  limit: (req: Request) => number;
  subject: (req: Request) => string;
}

/**
 * Fixed-window limiter shared by all API replicas (Redis). Fails closed: if Redis is down
 * the request is rejected with 503 rather than served unlimited.
 */
export function rateLimit(kv: KeyValueStore, opts: RateLimitOptions): RequestHandler {
  return (req, res, next) => {
    const window = Math.floor(Date.now() / 1000 / opts.windowSeconds);
    const limit = opts.limit(req);
    kv.incrementWindow(redisKeys.rateLimit(opts.bucket, opts.subject(req), window), opts.windowSeconds + 1).then(
      (count) => {
        res.setHeader("RateLimit-Limit", String(limit));
        res.setHeader("RateLimit-Remaining", String(Math.max(0, limit - count)));
        if (count > limit) {
          metrics.inc("rate_limit_rejections_total", { bucket: opts.bucket });
          res.setHeader("Retry-After", String(opts.windowSeconds - (Math.floor(Date.now() / 1000) % opts.windowSeconds)));
          return next(new AppError("RATE_LIMITED", "Too many requests"));
        }
        next();
      },
      () => {
        metrics.inc("rate_limit_unavailable_total", { bucket: opts.bucket });
        next(new AppError("DEPENDENCY_UNAVAILABLE", "Rate limiter unavailable"));
      },
    );
  };
}

/** Client IP as seen by the first trusted proxy (Railway edge). */
export const clientIp = (req: Request) => req.ip ?? "unknown";
