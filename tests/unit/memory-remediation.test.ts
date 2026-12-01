import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { metrics, startMetricsReporter } from "../../src/infrastructure/monitoring/metrics";
import { configurePasswordHashing, hashPassword, verifyPassword } from "../../src/modules/auth/password.service";
import { DATE_ENTRY, findDateEntries, pinPdfTimestamps } from "../../src/modules/pdf/pdf-normalize";
import { S3DocumentStorage } from "../../src/modules/storage/s3.service";
import { isAppError } from "../../src/shared/errors/app.error";
import { sha256Hex } from "../../src/shared/security/hmac";
import { BoundedSemaphore } from "../../src/shared/utils/semaphore";
import { startRetryScheduler } from "../../src/worker/schedulers/retry.scheduler";

const silent = { info() {}, warn() {}, error() {}, debug() {} } as never;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("BoundedSemaphore", () => {
  it("never exceeds max in flight, serves waiters FIFO and rejects beyond the queue bound", async () => {
    const s = new BoundedSemaphore(2, 2, () => new Error("full"));
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    const job = (i: number) =>
      s.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await sleep(20);
        order.push(i);
        active--;
        return i;
      });
    const results = await Promise.allSettled([job(1), job(2), job(3), job(4), job(5)]);
    expect(peak).toBe(2);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled", "rejected"]);
    expect(order.slice(2)).toEqual([3, 4]);
    expect(s.inFlight).toBe(0);
    expect(s.queued).toBe(0);
  });

  it("releases on failure and ignores double release", async () => {
    const s = new BoundedSemaphore(1, 0, () => new Error("full"));
    await expect(s.run(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    const release = await s.acquire();
    release();
    release();
    expect(s.inFlight).toBe(0);
    const again = await s.acquire();
    expect(s.inFlight).toBe(1);
    await expect(s.acquire()).rejects.toThrow("full");
    again();
  });
});

describe("pinPdfTimestamps byte matcher", () => {
  /** Reference: the previous implementation (regex over the latin1 string). */
  const viaRegex = (pdf: Buffer) =>
    [...pdf.toString("latin1").matchAll(DATE_ENTRY)].map((m) => ({ key: m[1], value: m[2], valueOffset: m.index! + m[0].indexOf("(") + 1 }));

  const samples: string[] = [
    "/CreationDate (D:20261130131309+00'00')/ModDate (D:20261130131309+00'00')",
    "/CreationDate\n\t (D:20261130131309Z)",
    "/CreationDate(D:2026113013130)", // 13 digits: no match
    "/CreationDate (D:20261130131309+00'00'xxxxxxxxxxxxxxxxx)", // >16 trailing: no match
    "/ModDate (D:20261130131309) /ModDate (D:20261130131310)",
    "//CreationDate (D:20261130131309+00'00')",
    "/CreationDateX (D:20261130131309)",
    "/CreationDate  (D:20261130131309+05'30')",
    "/Creation/ModDate (D:20261130131309+00'00')",
    "/CreationDate (D:20261130131309+00'00'",
    "",
  ];

  it("finds exactly what the old regular expression found (fixed cases)", () => {
    for (const s of samples) {
      const buf = Buffer.from(`%PDF-1.4\n${s}\n%%EOF`, "latin1");
      const got = findDateEntries(buf).map((m) => ({ key: m.key, value: buf.toString("latin1", m.valueOffset, m.valueOffset + m.valueLength), valueOffset: m.valueOffset }));
      expect(got, JSON.stringify(s)).toEqual(viaRegex(buf));
    }
  });

  it("finds exactly what the old regular expression found (randomised)", () => {
    const parts = ["/CreationDate", "/ModDate", " ", "\n", "(", ")", "D:", "20261130131309", "+00'00'", "/", "x", " ", "1"];
    for (let n = 0; n < 3000; n++) {
      let s = "";
      const len = 1 + (n % 14);
      for (let i = 0; i < len; i++) s += parts[randomBytes(1)[0]! % parts.length];
      const buf = Buffer.from(s, "latin1");
      const got = findDateEntries(buf).map((m) => ({ key: m.key, value: buf.toString("latin1", m.valueOffset, m.valueOffset + m.valueLength), valueOffset: m.valueOffset }));
      expect(got, JSON.stringify(s)).toEqual(viaRegex(buf));
    }
  });

  it("inPlace pins the caller's buffer without allocating a copy; default leaves input untouched", () => {
    const src = "%PDF-1.4\n/CreationDate (D:20261130131309+00'00')\n/ModDate (D:20261130131309+00'00')\n%%EOF";
    const at = new Date("2026-12-01T10:15:30Z");
    const a = Buffer.from(src, "latin1");
    const copy = pinPdfTimestamps(a, at);
    expect(copy.pdf).not.toBe(a);
    expect(a.toString("latin1")).toBe(src);
    const b = Buffer.from(src, "latin1");
    const inPlace = pinPdfTimestamps(b, at, { inPlace: true });
    expect(inPlace.pinned).toBe(true);
    expect(inPlace.pdf).toBe(b);
    expect(b.equals(copy.pdf)).toBe(true);
  });
});

