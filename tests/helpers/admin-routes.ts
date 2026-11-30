import { randomUUID } from "node:crypto";
import { adminRoutes } from "../../src/api/routes/admin.routes";
import type { ApiDeps } from "../../src/shared/types/deps";

export interface AdminRoute {
  method: "get" | "post" | "put" | "patch";
  /** Path under /api/admin, with route params filled with random UUIDs. */
  path: string;
  /** Path as registered, e.g. /invoices/:id. */
  pattern: string;
}

interface RouterLayer {
  route?: { path: string; methods: Record<string, boolean> };
}

/** Reachable without an access token by design; covered by their own tests. */
export const PUBLIC_AUTH_ROUTES = ["/auth/login", "/auth/refresh", "/auth/logout"];

/**
 * Every access-token-protected route registered on the admin router (read from the Express
 * router stack, so a newly added route is covered automatically).
 */
export function adminRouteTable(deps: ApiDeps): AdminRoute[] {
  const router = adminRoutes(deps) as unknown as { stack: RouterLayer[] };
  const out: AdminRoute[] = [];
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const [method, on] of Object.entries(layer.route.methods)) {
      if (!on || method === "_all") continue;
      out.push({
        method: method as AdminRoute["method"],
        pattern: layer.route.path,
        path: layer.route.path.replace(/:[A-Za-z]+/g, () => randomUUID()),
      });
    }
  }
  return out.filter((r) => !PUBLIC_AUTH_ROUTES.includes(r.pattern));
}
