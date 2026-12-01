import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { AppError } from "../../shared/errors/app.error";
import { BoundedSemaphore } from "../../shared/utils/semaphore";

/** scrypt N=2^17, r=8, p=1 (OWASP minimum), 32-byte key, 16-byte salt. Unchanged by the limiter below. */
const PARAMS = { N: 2 ** 17, r: 8, p: 1, keylen: 32 };
const maxmem = 256 * 1024 * 1024;

/**
 * Process-wide bound on concurrent scrypt computations.
 *
 * Each scrypt(N=2^17, r=8) allocates 128 * N * r = 128 MiB of memory outside the V8 heap for its
 * duration (~0.3–1 s) and occupies one of libuv's 4 threadpool threads (shared with DNS lookups
 * and file I/O). Logins are rate limited per IP only, so many IPs logging in at once could run up
 * to 4 hashes in parallel (~512 MiB) and queue every other threadpool task behind them. The limiter
 * keeps the number in flight and the number waiting bounded; beyond that the request fails fast
 * with 503 SERVER_BUSY (Retry-After) instead of accumulating promises. Measured figures:
 * docs/memory-remediation/FINAL-REPORT.md ("scrypt").
 */
let limiter = new BoundedSemaphore(2, 16, busy);

function busy() {
  metrics.inc("password_hash_rejected_total", { reason: "busy" });
  return new AppError("SERVER_BUSY", "Too many sign-in attempts are being processed; retry shortly");
}

/** Called once at startup with ADMIN_PASSWORD_HASH_CONCURRENCY / ADMIN_PASSWORD_HASH_QUEUE. */
export function configurePasswordHashing(opts: { maxConcurrent: number; maxQueued: number }) {
  limiter = new BoundedSemaphore(opts.maxConcurrent, opts.maxQueued, busy);
}

const scrypt = (password: string, salt: Buffer, keylen: number, opts: ScryptOptions) =>
  limiter.run(
    () => new Promise<Buffer>((resolve, reject) => scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key)))),
  );

/** Admin password policy: applies to bootstrap/seed, protected creation and reset. */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 256;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, PARAMS.keylen, { N: PARAMS.N, r: PARAMS.r, p: PARAMS.p, maxmem });
  return `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  const expected = Buffer.from(keyB64!, "base64");
  const key = await scrypt(password.normalize("NFKC"), Buffer.from(saltB64!, "base64"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** A fixed hash used to spend equal time when the email is unknown (prevents user enumeration). */
let dummyHash: Promise<string> | undefined;
export const dummyPasswordHash = () =>
  (dummyHash ??= hashPassword(randomBytes(16).toString("hex")).catch((e: unknown) => {
    dummyHash = undefined; // a busy rejection must not poison every later unknown-email login
    throw e;
  }));
