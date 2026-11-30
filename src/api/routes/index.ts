import { Router, type RequestHandler } from "express";
import type { ApiDeps } from "../../shared/types/deps";
import { adminRoutes } from "./admin.routes";
import { healthRoutes } from "./health.routes";
import { integrationRoutes } from "./integration.routes";

export function routes(deps: ApiDeps, opts: { sessionMiddleware?: RequestHandler } = {}): Router {
  const r = Router();
  r.use(healthRoutes(deps));
  r.use("/api/v1/integrations", integrationRoutes(deps));
  r.use("/api/admin", adminRoutes(deps, opts));
  return r;
}
