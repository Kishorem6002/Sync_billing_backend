import express, { type Express, type RequestHandler } from "express";
import { pinoHttp } from "pino-http";
import type { ApiDeps } from "../shared/types/deps";
import { errorHandler, notFound } from "./middleware/error.middleware";
import { requestId } from "./middleware/request-id.middleware";
import { hostRouting, noStore, securityHeaders } from "./middleware/security.middleware";
import { routes } from "./routes";

export function createApp(deps: ApiDeps, opts: { sessionMiddleware?: RequestHandler } = {}): Express {
  const app = express();
  app.disable("x-powered-by");
  // Railway's edge proxy is the single trusted hop (correct client IP for rate limits, secure cookies).
  app.set("trust proxy", 1);
  app.set("json replacer", (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v));

  app.use(requestId);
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
  app.use(routes(deps, opts));
  app.use(notFound);
  app.use(errorHandler(deps.logger));
  return app;
}
