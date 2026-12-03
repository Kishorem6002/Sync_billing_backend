import { randomBytes } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { inject } from "vitest";
import { createApp } from "../../src/api/app";
import { createPrisma, type Db } from "../../src/infrastructure/database/prisma";
import { createLogger } from "../../src/infrastructure/monitoring/logger";
import type { KeyValueStore } from "../../src/infrastructure/redis/redis";
import { createAdminUser } from "../../src/modules/auth/auth.service";
import type { AdminRole } from "../../src/modules/auth/permissions";
import type { DocumentStorage } from "../../src/modules/storage/storage.types";
import { loadEnv, type Env } from "../../src/shared/config/env";
import { SecretCipher } from "../../src/shared/security/encryption";
import type { ApiDeps } from "../../src/shared/types/deps";

export const dbInfo = inject("numberingDb");
export const dbSkipReason = inject("numberingDbSkipReason");
export const hasDb = dbInfo !== null;

export const ORIGIN = "http://portal.test.local";
export const PASSWORD = "correct horse battery staple";

const clients: Db[] = [];
/** A separate client with its own pool (what a separate API replica would have). */
export function client(poolMax = 10): Db {
  const c = createPrisma(dbInfo!.fullUrl, poolMax);
  clients.push(c);
  return c;
}
export async function closeClients() {
  await Promise.all(clients.splice(0).map((c) => c.$disconnect()));
}

/** Empties the portal-account tables of the disposable database (audit_log is append-only and kept). */
export async function resetAdmins(db: Db) {
  await db.$executeRawUnsafe(`TRUNCATE "admin_user" CASCADE`);
}

/** In-memory KeyValueStore (rate limits, nonces); a fresh one per app keeps tests independent. */
export function memoryKv(): KeyValueStore {
  const m = new Map<string, string>();
  const num = (k: string) => Number(m.get(k) ?? "0");
  return {
    async setIfAbsent(k) {
      if (m.has(k)) return false;
      m.set(k, "1");
      return true;
    },
    async incrementWindow(k) {
      m.set(k, String(num(k) + 1));
      return num(k);
    },
    async decrementWindow(k) {
      m.set(k, String(num(k) - 1));
      return num(k);
    },
    async get(k) {
      return m.get(k) ?? null;
    },
    async set(k, v) {
      m.set(k, v);
    },
    async del(k) {
      m.delete(k);
    },
    async expire() {},
    async countKeys() {
      return m.size;
    },
    async getByPattern() {
      return [];
    },
    async ping() {},
  };
}

export function testEnv(overrides: Record<string, string> = {}): Env {
  const b64 = (n: number) => randomBytes(n).toString("base64");
  return loadEnv({
    NODE_ENV: "test",
    APP_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: dbInfo!.fullUrl,
    REDIS_URL: "redis://127.0.0.1:1",
    INVOICE_SERIES_PREFIX: "TEST",
    PUBLIC_HOST: "api.test.local",
    ENFORCE_HOST_ROUTING: "false",
    CORS_ORIGIN: ORIGIN,
    INTEGRATION_SECRET_KEY: b64(32),
    JWT_ACCESS_SECRET: b64(48),
    JWT_REFRESH_SECRET: b64(48),
    JWT_ISSUER: "https://api.test.local",
    JWT_AUDIENCE: "sync-billing-admin-test",
    AWS_REGION: "ap-south-1",
    S3_INVOICES_BUCKET: "test-bucket",
    ...overrides,
  });
}

/** The real API (createApp: same middleware chain and routes as production) over the disposable DB. */
export function buildApp(db: Db, opts: { env?: Record<string, string>; storage?: DocumentStorage } = {}): { app: Express; deps: ApiDeps } {
  const env = testEnv(opts.env);
  const deps: ApiDeps = {
    env,
    db,
    kv: memoryKv(),
    cipher: new SecretCipher(env.INTEGRATION_SECRET_KEY),
    logger: createLogger("silent", "api"),
    // Not reached by the routes under test.
    storage: opts.storage ?? ({} as DocumentStorage),
    callbackPolicy: { privateHostSuffixes: [] },
  };
  return { app: createApp(deps), deps };
}

export async function seedAccount(db: Db, role: AdminRole, email = `${role.toLowerCase()}-${randomBytes(4).toString("hex")}@example.com`) {
  return createAdminUser(db, null, { email, name: `Seed ${role}`, role, password: PASSWORD });
}

export interface Session {
  cookie: string;
  csrf: string;
}

/** Signs in through the real login route and returns the session cookies and CSRF token. */
export async function signIn(app: Express, email: string, password = PASSWORD): Promise<Session> {
  const res = await request(app).post("/api/admin/auth/login").set("Origin", ORIGIN).send({ email, password });
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  const setCookie = res.headers["set-cookie"] as unknown as string[];
  return { cookie: setCookie.map((c) => c.split(";")[0]).join("; "), csrf: res.body.csrfToken as string };
}

/** POST /api/admin/auth/admins as the given session (or anonymously). */
export function postAdmin(app: Express, body: object, s?: Session, opts: { csrf?: boolean } = {}) {
  let r = request(app).post("/api/admin/auth/admins").set("Origin", ORIGIN);
  if (s) r = r.set("Cookie", s.cookie);
  if (s && opts.csrf !== false) r = r.set("X-CSRF-Token", s.csrf);
  return r.send(body);
}