describe("S3 existing-object verification streams the body", () => {
  const preconditionFailed = Object.assign(new Error("PreconditionFailed"), { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } });
  const pdf = Buffer.from("%PDF-1.4\n" + "x".repeat(200_000) + "\n%%EOF");
  const sha = sha256Hex(pdf);

  function storageWithBody(body: () => unknown, limit = 50 * 1024 * 1024) {
    const s3 = {
      async send(cmd: { constructor: { name: string } }) {
        const name = cmd.constructor.name;
        if (name === "PutObjectCommand") throw preconditionFailed;
        if (name === "HeadObjectCommand") return { Metadata: { sha256: sha }, ContentLength: undefined };
        if (name === "GetObjectCommand") return { Body: body() };
        throw new Error(name);
      },
    };
    return new S3DocumentStorage(s3 as never, { bucket: "b", sse: "AES256", maxObjectBytes: limit });
  }
  const chunks = () => Readable.from((function* () {
    for (let i = 0; i < pdf.length; i += 16_384) yield pdf.subarray(i, i + 16_384);
  })());

  it("hashes a streamed body chunk by chunk and matches", async () => {
    const r = await storageWithBody(chunks).putPdfOnce("k", pdf, sha);
    expect(r).toMatchObject({ created: false, verification: "EXISTING_HASH_MATCH" });
  });

  it("aborts a stream that exceeds the limit even without Content-Length", async () => {
    const stream = chunks();
    await expect(storageWithBody(() => stream, 100_000).putPdfOnce("k", pdf, sha)).rejects.toMatchObject({ name: "DocumentConsistencyError" });
    expect(stream.destroyed).toBe(true);
  });

  it("still accepts SDK bodies that only offer transformToByteArray", async () => {
    const r = await storageWithBody(() => ({ transformToByteArray: async () => new Uint8Array(pdf) })).putPdfOnce("k", pdf, sha);
    expect(r.verification).toBe("EXISTING_HASH_MATCH");
  });
});

describe("schedulers never stack overdue runs", () => {
  it("retry scheduler: a sweep slower than the interval does not queue further sweeps", async () => {
    let started = 0;
    let concurrent = 0;
    let peak = 0;
    const slow = async <T>(v: T) => {
      concurrent++;
      peak = Math.max(peak, concurrent);
      await sleep(150);
      concurrent--;
      return v;
    };
    const db = {
      integrationEvent: { findMany: () => (started++, slow([])), updateMany: async () => ({ count: 0 }) },
      invoice: { findMany: async () => [] },
      creditNote: { findMany: async () => [] },
      callback: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
      invoiceReservation: { findMany: async () => [] },
      adminRefreshToken: { deleteMany: async () => ({ count: 0 }) },
      $queryRaw: async () => [{ lag: 0 }],
    };
    const s = startRetryScheduler({ db: db as never, logger: silent }, 5);
    await sleep(700);
    const t = performance.now();
    await s.stop();
    // Old behaviour: ~140 runs queued on a promise chain, and stop() waited for all of them.
    expect(performance.now() - t).toBeLessThan(400);
    expect(peak).toBe(1);
    expect(started).toBeLessThanOrEqual(6);
    const after = started;
    await sleep(100);
    expect(started).toBe(after);
  });

  it("metrics reporter: skips ticks while a slow collection is still running", async () => {
    metrics.reset();
    let calls = 0;
    const r = startMetricsReporter({
      logger: silent,
      intervalMs: 10,
      collect: async () => {
        calls++;
        await sleep(200);
      },
    });
    await sleep(500);
    const t = performance.now();
    await r.stop();
    expect(performance.now() - t).toBeLessThan(300);
    expect(calls).toBeLessThanOrEqual(3);
    expect(metrics.counter("metrics_ticks_skipped_total")).toBeGreaterThan(10);
  });
});

describe("scrypt limiter (process-wide bound, parameters unchanged)", () => {
  it("keeps the stored format and parameters and verifies through the limiter", async () => {
    configurePasswordHashing({ maxConcurrent: 2, maxQueued: 16 });
    const h = await hashPassword("correct horse battery");
    expect(h).toMatch(/^scrypt\$131072\$8\$1\$[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}$/);
    expect(await verifyPassword("correct horse battery", h)).toBe(true);
    expect(await verifyPassword("wrong", h)).toBe(false);
  }, 30_000);

  it("rejects work beyond concurrency + queue with SERVER_BUSY (503, retryable) and recovers", async () => {
    configurePasswordHashing({ maxConcurrent: 1, maxQueued: 1 });
    try {
      const results = await Promise.allSettled([hashPassword("a-password-1"), hashPassword("a-password-2"), hashPassword("a-password-3"), hashPassword("a-password-4")]);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
      expect(rejected).toHaveLength(2);
      for (const r of rejected) {
        expect(isAppError(r.reason)).toBe(true);
        expect(r.reason).toMatchObject({ code: "SERVER_BUSY", status: 503, retryable: true });
      }
      expect(await hashPassword("after-burst")).toMatch(/^scrypt\$/);
    } finally {
      configurePasswordHashing({ maxConcurrent: 2, maxQueued: 16 });
    }
  }, 30_000);
});
