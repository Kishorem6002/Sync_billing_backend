import pino from "pino";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app";
import { requireRole } from "../../src/api/middleware/authorization.middleware";
import { MemoryKeyValueStore } from "../../src/infrastructure/redis/redis";
import {
  adminPasswordSchema,
  createAdminSchema,
  createAdminUser,
  ensureInitialAdmin,
  resetAdminPassword,
  resetPasswordSchema,
  type AdminPrincipal,
} from "../../src/modules/auth/auth.service";
import { hashPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, verifyPassword } from "../../src/modules/auth/password.service";
import { SecretCipher } from "../../src/shared/security/encryption";
import { loadEnv } from "../../src/shared/config/env";
import type { ApiDeps } from "../../src/shared/types/deps";
import { csrfTokenFor } from "../../src/modules/auth/token.service";
import { authConfig, cookieHeader, mintAccess } from "../helpers/admin-auth";
import { adminRouteTable } from "../helpers/admin-routes";

/** No database: these run in `npm run test:unit`. */

const SEVEN = "seven77";
const EIGHT = "eight888";

describe("admin password policy: minimum 8 characters", () => {
  it("is exactly 8 with a 256 maximum", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(8);
    expect(PASSWORD_MAX_LENGTH).toBe(256);
  });

  it.each([
    [
      "creation (createAdminSchema.password)",
      (p: string) => createAdminSchema.safeParse({ email: "a@example.com", name: "A", role: "FINANCE", password: p }).success,
    ],
    ["reset (resetPasswordSchema)", (p: string) => resetPasswordSchema.safeParse(p).success],
    ["shared (adminPasswordSchema)", (p: string) => adminPasswordSchema.safeParse(p).success],
  ])("%s rejects < 8 and > 256, accepts 8..256", (_name, ok) => {
    expect(SEVEN).toHaveLength(7);
    expect(EIGHT).toHaveLength(8);
    expect(ok("")).toBe(false);
    expect(ok(SEVEN)).toBe(false);
    expect(ok(EIGHT)).toBe(true);
    expect(ok("x".repeat(12))).toBe(true);
    expect(ok("x".repeat(256))).toBe(true);
    expect(ok("x".repeat(257))).toBe(false);
  });

  // A db that fails the test if touched: the policy must reject before any write.
  const untouchableDb = new Proxy({}, { get: (_t, prop) => (prop === "then" ? undefined : () => expect.fail(`db.${String(prop)} was called`)) }) as never;

  it("services enforce the policy themselves, before touching the database (no bypass via direct calls)", async () => {
    await expect(createAdminUser(untouchableDb, null, { email: "a@example.com", name: "A", role: "ADMIN", password: SEVEN })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(ensureInitialAdmin(untouchableDb, { email: "a@example.com", name: "A", role: "ADMIN", password: SEVEN })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(resetAdminPassword(untouchableDb, "a@example.com", SEVEN)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("validation errors never echo the password value", async () => {
    const secret = "s3cr7!x";
    const err = await resetAdminPassword(untouchableDb, "a@example.com", secret).catch((e: Error) => e);
    expect(String((err as Error).message)).not.toContain(secret);
  });

  it("hashes an 8-character password with scrypt; the hash never contains the plaintext", async () => {
    const hash = await hashPassword(EIGHT);
    expect(hash.startsWith("scrypt$131072$8$1$")).toBe(true);
    expect(hash).not.toContain(EIGHT);
    expect(await verifyPassword(EIGHT, hash)).toBe(true);
    expect(await verifyPassword("eight889", hash)).toBe(false);
  });
});

describe("two portal roles: ADMIN and FINANCE", () => {
  it("createAdminSchema requires an explicit ADMIN or FINANCE role (no default) and rejects anything else", () => {
    const base = { email: "a@example.com", name: "A", password: EIGHT };
    expect(createAdminSchema.safeParse(base).success).toBe(false);
    expect(createAdminSchema.parse({ ...base, role: "ADMIN" }).role).toBe("ADMIN");
    expect(createAdminSchema.parse({ ...base, role: "FINANCE" }).role).toBe("FINANCE");
    for (const role of ["finance", "admin", "SUPERADMIN", "", null, 1]) {
      expect(createAdminSchema.safeParse({ ...base, role }).success, String(role)).toBe(false);
    }
  });

  it("requireRole('ADMIN') passes ADMIN and rejects a missing or non-ADMIN principal (fail-closed)", () => {
    const gate = requireRole("ADMIN");
    const run = (admin: unknown) => {
      const next = vi.fn();
      gate({ admin } as never, {} as never, next);
      return next.mock.calls[0]?.[0] as { code?: string } | undefined;
    };
    expect(run({ id: "1", email: "a@example.com", name: "A", role: "ADMIN" })).toBeUndefined();
    expect(run({ id: "1", email: "a@example.com", name: "A", role: "FINANCE" })).toMatchObject({ code: "FORBIDDEN" });
    expect(run(undefined)).toMatchObject({ code: "FORBIDDEN" });
  });
});

/**
 * Router-level checks with a stubbed admin lookup and refresh-token table, so they need no
 * PostgreSQL. The real-database equivalents live in tests/integration/admin-auth.test.ts.
 */
describe("admin router: every route requires an authenticated ADMIN", () => {
  const ADMIN_ID = "00000000-0000-4000-8000-0000000000aa";
  const FAMILY = "00000000-0000-4000-8000-0000000000fa";

  function appWith() {
    const user = { id: ADMIN_ID, email: "admin@example.com", name: "Admin", role: "ADMIN", status: "ACTIVE" };
    // Only authentication is stubbed. Any other database call returns a rejected promise (like a
    // real client whose query fails), so handlers past the role gate answer 500, never 401/403.
    const unavailable = async () => {
      throw new Error("database not available in this test");
    };
    const anyModel = new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : unavailable) });
    const stubbed: Record<string | symbol, unknown> = {
      adminUser: { findUnique: vi.fn(async () => user) },
      adminRefreshToken: { findFirst: vi.fn(async () => ({ id: "row" })) },
    };
    const db = new Proxy(stubbed, {
      get: (t, p) => (p in t ? t[p] : p === "then" ? undefined : String(p).startsWith("$") ? unavailable : anyModel),
    });
    const deps: ApiDeps = {
      env: loadEnv({ ...process.env }),
      db: db as never,
      kv: new MemoryKeyValueStore(),
      cipher: new SecretCipher(Buffer.alloc(32, 3).toString("base64")),
      logger: pino({ level: "silent" }),
      storage: { putPdfOnce: vi.fn(), presignedGetUrl: vi.fn() },
      callbackPolicy: { privateHostSuffixes: [".railway.internal"] },
    };
    const cfg = authConfig(deps.env);
    return { app: createApp(deps), deps, cookie: cookieHeader({ sb_at: mintAccess(cfg, ADMIN_ID, FAMILY) }), csrf: csrfTokenFor(cfg, FAMILY) };
  }

  it("discovers all access-protected admin routes from the router", () => {
    const routes = adminRouteTable(appWith().deps);
    expect(routes.length).toBeGreaterThanOrEqual(36);
    expect(routes.map((r) => r.pattern)).toEqual(
      expect.arrayContaining(["/me", "/users", "/integrations/:id/keys/rotate", "/reservations/:id/void", "/audit"]),
    );
  });

  it("unauthenticated requests get 401 on every admin route", async () => {
    const { app, deps } = appWith();
    for (const r of adminRouteTable(deps)) {
      const res = await request(app)[r.method](`/api/admin${r.path}`).set("Content-Type", "application/json").send("{}");
      expect(res.status, `${r.method.toUpperCase()} ${r.pattern}`).toBe(401);
    }
  });

  it("an ADMIN access token is never rejected by authentication or authorization on any admin route", async () => {
    const { app, deps, cookie, csrf } = appWith();
    for (const r of adminRouteTable(deps)) {
      const res = await request(app)
        [r.method](`/api/admin${r.path}`)
        .set("Cookie", cookie)
        .set("X-CSRF-Token", csrf)
        .set("Content-Type", "application/json")
        .send("{}");
      expect([401, 403], `${r.method.toUpperCase()} ${r.pattern} -> ${res.status} ${JSON.stringify(res.body)}`).not.toContain(res.status);
    }
  });

  it("CSRF is still enforced for an ADMIN on state-changing routes", async () => {
    const { app, deps, cookie } = appWith();
    for (const r of adminRouteTable(deps).filter((x) => x.method !== "get")) {
      const res = await request(app)[r.method](`/api/admin${r.path}`).set("Cookie", cookie).set("Content-Type", "application/json").send("{}");
      expect(res.status, `${r.method.toUpperCase()} ${r.pattern}`).toBe(403);
      expect(res.body.error.code).toBe("CSRF_INVALID");
    }
  });
});

// Type-level guard: a portal principal carries exactly ADMIN or FINANCE.
type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _roleIsKnown: Exactly<AdminPrincipal["role"], "ADMIN" | "FINANCE"> = true;
void _roleIsKnown;
