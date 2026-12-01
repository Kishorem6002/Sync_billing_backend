import express, { type Express } from "express";
import { pinoHttp } from "pino-http";
import { metrics } from "../infrastructure/monitoring/metrics";
import type { ApiDeps } from "../shared/types/deps";
import { errorHandler, notFound } from "./middleware/error.middleware";
import { requestId } from "./middleware/request-id.middleware";
import { hostRouting, noStore, securityHeaders } from "./middleware/security.middleware";
import { routes } from "./routes";

export function createApp(deps: ApiDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  // Railway's edge proxy is the single trusted hop (correct client IP for rate limits, secure cookies).
  app.set("trust proxy", 1);
  app.set("json replacer", (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v));

  app.use(requestId);
  // Request rate, status class and latency per route group (low-cardinality labels only).
  app.use((req, res, next) => {
    const started = performance.now();
    res.on("finish", () => {
      const p = req.path;
      const group = p.startsWith("/api/v1/integrations") ? "integration" : p.startsWith("/api/admin") ? "admin" : p.startsWith("/health") ? "health" : "other";
      const status = `${Math.floor(res.statusCode / 100)}xx`;
      metrics.inc("http_requests_total", { group, status });
      if (res.statusCode === 202) metrics.inc("http_accepted_total", { group });
      metrics.observe("http_request_ms", performance.now() - started, { group });
    });
    next();
  });
  app.use(
    pinoHttp({
      logger: deps.logger,
      genReqId: (req) => (req as express.Request).requestId,
      customProps: (req) => ({ requestId: (req as express.Request).requestId }),
      autoLogging: { ignore: (req) => (req.url ?? "").startsWith("/health") },
      serializers: {
        req: (req: { method: string; url: string }) => ({ method: req.method, path: req.url.split("?")[0] }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  app.use(securityHeaders, noStore);
  app.use(hostRouting(deps.env));
  app.use(routes(deps));
  app.use(notFound);
  app.use(errorHandler(deps.logger));
  return app;
}
