import { randomBytes } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { IntegrationStatus } from "../../src/generated/prisma/client";
import type { Db } from "../../src/infrastructure/database/prisma";
import { verifySignedRequest, type SignedRequest } from "../../src/modules/integrations/integration.service";
import { AppError } from "../../src/shared/errors/app.error";
import { SecretCipher } from "../../src/shared/security/encryption";
import { canonicalRequest, hmacHex } from "../../src/shared/security/hmac";
import { buildApp, client, closeClients, dbSkipReason, hasDb, memoryKv, ORIGIN, resetAdmins, seedAccount, signIn } from "../admin/helpers";

/**
 * Regression coverage for verifySignedRequest's integration-status paths (the code behind the
 * former TS2322/TS2367 build errors) and for the admin status-change authorization.
 */
const cipher = new SecretCipher(randomBytes(32).toString("base64"));
const SECRET = "test-api-secret-0123456789abcdef";

async function seedIntegration(db: Db, status: IntegrationStatus) {
  const code = `T_${randomBytes(4).toString("hex").toUpperCase()}`;
  const keyId = `sb_test_${randomBytes(6).toString("hex")}`;
  const i = await db.integration.create({
    data: {
      code,
      name: `Test ${code}`,
      status,
      permissions: [],
      webhookSecretEnc: cipher.encrypt("whsec"),
      apiKeys: { create: { keyId, secretEnc: cipher.encrypt(SECRET) } },
    },
    select: { id: true },
  });
  return { id: i.id, keyId };
}

function signed(keyId: string): SignedRequest {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const rawBody = Buffer.from("{}");
  const path = "/api/v1/integrations/test-connection";
  return {
    keyId,
    timestamp,
    nonce,
    signature: hmacHex(SECRET, canonicalRequest("POST", path, timestamp, nonce, rawBody)),
    method: "POST",
    pathWithQuery: path,
    rawBody,
  };
}

const expectUnauthenticated = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(AppError);
  expect((e as AppError).code).toBe("UNAUTHENTICATED");
};

describe.skipIf(!hasDb)(`integration status paths (disposable DB)${hasDb ? "" : ` [NOT EXECUTED: ${dbSkipReason}]`}`, () => {
  let db: Db;
  beforeAll(() => {
    db = client();
  });
  afterAll(async () => {
    await resetAdmins(db);
    await closeClients();
  });

  describe("verifySignedRequest", () => {
    it("PENDING -> ACTIVE on first valid signed request, audited once", async () => {
      const { id, keyId } = await seedIntegration(db, "PENDING");
      const r = await verifySignedRequest({ db, cipher, kv: memoryKv() }, signed(keyId));
      expect(r.status).toBe("ACTIVE");
      expect((await db.integration.findUniqueOrThrow({ where: { id } })).status).toBe("ACTIVE");
      expect(await db.auditLog.count({ where: { action: "INTEGRATION_AUTO_ACTIVATED", entityId: id } })).toBe(1);
    });

    it("ACTIVE stays ACTIVE and is not re-audited", async () => {
      const { id, keyId } = await seedIntegration(db, "ACTIVE");
      const r = await verifySignedRequest({ db, cipher, kv: memoryKv() }, signed(keyId));
      expect(r.status).toBe("ACTIVE");
      expect(await db.auditLog.count({ where: { action: "INTEGRATION_AUTO_ACTIVATED", entityId: id } })).toBe(0);
    });

    it("DISABLED is rejected before any activation", async () => {
      const { id, keyId } = await seedIntegration(db, "DISABLED");
      await expectUnauthenticated(verifySignedRequest({ db, cipher, kv: memoryKv() }, signed(keyId)));
      expect((await db.integration.findUniqueOrThrow({ where: { id } })).status).toBe("DISABLED");
    });

    it("PENDING disabled concurrently (after key lookup, before activation) is rejected and stays DISABLED", async () => {
      const { id, keyId } = await seedIntegration(db, "PENDING");
      // The key lookup still sees PENDING; an admin disables the integration right after it.
      const racing = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "integrationApiKey") {
            return {
              findUnique: async (args: Parameters<Db["integrationApiKey"]["findUnique"]>[0]) => {
                const row = await target.integrationApiKey.findUnique(args);
                await target.integration.update({ where: { id }, data: { status: "DISABLED" } });
                return row;
              },
              update: target.integrationApiKey.update.bind(target.integrationApiKey),
              updateMany: target.integrationApiKey.updateMany.bind(target.integrationApiKey),
            };
          }
          const v: unknown = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      await expectUnauthenticated(verifySignedRequest({ db: racing, cipher, kv: memoryKv() }, signed(keyId)));
      expect((await db.integration.findUniqueOrThrow({ where: { id } })).status).toBe("DISABLED");
      expect(await db.auditLog.count({ where: { action: "INTEGRATION_AUTO_ACTIVATED", entityId: id } })).toBe(0);
    });

    it("concurrent first requests activate a PENDING integration exactly once", async () => {
      const { id, keyId } = await seedIntegration(db, "PENDING");
      const kv = memoryKv();
      const results = await Promise.all(Array.from({ length: 6 }, () => verifySignedRequest({ db, cipher, kv }, signed(keyId))));
      expect(results.every((r) => r.status === "ACTIVE")).toBe(true);
      expect(await db.auditLog.count({ where: { action: "INTEGRATION_AUTO_ACTIVATED", entityId: id } })).toBe(1);
    });

    it("an unknown key is rejected", async () => {
      await expectUnauthenticated(verifySignedRequest({ db, cipher, kv: memoryKv() }, signed("sb_test_unknown_key")));
    });
  });

  describe("admin status changes (authorization unchanged)", () => {
    beforeEach(async () => {
      await resetAdmins(db);
    });

    it("ADMIN can disable and re-enable; FINANCE is denied; unauthenticated is rejected; PENDING is not a valid target", async () => {
      const admin = await seedAccount(db, "ADMIN");
      const fin = await seedAccount(db, "FINANCE");
      const { id } = await seedIntegration(db, "ACTIVE");
      const { app } = buildApp(db);
      const post = (body: object, s?: { cookie: string; csrf: string }) => {
        let r = request(app).post(`/api/admin/integrations/${id}/status`).set("Origin", ORIGIN);
        if (s) r = r.set("Cookie", s.cookie).set("X-CSRF-Token", s.csrf);
        return r.send(body);
      };

      expect((await post({ status: "DISABLED" })).status).toBe(401);
      expect((await post({ status: "DISABLED" }, await signIn(app, fin.email))).status).toBe(403);
      expect((await db.integration.findUniqueOrThrow({ where: { id } })).status).toBe("ACTIVE");

      const s = await signIn(app, admin.email);
      expect((await post({ status: "PENDING" }, s)).status).toBe(422);
      expect((await post({ status: "DISABLED" }, s)).status).toBeLessThan(300);
      expect((await db.integration.findUniqueOrThrow({ where: { id } })).status).toBe("DISABLED");
      expect((await post({ status: "ACTIVE" }, s)).status).toBeLessThan(300);
      expect((await db.integration.findUniqueOrThrow({ where: { id } })).status).toBe("ACTIVE");
    });
  });
});
