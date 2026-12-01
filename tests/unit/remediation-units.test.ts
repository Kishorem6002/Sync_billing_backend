import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classifyDbError } from "../../src/infrastructure/database/transaction";
import { Metrics } from "../../src/infrastructure/monitoring/metrics";
import { FilesystemDocumentStorage } from "../../src/modules/storage/filesystem-storage.service";
import { DocumentConsistencyError } from "../../src/modules/storage/storage.types";
import { loadEnv } from "../../src/shared/config/env";
import { sha256Hex } from "../../src/shared/security/hmac";

describe("FilesystemDocumentStorage (real filesystem, same write-once contract as S3)", () => {
  let dir: string;
  afterAll(async () => dir && rm(dir, { recursive: true, force: true }));

  it("creates once, accepts an identical retry, rejects different content, never overwrites", async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-docs-"));
    const fs = new FilesystemDocumentStorage(dir);
    const a = Buffer.from("%PDF A");
    const b = Buffer.from("%PDF B");
    expect((await fs.putPdfOnce("test/invoices/x.pdf", a, sha256Hex(a))).verification).toBe("UPLOADED");
    expect((await fs.putPdfOnce("test/invoices/x.pdf", a, sha256Hex(a))).verification).toBe("EXISTING_HASH_MATCH");
    await expect(fs.putPdfOnce("test/invoices/x.pdf", b, sha256Hex(b))).rejects.toBeInstanceOf(DocumentConsistencyError);
    expect((await readFile(join(dir, "test/invoices/x.pdf"))).equals(a)).toBe(true);
    await expect(fs.putPdfOnce("../escape.pdf", a, sha256Hex(a))).rejects.toThrow("escapes");
    await expect(fs.putPdfOnce("test/y.pdf", a, sha256Hex(b))).rejects.toThrow("does not match");
  });
});

describe("Metrics registry", () => {
  it("computes percentiles over the interval and bounds memory with a reservoir", () => {
    const m = new Metrics();
    for (let i = 1; i <= 100; i++) m.observe("lat", i, { q: "invoice" });
    const s = m.snapshot().histograms["lat{q=invoice}"]!;
    expect(s).toMatchObject({ count: 100, max: 100 });
    expect(s.p50).toBeGreaterThanOrEqual(50);
    expect(s.p99).toBeGreaterThanOrEqual(99);
    expect(m.snapshot().histograms["lat{q=invoice}"]).toBeUndefined(); // reset per interval
    for (let i = 0; i < 50_000; i++) m.observe("big", i);
    expect(m.snapshot().histograms["big"]!.count).toBe(50_000);
    m.inc("c", { a: "1" });
    m.inc("c", { a: "1" }, 2);
    expect(m.counter("c", { a: "1" })).toBe(3);
  });
});

describe("classifyDbError", () => {
  const pg = (code: string) => ({ meta: { driverAdapterError: { cause: { originalCode: code } } } });
  it("classifies transient PostgreSQL failures by SQLSTATE", () => {
    expect(classifyDbError(pg("55P03"))).toBe("lock_timeout");
    expect(classifyDbError(pg("40P01"))).toBe("deadlock");
    expect(classifyDbError(pg("40001"))).toBe("serialization");
    expect(classifyDbError(pg("57014"))).toBe("statement_timeout");
    expect(classifyDbError(pg("57P01"))).toBe("connection");
    expect(classifyDbError(pg("08006"))).toBe("connection");
    expect(classifyDbError({ code: "P2024" })).toBe("pool_timeout");
    expect(classifyDbError(new Error("Connection terminated unexpectedly"))).toBe("connection");
    expect(classifyDbError(pg("23505"))).toBe("other");
  });
});

describe("environment guards for the remediation settings", () => {
  const base = { ...process.env } as Record<string, string>;
  const prodLike = {
    ...base,
    NODE_ENV: "production",
    APP_ENV: "staging",
    INVOICE_SERIES_PREFIX: "TEST",
    PUBLIC_HOST: "staging-billing.efiqone.com",
    CORS_ORIGIN: "https://staging-admin.efiqone.com",
  };
  it("refuses the stub renderer and filesystem storage in deployed environments", () => {
    expect(() => loadEnv({ ...prodLike, PDF_RENDERER: "stub" })).toThrow(/PDF_RENDERER/);
    expect(() => loadEnv({ ...prodLike, DOCUMENT_STORAGE_DRIVER: "filesystem" })).toThrow(/DOCUMENT_STORAGE_DRIVER/);
    expect(loadEnv(prodLike).PDF_RENDERER).toBe("puppeteer");
  });
  it("keeps previous defaults and requires the publish timeout to be shorter than the lease", () => {
    const e = loadEnv(base);
    expect([e.OUTBOX_BATCH_SIZE, e.OUTBOX_POLL_INTERVAL_MS, e.OUTBOX_LEASE_SECONDS, e.S3_MAX_ATTEMPTS, e.PDF_MAX_BYTES]).toEqual([100, 500, 60, 3, 5 * 1024 * 1024]);
    expect(() => loadEnv({ ...base, OUTBOX_LEASE_SECONDS: "10", OUTBOX_PUBLISH_TIMEOUT_MS: "10000" })).toThrow(/OUTBOX_PUBLISH_TIMEOUT_MS/);
  });
});
