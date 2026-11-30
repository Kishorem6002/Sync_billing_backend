import { randomBytes, randomUUID } from "node:crypto";
import pino from "pino";
import request from "supertest";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app";
import { MemoryKeyValueStore } from "../../src/infrastructure/redis/redis";
import { hashPassword } from "../../src/modules/auth/password.service";
import { csrfTokenFor, verifyAccessToken, verifyRefreshToken } from "../../src/modules/auth/token.service";
import { loadEnv } from "../../src/shared/config/env";
import { JwtError, signJwt, verifyJwt } from "../../src/shared/security/jwt";
import { SecretCipher } from "../../src/shared/security/encryption";
import type { ApiDeps } from "../../src/shared/types/deps";
import { readCookie } from "../../src/shared/utils/cookies";
import { accessClaims, authConfig, cookieHeader, mintAccess, rawJwt, setCookies } from "../helpers/admin-auth";

/** No database: runs in `npm run test:unit`. Real-PostgreSQL flows live in tests/integration/admin-jwt.test.ts. */

const env = loadEnv({ ...process.env });
const cfg = authConfig(env);
const ADMIN_ID = "00000000-0000-4000-8000-0000000000aa";
const FAMILY = "00000000-0000-4000-8000-0000000000fa";
const reason = (fn: () => unknown) => {
  try {
    fn();
    return "accepted";
  } catch (e) {
    return e instanceof JwtError ? e.reason : `other:${String(e)}`;
  }
};

describe("JWT utility (HS256 only)", () => {
  const key = randomBytes(32);
  const opts = { key, issuer: "iss-a", audience: "aud-a" };
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: ADMIN_ID, iss: "iss-a", aud: "aud-a", iat: now, exp: now + 60, jti: randomUUID() };

  it("accepts a valid token and returns its claims", () => {
    expect(verifyJwt(signJwt(claims, key), opts)).toMatchObject(claims);
  });

  it("rejects expired tokens (exp is never given tolerance)", () => {
    expect(reason(() => verifyJwt(signJwt({ ...claims, iat: now - 120, exp: now - 1 }, key), opts))).toBe("expired");
    expect(reason(() => verifyJwt(signJwt({ ...claims, iat: now - 120, exp: now }, key), opts))).toBe("expired");
  });

  it("rejects invalid signatures: other key, tampered payload, truncated or non-canonical signature", () => {
    const t = signJwt(claims, key);
    expect(reason(() => verifyJwt(signJwt(claims, randomBytes(32)), opts))).toBe("signature");
    const [h, , s] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ ...claims, sub: randomUUID() })).toString("base64url");
    expect(reason(() => verifyJwt(`${h}.${forged}.${s}`, opts))).toBe("signature");
    expect(reason(() => verifyJwt(t.slice(0, -2), opts))).toBe("signature");
  });

  it("rejects wrong issuer and wrong audience", () => {
    expect(reason(() => verifyJwt(signJwt({ ...claims, iss: "evil" }, key), opts))).toBe("issuer");
    expect(reason(() => verifyJwt(signJwt({ ...claims, aud: "evil" }, key), opts))).toBe("audience");
    expect(reason(() => verifyJwt(rawJwt({ alg: "HS256", typ: "JWT" }, { ...claims, aud: ["aud-a"] }, key), opts))).toBe("claims");
  });

  it("rejects unexpected algorithms and header parameters (none, HS512, RS256, kid/jku/crit)", () => {
    expect(reason(() => verifyJwt(rawJwt({ alg: "none", typ: "JWT" }, claims, null), opts))).toBe("malformed"); // empty signature segment
    expect(reason(() => verifyJwt(rawJwt({ alg: "none", typ: "JWT" }, claims, key), opts))).toBe("algorithm");
    expect(reason(() => verifyJwt(rawJwt({ alg: "HS512", typ: "JWT" }, claims, key), opts))).toBe("algorithm");
    expect(reason(() => verifyJwt(rawJwt({ alg: "RS256", typ: "JWT" }, claims, key), opts))).toBe("algorithm");
    expect(reason(() => verifyJwt(rawJwt({ alg: "hs256", typ: "JWT" }, claims, key), opts))).toBe("algorithm");
    for (const extra of [{ kid: "1" }, { jku: "https://evil" }, { crit: ["x"] }]) {
      expect(reason(() => verifyJwt(rawJwt({ alg: "HS256", typ: "JWT", ...extra }, claims, key), opts))).toBe("algorithm");
    }
    expect(reason(() => verifyJwt(rawJwt({ alg: "HS256", typ: "JWS" }, claims, key), opts))).toBe("malformed");
  });

  it("rejects missing or invalid required claims", () => {
    for (const k of ["sub", "iss", "aud", "iat", "exp", "jti"]) {
      const c: Record<string, unknown> = { ...claims };
      delete c[k];
      expect(
        reason(() => verifyJwt(rawJwt({ alg: "HS256", typ: "JWT" }, c, key), opts)),
        k,
      ).not.toBe("accepted");
    }
    expect(reason(() => verifyJwt(signJwt({ ...claims, exp: now - 1, iat: now }, key), opts))).toBe("claims"); // exp <= iat
    expect(reason(() => verifyJwt(signJwt({ ...claims, iat: now + 3600, exp: now + 7200 }, key), opts))).toBe("claims"); // issued in the future
    expect(reason(() => verifyJwt(rawJwt({ alg: "HS256", typ: "JWT" }, { ...claims, exp: "9999999999" }, key), opts))).toBe("claims");
  });

  it("rejects malformed input", () => {
    for (const t of ["", "a.b", "a.b.c.d", "a.b.c", "x".repeat(5000), "e30.e30.@@", undefined, 42]) {
      expect(
        reason(() => verifyJwt(t, opts)),
        String(t).slice(0, 20),
      ).not.toBe("accepted");
    }
  });
});

