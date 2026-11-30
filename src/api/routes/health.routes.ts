import { Router } from "express";
import type { ApiDeps } from "../../shared/types/deps";

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms).unref())]);

/**
 * /health is Railway's deploy gate and the uptime check: 200 only when PostgreSQL and Redis
 * answer. /health/live is a dependency-free liveness probe.
 */
export function healthRoutes(deps: Pick<ApiDeps, "db" | "kv">): Router {
  const r = Router();
  r.get("/health/live", (_req, res) => void res.json({ status: "ok" }));
  r.get("/health", async (_req, res) => {
    const [db, redis] = await Promise.allSettled([withTimeout(deps.db.$queryRaw`SELECT 1`, 2_000), withTimeout(deps.kv.ping(), 2_000)]);
    const checks = { database: db.status === "fulfilled" ? "ok" : "fail", redis: redis.status === "fulfilled" ? "ok" : "fail" };
    const ok = checks.database === "ok" && checks.redis === "ok";
    res.status(ok ? 200 : 503).json({ status: ok ? "ok" : "degraded", checks });
  });
  return r;
}
