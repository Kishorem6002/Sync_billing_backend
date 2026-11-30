import { randomBytes, timingSafeEqual } from "node:crypto";
import session, { Store, type SessionData } from "express-session";
import type { RequestHandler } from "express";
import type { KeyValueStore } from "../../infrastructure/redis/redis";
import { redisKeys } from "../../infrastructure/redis/redis-keys";
import { ADMIN_SESSION_ABSOLUTE_HOURS, ADMIN_SESSION_IDLE_MINUTES } from "../../shared/config/constants";

/** express-session store on the shared KeyValueStore (Redis in production). */
export class KvSessionStore extends Store {
  constructor(
    private readonly kv: KeyValueStore,
    private readonly ttlSeconds: number,
  ) {
    super();
  }

  override get(sid: string, cb: (err: unknown, session?: SessionData | null) => void): void {
    this.kv.get(redisKeys.session(sid)).then((v) => cb(null, v ? (JSON.parse(v) as SessionData) : null), cb);
  }

  override set(sid: string, sess: SessionData, cb?: (err?: unknown) => void): void {
    this.kv.set(redisKeys.session(sid), JSON.stringify(sess), this.ttlSeconds).then(
      () => cb?.(),
      (e) => cb?.(e),
    );
  }

  override destroy(sid: string, cb?: (err?: unknown) => void): void {
    this.kv.del(redisKeys.session(sid)).then(
      () => cb?.(),
      (e) => cb?.(e),
    );
  }

  override touch(sid: string, _sess: SessionData, cb?: () => void): void {
    this.kv.expire(redisKeys.session(sid), this.ttlSeconds).then(
      () => cb?.(),
      () => cb?.(),
    );
  }
}

export function sessionMiddleware(opts: { kv: KeyValueStore; secret: string; secureCookies: boolean }): RequestHandler {
  const idleSeconds = ADMIN_SESSION_IDLE_MINUTES * 60;
  return session({
    name: "sb_admin",
    secret: opts.secret,
    store: new KvSessionStore(opts.kv, idleSeconds),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    unset: "destroy",
    cookie: {
      httpOnly: true,
      secure: opts.secureCookies,
      sameSite: "strict",
      path: "/api/admin",
      maxAge: idleSeconds * 1000,
    },
  });
}

export const newCsrfToken = () => randomBytes(32).toString("base64url");

export function csrfTokenMatches(expected: string | undefined, provided: string | undefined): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const sessionExpired = (createdAtMs: number | undefined, nowMs = Date.now()) =>
  !createdAtMs || nowMs - createdAtMs > ADMIN_SESSION_ABSOLUTE_HOURS * 3_600_000;