describe("access vs refresh token separation", () => {
  it("an access token is not a refresh token and vice versa (separate keys and token_use)", () => {
    const access = mintAccess(cfg, ADMIN_ID, FAMILY);
    expect(() => verifyAccessToken(cfg, access)).not.toThrow();
    expect(reason(() => verifyRefreshToken(cfg, access))).toBe("signature");
    // Even signed with the refresh key, token_use must match.
    const refreshKeyed = rawJwt({ alg: "HS256", typ: "JWT" }, accessClaims(cfg, ADMIN_ID, FAMILY), cfg.refreshKey);
    expect(reason(() => verifyRefreshToken(cfg, refreshKeyed))).toBe("claims");
    const asAccess = mintAccess(cfg, ADMIN_ID, FAMILY, { claims: { token_use: "refresh" } });
    expect(reason(() => verifyAccessToken(cfg, asAccess))).toBe("claims");
  });

  it("access tokens must carry role ADMIN and a family id", () => {
    expect(reason(() => verifyAccessToken(cfg, mintAccess(cfg, ADMIN_ID, FAMILY, { claims: { role: "FINANCE" } })))).toBe("claims");
    expect(reason(() => verifyAccessToken(cfg, mintAccess(cfg, ADMIN_ID, FAMILY, { drop: ["role"] })))).toBe("claims");
    expect(reason(() => verifyAccessToken(cfg, mintAccess(cfg, ADMIN_ID, FAMILY, { drop: ["fam"] })))).toBe("claims");
  });

  it("CSRF tokens are bound to the token family", () => {
    expect(csrfTokenFor(cfg, FAMILY)).toBe(csrfTokenFor(cfg, FAMILY));
    expect(csrfTokenFor(cfg, FAMILY)).not.toBe(csrfTokenFor(cfg, randomUUID()));
    expect(csrfTokenFor(cfg, FAMILY)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

/** HTTP behaviour with a stubbed admin lookup and refresh-token table. */
describe("admin HTTP authentication (stubbed database)", () => {
  const PASSWORD = "router-test-password";
  let passwordHash: string;
  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
  });

  function appWith(state: { status?: string; familyActive?: boolean; envOver?: Record<string, string> } = {}) {
    const user = () => ({
      id: ADMIN_ID,
      email: "admin@example.com",
      name: "Admin",
      role: "ADMIN",
      status: state.status ?? "ACTIVE",
      passwordHash,
      failedLoginCount: 0,
      lockedUntil: null,
    });
    const db = {
      adminUser: { findUnique: vi.fn(async () => user()), update: vi.fn(async () => user()) },
      auditLog: { create: vi.fn(async () => ({})) },
      adminRefreshToken: {
        create: vi.fn(async () => ({ id: randomUUID() })),
        findFirst: vi.fn(async () => ((state.familyActive ?? true) ? { id: randomUUID() } : null)),
      },
    };
    const deps: ApiDeps = {
      env: loadEnv({ ...process.env, ...state.envOver }),
      db: db as never,
      kv: new MemoryKeyValueStore(),
      cipher: new SecretCipher(Buffer.alloc(32, 3).toString("base64")),
      logger: pino({ level: "silent" }),
      storage: { putPdfOnce: vi.fn(), presignedGetUrl: vi.fn() },
      callbackPolicy: { privateHostSuffixes: [".railway.internal"] },
    };
    return { app: createApp(deps), db };
  }
  const me = (app: ReturnType<typeof createApp>, token: string) =>
    request(app)
      .get("/api/admin/me")
      .set("Cookie", cookieHeader({ sb_at: token }));
  const loginBody = JSON.stringify({ email: "admin@example.com", password: PASSWORD });

  it("login sets HttpOnly, SameSite=Strict cookies with explicit paths and never returns tokens in JSON", async () => {
    const { app, db } = appWith();
    const res = await request(app).post("/api/admin/auth/login").set("Content-Type", "application/json").send(loginBody);
    expect(res.status).toBe(200);
    const c = setCookies(res.headers);
    expect(Object.keys(c).sort()).toEqual(["sb_at", "sb_rt"]);
    expect(c["sb_at"]!.attrs).toMatch(/Path=\/api\/admin(;|$)/);
    expect(c["sb_rt"]!.attrs).toMatch(/Path=\/api\/admin\/auth(;|$)/);
    for (const k of ["sb_at", "sb_rt"]) {
      expect(c[k]!.attrs).toMatch(/HttpOnly/i);
      expect(c[k]!.attrs).toMatch(/SameSite=Strict/i);
      expect(c[k]!.attrs).not.toMatch(/;\s*Secure/i); // development over http
      expect(c[k]!.attrs).not.toMatch(/Domain=/i); // host-only by default
    }
    const body = JSON.stringify(res.body);
    expect(body).not.toContain(c["sb_at"]!.value);
    expect(body).not.toContain(c["sb_rt"]!.value);
    expect(body).not.toMatch(/passwordHash|token_hash|eyJ/);
    expect(res.body).toMatchObject({ user: { id: ADMIN_ID, role: "ADMIN" }, csrfToken: expect.any(String) });
    // Only a hash of the refresh token is persisted.
    const stored = (db.adminRefreshToken.create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
    expect(stored["tokenHash"]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(c["sb_rt"]!.value);
  });

  it("production cookies are Secure and honour ADMIN_AUTH_COOKIE_DOMAIN", async () => {
    const { app } = appWith({
      envOver: { NODE_ENV: "production", APP_ENV: "production", INVOICE_SERIES_PREFIX: "EFIQ", ADMIN_AUTH_COOKIE_DOMAIN: "billing.efiqone.com" },
    });
    const res = await request(app).post("/api/admin/auth/login").set("Content-Type", "application/json").send(loginBody);
    expect(res.status).toBe(200);
    for (const v of Object.values(setCookies(res.headers))) {
      expect(v.attrs).toMatch(/;\s*Secure/i);
      expect(v.attrs).toMatch(/Domain=billing\.efiqone\.com/i);
    }
  });

  it("a valid access token reaches /me; the response has the safe profile and CSRF token only", async () => {
    const res = await me(appWith().app, mintAccess(cfg, ADMIN_ID, FAMILY));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: { id: ADMIN_ID, email: "admin@example.com", name: "Admin", role: "ADMIN" }, csrfToken: csrfTokenFor(cfg, FAMILY) });
  });

  it.each([
    ["no cookie", ""],
    ["expired", mintAccess(cfg, ADMIN_ID, FAMILY, { claims: { iat: Math.floor(Date.now() / 1000) - 1000, exp: Math.floor(Date.now() / 1000) - 1 } })],
    ["invalid signature", mintAccess(cfg, ADMIN_ID, FAMILY, { key: randomBytes(32) })],
    ["signed with the refresh key", mintAccess(cfg, ADMIN_ID, FAMILY, { key: cfg.refreshKey })],
    ["wrong issuer", mintAccess(cfg, ADMIN_ID, FAMILY, { claims: { iss: "https://evil.example" } })],
    ["wrong audience", mintAccess(cfg, ADMIN_ID, FAMILY, { claims: { aud: "other-app" } })],
    ["alg none", mintAccess(cfg, ADMIN_ID, FAMILY, { header: { alg: "none", typ: "JWT" }, key: null })],
    ["alg HS512", mintAccess(cfg, ADMIN_ID, FAMILY, { header: { alg: "HS512", typ: "JWT" } })],
    ["missing sub", mintAccess(cfg, ADMIN_ID, FAMILY, { drop: ["sub"] })],
    ["missing jti", mintAccess(cfg, ADMIN_ID, FAMILY, { drop: ["jti"] })],
    ["missing exp", mintAccess(cfg, ADMIN_ID, FAMILY, { drop: ["exp"] })],
    ["missing role", mintAccess(cfg, ADMIN_ID, FAMILY, { drop: ["role"] })],
    ["role FINANCE", mintAccess(cfg, ADMIN_ID, FAMILY, { claims: { role: "FINANCE" } })],
    ["refresh token_use", mintAccess(cfg, ADMIN_ID, FAMILY, { claims: { token_use: "refresh" } })],
    ["garbage", "not-a-jwt"],
  ])("rejects an access token: %s -> generic 401", async (_name, token) => {
    const res = token ? await me(appWith().app, token) : await request(appWith().app).get("/api/admin/me");
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ code: "UNAUTHENTICATED", message: "Authentication required" });
  });

  it("a valid token is rejected when the admin is disabled or its token family is revoked", async () => {
    const token = mintAccess(cfg, ADMIN_ID, FAMILY);
    expect((await me(appWith({ status: "DISABLED" }).app, token)).status).toBe(401);
    expect((await me(appWith({ familyActive: false }).app, token)).status).toBe(401);
  });

  it("a FINANCE row (legacy data) cannot log in and is forbidden on admin routes even with a forged-valid token", async () => {
    const { app, db } = appWith();
    db.adminUser.findUnique.mockImplementation(async () => ({
      id: ADMIN_ID,
      email: "f@example.com",
      name: "F",
      role: "FINANCE",
      status: "ACTIVE",
      passwordHash,
      failedLoginCount: 0,
      lockedUntil: null,
    }));
    const login = await request(app).post("/api/admin/auth/login").set("Content-Type", "application/json").send(loginBody);
    expect(login.status).toBe(403);
    expect(login.headers["set-cookie"]).toBeUndefined();
    const res = await me(app, mintAccess(cfg, ADMIN_ID, FAMILY));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("CSRF: state-changing requests need the family's token; foreign Origins are rejected", async () => {
    const { app } = appWith();
    const cookie = cookieHeader({ sb_at: mintAccess(cfg, ADMIN_ID, FAMILY) });
    const post = () => request(app).post("/api/admin/products").set("Cookie", cookie).set("Content-Type", "application/json");
    expect((await post().send("{}")).body.error.code).toBe("CSRF_INVALID");
    expect((await post().set("X-CSRF-Token", csrfTokenFor(cfg, randomUUID())).send("{}")).body.error.code).toBe("CSRF_INVALID");
    expect((await post().set("X-CSRF-Token", csrfTokenFor(cfg, FAMILY)).set("Origin", "https://evil.example").send("{}")).body.error.code).toBe("CSRF_INVALID");
    // Valid token + portal Origin passes CSRF (then fails validation on the empty body, not auth).
    expect((await post().set("X-CSRF-Token", csrfTokenFor(cfg, FAMILY)).set("Origin", env.CORS_ORIGIN).send("{}")).status).toBe(422);
    for (const path of ["/api/admin/auth/login", "/api/admin/auth/refresh", "/api/admin/auth/logout"]) {
      expect((await request(app).post(path).set("Origin", "https://evil.example").set("Content-Type", "application/json").send(loginBody)).status, path).toBe(
        403,
      );
    }
  });

  it("logout with a session but without the CSRF token is refused and nothing is revoked", async () => {
    const { app, db } = appWith();
    const res = await request(app)
      .post("/api/admin/auth/logout")
      .set("Cookie", cookieHeader({ sb_at: mintAccess(cfg, ADMIN_ID, FAMILY) }));
    expect(res.status).toBe(403);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it("logout without any session is an idempotent 204 that clears both cookies", async () => {
    const res = await request(appWith().app).post("/api/admin/auth/logout");
    expect(res.status).toBe(204);
    const c = setCookies(res.headers);
    expect(c["sb_at"]!.attrs).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect(c["sb_rt"]!.attrs).toMatch(/Path=\/api\/admin\/auth/);
  });

  it("refresh without a refresh cookie is 401 and does not accept an access token", async () => {
    const { app } = appWith();
    expect((await request(app).post("/api/admin/auth/refresh")).status).toBe(401);
    const res = await request(app)
      .post("/api/admin/auth/refresh")
      .set("Cookie", cookieHeader({ sb_rt: mintAccess(cfg, ADMIN_ID, FAMILY) }));
    expect(res.status).toBe(401);
  });

  it("tokens are never accepted from the Authorization header or the query string", async () => {
    const token = mintAccess(cfg, ADMIN_ID, FAMILY);
    const { app } = appWith();
    expect((await request(app).get("/api/admin/me").set("Authorization", `Bearer ${token}`)).status).toBe(401);
    expect((await request(app).get(`/api/admin/me?sb_at=${token}`)).status).toBe(401);
  });
});

describe("configuration validation", () => {
  const good = { ...process.env };
  const fails = (over: Record<string, string | undefined>) => expect(() => loadEnv({ ...good, ...over })).toThrow(/Invalid environment configuration/);

  it("requires both JWT secrets, issuer and audience (no fallbacks)", () => {
    for (const k of ["JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET", "JWT_ISSUER", "JWT_AUDIENCE"]) fails({ [k]: undefined });
  });

  it("rejects short, non-random or identical secrets and out-of-range lifetimes", () => {
    fails({ JWT_ACCESS_SECRET: randomBytes(16).toString("base64") });
    fails({ JWT_ACCESS_SECRET: Buffer.alloc(48, 1).toString("base64") });
    fails({ JWT_ACCESS_SECRET: "not base64 !!" });
    fails({ JWT_REFRESH_SECRET: good["JWT_ACCESS_SECRET"] });
    fails({ JWT_ACCESS_TTL: "901" });
    fails({ JWT_REFRESH_TTL: "60" });
    fails({ ADMIN_AUTH_COOKIE_DOMAIN: "https://evil.example/" });
    const e = loadEnv({ ...good });
    expect([e.JWT_ACCESS_TTL, e.JWT_REFRESH_TTL]).toEqual([900, 604_800]);
  });
});

describe("cookie reader", () => {
  const req = (cookie?: string) => ({ headers: cookie === undefined ? {} : { cookie } }) as never;
  it("reads one cookie and fails closed on duplicates or bad encoding", () => {
    expect(readCookie(req("a=1; sb_at=xyz; b=2"), "sb_at")).toBe("xyz");
    expect(readCookie(req("sb_at=1; sb_at=2"), "sb_at")).toBeUndefined();
    expect(readCookie(req("sb_at=%E0%A4%A"), "sb_at")).toBeUndefined();
    expect(readCookie(req("xsb_at=1"), "sb_at")).toBeUndefined();
    expect(readCookie(req(), "sb_at")).toBeUndefined();
  });
});
