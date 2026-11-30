import { describe, expect, it, vi } from "vitest";
import { MemoryKeyValueStore } from "../../src/infrastructure/redis/redis";
import { verifySignedRequest } from "../../src/modules/integrations/integration.service";
import { SecretCipher } from "../../src/shared/security/encryption";
import { clientSignRequest } from "../helpers/client-signing";

const cipher = new SecretCipher(Buffer.alloc(32, 7).toString("base64"));
const secret = "sk_test_secret_value";
const keyId = "efiq_ats_dev_abcdefghij";
const PATH = "/api/v1/integrations/invoices";

function fakeDb(over: Partial<{ status: string; expiresAt: Date | null; integrationStatus: string }> = {}) {
  const key = {
    id: "k1",
    keyId,
    secretEnc: cipher.encrypt(secret),
    status: over.status ?? "ACTIVE",
    expiresAt: over.expiresAt ?? null,
    integration: {
      id: "i1",
      code: "EFIQ_ATS",
      name: "EFIQ ATS",
      status: over.integrationStatus ?? "ACTIVE",
      permissions: ["invoices:create"],
      rateLimitPerMin: null,
    },
  };
  return {
    integrationApiKey: {
      findUnique: vi.fn(async ({ where }: { where: { keyId: string } }) => (where.keyId === keyId ? key : null)),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  } as never;
}

function signed(body: string, opts: { path?: string; method?: string; timestamp?: string; nonce?: string; secret?: string } = {}) {
  const h = clientSignRequest({ keyId, secret: opts.secret ?? secret }, opts.method ?? "POST", opts.path ?? PATH, body, opts);
  return {
    keyId: h["X-API-Key-ID"],
    timestamp: h["X-Timestamp"],
    nonce: h["X-Nonce"],
    signature: h["X-Signature"],
    method: opts.method ?? "POST",
    pathWithQuery: opts.path ?? PATH,
    rawBody: Buffer.from(body, "utf8"),
  };
}

describe("integration HMAC authentication", () => {
  const body = JSON.stringify({ hello: "world", amount: "10.00" });

  it("accepts a request signed exactly like @efiq/sync-billing-client", async () => {
    const id = await verifySignedRequest({ db: fakeDb(), cipher, kv: new MemoryKeyValueStore() }, signed(body));
    expect(id.code).toBe("EFIQ_ATS");
    expect(id.permissions).toEqual(["invoices:create"]);
  });

  it("hashes the exact raw bytes: any body change breaks the signature", async () => {
    const req = signed(body);
    req.rawBody = Buffer.from(body.replace("10.00", "1.00"));
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv: new MemoryKeyValueStore() }, req)).rejects.toMatchObject({ code: "SIGNATURE_INVALID" });
    // Re-serialised JSON with different whitespace is also different bytes.
    const req2 = signed(body);
    req2.rawBody = Buffer.from(JSON.stringify(JSON.parse(body), null, 2));
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv: new MemoryKeyValueStore() }, req2)).rejects.toMatchObject({ code: "SIGNATURE_INVALID" });
  });

  it("binds method, path and query", async () => {
    const req = signed("", { method: "GET", path: "/api/v1/integrations/transactions/t1?x=1" });
    req.pathWithQuery = "/api/v1/integrations/transactions/t2?x=1";
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv: new MemoryKeyValueStore() }, req)).rejects.toMatchObject({ code: "SIGNATURE_INVALID" });
    const ok = signed("", { method: "GET", path: "/api/v1/integrations/transactions/t1?x=1" });
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv: new MemoryKeyValueStore() }, ok)).resolves.toBeTruthy();
  });

  it("rejects a wrong secret", async () => {
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv: new MemoryKeyValueStore() }, signed(body, { secret: "sk_other" }))).rejects.toMatchObject({
      code: "SIGNATURE_INVALID",
    });
  });

  it("rejects timestamps outside ±5 minutes", async () => {
    const old = String(Math.floor(Date.now() / 1000) - 301);
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv: new MemoryKeyValueStore() }, signed(body, { timestamp: old }))).rejects.toMatchObject({
      code: "TIMESTAMP_OUT_OF_RANGE",
    });
    const future = String(Math.floor(Date.now() / 1000) + 301);
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv: new MemoryKeyValueStore() }, signed(body, { timestamp: future }))).rejects.toMatchObject({
      code: "TIMESTAMP_OUT_OF_RANGE",
    });
  });

  it("rejects a replayed nonce (copied request)", async () => {
    const kv = new MemoryKeyValueStore();
    const req = signed(body);
    await verifySignedRequest({ db: fakeDb(), cipher, kv }, req);
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv }, req)).rejects.toMatchObject({ code: "NONCE_REUSED" });
  });

  it("does not consume the nonce when the signature is wrong", async () => {
    const kv = new MemoryKeyValueStore();
    const good = signed(body);
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv }, { ...good, signature: "0".repeat(64) })).rejects.toMatchObject({
      code: "SIGNATURE_INVALID",
    });
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv }, good)).resolves.toBeTruthy();
  });

  it("fails closed (503) when replay protection is unavailable", async () => {
    const kv = new MemoryKeyValueStore();
    kv.available = false;
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv }, signed(body))).rejects.toMatchObject({ code: "DEPENDENCY_UNAVAILABLE", status: 503 });
  });

  it("rejects unknown, revoked, expired and disabled keys", async () => {
    const kv = new MemoryKeyValueStore();
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv }, { ...signed(body), keyId: "efiq_unknown_key" })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    await expect(verifySignedRequest({ db: fakeDb({ status: "REVOKED" }), cipher, kv }, signed(body))).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(verifySignedRequest({ db: fakeDb({ expiresAt: new Date(Date.now() - 1000) }), cipher, kv }, signed(body))).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    await expect(verifySignedRequest({ db: fakeDb({ integrationStatus: "DISABLED" }), cipher, kv }, signed(body))).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("keeps a rotated key valid until its overlap expiry", async () => {
    const id = await verifySignedRequest({ db: fakeDb({ expiresAt: new Date(Date.now() + 60_000) }), cipher, kv: new MemoryKeyValueStore() }, signed(body));
    expect(id.keyId).toBe(keyId);
  });

  it("rejects missing or malformed headers", async () => {
    const kv = new MemoryKeyValueStore();
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv }, { ...signed(body), signature: undefined })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv }, { ...signed(body), nonce: "short" })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(verifySignedRequest({ db: fakeDb(), cipher, kv }, { ...signed(body), timestamp: "abc" })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });
});
