import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptEvent } from "../../src/modules/events/event.service";
import { deliverCallback, postJson } from "../../src/modules/callbacks/callback.service";
import { issueInvoiceForEvent } from "../../src/modules/invoices/invoice.service";
import { replayCallback } from "../../src/modules/admin/admin.service";
import { clientVerifyCallback } from "../helpers/client-signing";
import { cipher, hasDb, invoiceRequest, policy, resetDb, seedIntegration, seedProduct, seedSupplier, systemActor, testDb } from "../helpers/db";

/**
 * REAL HTTP: a local receiver. The SSRF guard is exercised with its production rules; the test
 * policy only allow-lists the receiver's hostname ("localhost" via the "host" suffix) so that
 * loopback delivery is possible at all.
 */
const LOOPBACK_POLICY = { privateHostSuffixes: ["host"] };

let mode: "ok" | "500" | "404" | "redirect" | "hang" = "ok";
const hits: string[] = [];
let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (mode === "hang") return; // never answers
      if (mode === "redirect") {
        res.writeHead(302, { Location: `${base}/redirect-target` }).end();
        return;
      }
      res.writeHead(mode === "ok" ? 200 : Number(mode)).end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

describe("callback HTTP transport (real sockets)", () => {
  beforeEach(() => {
    hits.length = 0;
    mode = "ok";
  });
  const send = () => postJson(new URL(`${base}/hook`), "{}", { "Content-Type": "application/json" }, LOOPBACK_POLICY);

  it("2xx is delivered", async () => expect(await send()).toBe(200));
  it("4xx and 5xx are reported as status codes (the service treats them as not delivered)", async () => {
    mode = "500";
    expect(await send()).toBe(500);
    mode = "404";
    expect(await send()).toBe(404);
  });
  it("redirects are never followed", async () => {
    mode = "redirect";
    expect(await send()).toBe(302);
    expect(hits).toEqual(["/hook"]);
  });
  it("a receiver that never answers times out (bounded at CALLBACK_TIMEOUT_MS)", async () => {
    mode = "hang";
    const t = Date.now();
    await expect(send()).rejects.toThrow(/timed out/i);
    expect(Date.now() - t).toBeLessThan(12_000);
  }, 20_000);
  it("unresolvable DNS fails as a network error", async () => {
    await expect(postJson(new URL("https://no-such-host.invalid/hook"), "{}", {}, policy)).rejects.toMatchObject({ code: expect.stringMatching(/ENOTFOUND|EAI_AGAIN/) });
  });
  it("the SSRF guard refuses loopback at connect time under the production policy", async () => {
    await expect(postJson(new URL(`${base.replace("http:", "https:")}/hook`), "{}", {}, policy)).rejects.toMatchObject({ code: "EADDRNOTALLOWED" });
    expect(hits).toHaveLength(0);
  });
});

describe.skipIf(!hasDb)("callback delivery state machine (PostgreSQL + real HTTP)", () => {
  const db = hasDb ? testDb() : (undefined as never);
  let cbId: string;
  let secret: string;

  beforeEach(async () => {
    hits.length = 0;
    mode = "ok";
    await resetDb(db);
    await seedSupplier(db);
    await seedProduct(db);
    const integration = await seedIntegration(db, "EFIQ_ATS");
    // Registration validates with the production policy (https only); point it at the local receiver afterwards.
    await db.integration.update({ where: { id: integration.id }, data: { callbackUrl: `${base}/hook` } });
    secret = integration.webhookSecret;
    const p = invoiceRequest();
    const { eventId } = await acceptEvent(db, { integrationId: integration.id, type: "INVOICE_REQUEST", idempotencyKey: `K-${p.source_transaction_id}`, sourceTransactionId: p.source_transaction_id, payload: p });
    await issueInvoiceForEvent({ db, invoicePrefix: "TEST", creditNotePrefix: "TCN" }, eventId);
    cbId = (await db.callback.findFirstOrThrow()).id;
  });
  afterAll(async () => {
    if (hasDb) await db.$disconnect();
  });

  const deps = () => ({ db, cipher, policy: LOOPBACK_POLICY });

  it("receiver down, then 5xx, then recovers: same event_id and signed body each time, history recorded, invoice untouched", async () => {
    const bodies: string[] = [];
    const record = { db, cipher, policy: LOOPBACK_POLICY, send: async (u: URL, b: string, h: Record<string, string>) => {
      bodies.push(b);
      expect(clientVerifyCallback(secret, b, h["X-Timestamp"], h["X-Signature"])).toMatchObject({ event: "invoice.generated" });
      return postJson(u, b, h, LOOPBACK_POLICY);
    } };
    const closed = { ...deps(), send: async () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })) };
    expect(await deliverCallback(closed, cbId, false)).toBe("RETRY");
    mode = "500";
    expect(await deliverCallback(record, cbId, false)).toBe("RETRY");
    mode = "ok";
    expect(await deliverCallback(record, cbId, false)).toBe("DELIVERED");
    expect(new Set(bodies.map((b) => JSON.parse(b).event_id)).size).toBe(1);
    const attempts = await db.callbackAttempt.findMany({ where: { callbackId: cbId }, orderBy: { attemptNo: "asc" } });
    expect(attempts.map((a) => [a.attemptNo, a.statusCode, a.error])).toEqual([
      [1, null, "ECONNREFUSED"],
      [2, 500, "HTTP_500"],
      [3, 200, null],
    ]);
    expect(await db.invoice.count()).toBe(1);
  });

  it("overlapping deliveries: a late failing attempt cannot turn DELIVERED into FAILED or PENDING", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowFail = { ...deps(), send: async () => (await gate, 503) };
    const fast = { ...deps(), send: async () => 200 };
    const late = deliverCallback(slowFail, cbId, true); // final attempt of a duplicate job
    await new Promise((r) => setTimeout(r, 50));
    expect(await deliverCallback(fast, cbId, false)).toBe("DELIVERED");
    release();
    expect(await late).toBe("SKIPPED");
    const cb = await db.callback.findUniqueOrThrow({ where: { id: cbId } });
    expect(cb.status).toBe("DELIVERED");
    expect(await db.callbackAttempt.count({ where: { callbackId: cbId } })).toBe(2); // both attempts are in the history
  });

  it("4xx is retried and the last attempt ends FAILED; a manual replay re-delivers the same event_id", async () => {
    mode = "404";
    expect(await deliverCallback(deps(), cbId, false)).toBe("RETRY");
    expect(await deliverCallback(deps(), cbId, true)).toBe("FAILED");
    expect((await db.callback.findUniqueOrThrow({ where: { id: cbId } })).status).toBe("FAILED");
    expect(await deliverCallback(deps(), cbId, false)).toBe("SKIPPED"); // stale job after FAILED does nothing
    await replayCallback(db, systemActor, cbId, "receiver fixed");
    mode = "ok";
    expect(await deliverCallback(deps(), cbId, false)).toBe("DELIVERED");
    expect(await db.callback.count()).toBe(1);
    expect(await db.auditLog.count({ where: { action: "CALLBACK_REPLAYED", entityId: cbId } })).toBe(1);
  });

  it("a redirect response is a failed attempt and the redirect target is never contacted", async () => {
    mode = "redirect";
    expect(await deliverCallback(deps(), cbId, false)).toBe("RETRY");
    expect(hits).toEqual(["/hook"]);
    expect((await db.callbackAttempt.findFirstOrThrow({ where: { callbackId: cbId } })).error).toBe("HTTP_302");
  });
});
