import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPrisma, type Db } from "../../src/infrastructure/database/prisma";
import { classifyDbError, withTransaction } from "../../src/infrastructure/database/transaction";
import { acceptEvent } from "../../src/modules/events/event.service";
import { createIntegration } from "../../src/modules/integrations/integration.service";
import { allocateNumber } from "../../src/modules/invoice-series/number-allocator.service";
import { createReservation, voidReservedNumbers } from "../../src/modules/invoice-series/reservation.service";
import { issueInvoiceForEvent, issueReservedInvoice, type IssuanceDeps } from "../../src/modules/invoices/invoice.service";
import { financialYearOf } from "../../src/shared/utils/time";
import { cipher, hasDb, invoiceRequest, KA_CUSTOMER_GSTIN, policy, resetDb, seedIntegration, seedProduct, seedSupplier, systemActor, testDb } from "../helpers/db";

/**
 * Design record v1.4, "Shared series": every EFIQ application issues on ONE PostgreSQL-backed
 * series per GST registration and financial year (EFIQ/2627/00001...). Real PostgreSQL only:
 * mocked Prisma cannot prove row-lock or constraint behaviour.
 */
describe.skipIf(!hasDb)("shared invoice series across applications (PostgreSQL)", () => {
  const db = hasDb ? testDb(5) : (undefined as never);
  // Separate connection pools behave like separate worker replicas / app instances.
  const replicas: Db[] = hasDb ? Array.from({ length: 4 }, () => createPrisma(process.env["TEST_DATABASE_URL"]!, 6)) : [];
  const now = new Date("2026-12-01T06:00:00Z");
  const APPS = ["EFIQ_REWARDS", "EFIQ_ONE", "EFIQ_BIOMETRIC", "EFIQ_ATS"] as const;
  let supplierId: string;
  let apps: Record<string, string>;
  const deps = (i = 0): IssuanceDeps => ({ db: replicas[i % replicas.length]!, invoicePrefix: "TEST", creditNotePrefix: "TCN" });
  const reservedInput = {
    customer: invoiceRequest().customer,
    items: [{ product_code: "ATS_PRO", name: "Website project", quantity: "1", unit_price: "5000.00" }],
  };

  beforeEach(async () => {
    await resetDb(db);
    supplierId = (await seedSupplier(db)).id;
    await seedProduct(db);
    apps = {};
    for (const code of APPS) apps[code] = (await seedIntegration(db, code)).id;
  });
  afterAll(async () => {
    if (hasDb) await Promise.all([db.$disconnect(), ...replicas.map((r) => r.$disconnect())]);
  });

  async function accept(app: string, p = invoiceRequest(), key = `K-${p.source_transaction_id}`) {
    return (await acceptEvent(db, { integrationId: apps[app]!, type: "INVOICE_REQUEST", idempotencyKey: key, sourceTransactionId: p.source_transaction_id, payload: p })).eventId;
  }
  async function issue(app: string, at = now, replica = 0) {
    return issueInvoiceForEvent(deps(replica), await accept(app), at);
  }
  const seqs = async () => (await db.invoice.findMany({ select: { seq: true }, orderBy: { seq: "asc" } })).map((r) => r.seq);
  const invoiceSeriesCount = () => db.invoiceSeries.count({ where: { documentType: "INVOICE" } });

  it("1. one app issues consecutive numbers on the shared series", async () => {
    for (let i = 0; i < 5; i++) await issue("EFIQ_ATS");
    const rows = await db.invoice.findMany({ orderBy: { seq: "asc" }, select: { number: true, seriesId: true } });
    expect(rows.map((r) => r.number)).toEqual(["TEST/2627/00001", "TEST/2627/00002", "TEST/2627/00003", "TEST/2627/00004", "TEST/2627/00005"]);
    expect(new Set(rows.map((r) => r.seriesId)).size).toBe(1);
  });

  it("2+3. four applications on four replicas issue concurrently on ONE counter: 1..120, no duplicates, no per-app series", async () => {
    const events: { id: string; app: string }[] = [];
    for (let i = 0; i < 120; i++) {
      const app = APPS[i % APPS.length]!;
      events.push({ id: await accept(app), app });
    }
    // Like the worker (BullMQ retry with jittered backoff), a transient database error (pool wait,
    // lock timeout, deadlock) is retried; nothing was committed by the failed attempt. allSettled
    // keeps a failure from leaving transactions running into the next test's TRUNCATE.
    const issueWithRetry = async (eventId: string, i: number) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await issueInvoiceForEvent(deps(i), eventId, now);
        } catch (e) {
          if (attempt >= 8 || classifyDbError(e) === "other") throw e;
          await new Promise((r) => setTimeout(r, 50 * attempt + Math.random() * 100));
        }
      }
    };
    const settled = await Promise.allSettled(events.map((e, i) => issueWithRetry(e.id, i)));
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(rejected, String((rejected[0] as PromiseRejectedResult | undefined)?.reason)).toHaveLength(0);
    const out = settled.map((s) => (s as PromiseFulfilledResult<Awaited<ReturnType<typeof issueInvoiceForEvent>>>).value);
    expect(out.every((o) => o.kind === "ISSUED")).toBe(true);
    expect(await seqs()).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
    expect(await invoiceSeriesCount()).toBe(1);
    expect((await db.invoiceSeries.findFirstOrThrow({ where: { documentType: "INVOICE" } })).nextNumber).toBe(121);
    // The source application stays attached to every invoice and matches the authenticated integration.
    const rows = await db.invoice.findMany({ select: { integrationId: true, brandingSnapshot: true, eventId: true } });
    const eventApp = new Map(events.map((e) => [e.id, e.app]));
    for (const r of rows) {
      const app = eventApp.get(r.eventId!)!;
      expect(r.integrationId).toBe(apps[app]);
      expect((r.brandingSnapshot as { integrationCode: string }).integrationCode).toBe(app);
    }
    const perApp = await db.invoice.groupBy({ by: ["integrationId"], _count: true });
    expect(perApp).toHaveLength(4);
  });

  it("a newly registered application joins the existing active series", async () => {
    await issue("EFIQ_ATS");
    await issue("EFIQ_ONE");
    apps["NEW_APP"] = (await seedIntegration(db, "NEW_APP")).id;
    await issue("NEW_APP");
    expect(await seqs()).toEqual([1, 2, 3]);
    expect(await invoiceSeriesCount()).toBe(1);
  });

  it("4+5+13. design example: 00042 EFIQ One, 00043-00045 reserved, apps get 00046/00047, admin uses 00043", async () => {
    for (let i = 0; i < 41; i++) await issue(APPS[i % 4]!);
    await issue("EFIQ_ONE"); // 42
    const r = await createReservation(db, systemActor, "TEST", { fyCode: "2627", startNo: 43, endNo: 45, purpose: "Website project invoices" }, now);
    const ats = (await issue("EFIQ_ATS")) as { number: string };
    const bio = (await issue("EFIQ_BIOMETRIC")) as { number: string };
    expect(ats.number).toBe("TEST/2627/00046");
    expect(bio.number).toBe("TEST/2627/00047");
    const used = await issueReservedInvoice(deps(), systemActor, r.id, "ADMIN-WEB-0001", reservedInput, now);
    expect(used.number).toBe("TEST/2627/00043");
    const rn = await db.reservedNumber.findMany({ where: { reservationId: r.id }, orderBy: { seq: "asc" } });
    expect(rn.map((x) => x.state)).toEqual(["USED", "RESERVED", "RESERVED"]);
    expect(rn[0]!.invoiceId).toBe(used.id);
    // Using the rest closes the reservation.
    await issueReservedInvoice(deps(), systemActor, r.id, "ADMIN-WEB-0002", reservedInput, now);
    await issueReservedInvoice(deps(), systemActor, r.id, "ADMIN-WEB-0003", reservedInput, now);
    expect((await db.invoiceReservation.findUniqueOrThrow({ where: { id: r.id } })).status).toBe("CLOSED");
    await expect(issueReservedInvoice(deps(), systemActor, r.id, "ADMIN-WEB-0004", reservedInput, now)).rejects.toMatchObject({ code: "NO_RESERVED_NUMBER" });
    // Admin replay of the same request key returns the same invoice.
    const again = await issueReservedInvoice(deps(), systemActor, r.id, "ADMIN-WEB-0001", reservedInput, now);
    expect(again).toMatchObject({ id: used.id, replayed: true });
  });

  it("6. overlapping reservations are rejected", async () => {
    await createReservation(db, systemActor, "TEST", { fyCode: "2627", startNo: 10, endNo: 20, purpose: "AMC invoices" }, now);
    await expect(createReservation(db, systemActor, "TEST", { fyCode: "2627", startNo: 20, endNo: 25, purpose: "Other" }, now)).rejects.toMatchObject({ code: "RESERVATION_OVERLAP" });
    await expect(createReservation(db, systemActor, "TEST", { fyCode: "2627", startNo: 5, endNo: 10, purpose: "Other" }, now)).rejects.toMatchObject({ code: "RESERVATION_OVERLAP" });
  });

  it("7. past (issued) numbers cannot be reserved — by the service and by the database", async () => {
    for (let i = 0; i < 3; i++) await issue("EFIQ_ATS"); // counter at 4
    await expect(createReservation(db, systemActor, "TEST", { fyCode: "2627", startNo: 3, endNo: 5, purpose: "Too late" }, now)).rejects.toMatchObject({ code: "RESERVATION_NOT_FUTURE" });
    const series = await db.invoiceSeries.findFirstOrThrow({ where: { documentType: "INVOICE" } });
    // Bypassing the service: the database still refuses.
    await expect(
      db.invoiceReservation.create({ data: { seriesId: series.id, startNo: 2, endNo: 2, purpose: "direct", createdById: systemActor.adminId } }),
    ).rejects.toThrow(/SB_NUMBERING/);
    expect(await db.invoiceReservation.count()).toBe(0);
  });

  it("8. a rolled-back issuing transaction does not consume a number", async () => {
    const fy = financialYearOf(now);
    await expect(
      withTransaction(db, async (tx) => {
        const a = await allocateNumber(tx, supplierId, "INVOICE", fy, "TEST");
        expect(a.seq).toBe(1);
        throw new Error("simulated failure after allocation");
      }),
    ).rejects.toThrow("simulated failure");
    const out = (await issue("EFIQ_ATS")) as { number: string };
    expect(out.number).toBe("TEST/2627/00001");
    expect((await db.invoiceSeries.findFirstOrThrow({ where: { documentType: "INVOICE" } })).nextNumber).toBe(2);
  });

  it("9. a worker process killed while holding the series lock loses nothing and leaves no gap", async () => {
    await issue("EFIQ_ATS"); // 1 (creates the series)
    const TSX = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    const child = spawn(process.execPath, [TSX, join(process.cwd(), "tests", "helpers", "series-lock-child.ts")], { env: { ...process.env, SUPPLIER_ID: supplierId }, cwd: process.cwd() });
    let out = "";
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const lockedSeq = await new Promise<number>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`child did not lock: ${err}`)), 30_000);
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        const m = /LOCKED (\d+)/.exec(out);
        if (m) {
          clearTimeout(t);
          resolve(Number(m[1]));
        }
      });
    });
    expect(lockedSeq).toBe(2);
    // While the crashed worker holds the lock, another issuer waits (it must not skip ahead).
    const waiting = issue("EFIQ_ONE", now, 1);
    await new Promise((r) => setTimeout(r, 300));
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    const next = (await waiting) as { kind: string; number: string };
    expect(next).toMatchObject({ kind: "ISSUED", number: "TEST/2627/00002" });
    expect(await seqs()).toEqual([1, 2]);
  }, 60_000);

  it("10. duplicate idempotency keys and duplicate source transactions never issue twice", async () => {
    const p = invoiceRequest();
    const id1 = await accept("EFIQ_ATS", p, "IDEM-KEY-0001");
    const id2 = await accept("EFIQ_ATS", p, "IDEM-KEY-0001");
    expect(id2).toBe(id1);
    await expect(accept("EFIQ_ATS", { ...p, items: [{ ...p.items[0]!, unit_price: "1.00" }] }, "IDEM-KEY-0001")).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    await expect(accept("EFIQ_ATS", p, "IDEM-KEY-0002")).rejects.toMatchObject({ code: "DUPLICATE_TRANSACTION" });
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => issueInvoiceForEvent(deps(i), id1, now)));
    expect(results.filter((r) => r.kind === "ISSUED")).toHaveLength(1);
    expect(await db.invoice.count()).toBe(1);
    // Same idempotency key from a DIFFERENT app is a different request (keys are scoped per integration).
    const other = await accept("EFIQ_ONE", invoiceRequest(), "IDEM-KEY-0001");
    expect(other).not.toBe(id1);
  });

  it("11. concurrent reservations and allocations: apps never receive a reserved number", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) ids.push(await accept(APPS[i % 4]!));
    const work: Promise<unknown>[] = ids.map((id, i) => issueInvoiceForEvent(deps(i), id, now));
    for (let k = 0; k < 6; k++) {
      work.push(createReservation(replicas[k % 4]!, systemActor, "TEST", { fyCode: "2627", startNo: 15 + k * 8, endNo: 17 + k * 8, purpose: `R${k}` }, now).catch((e: unknown) => e));
    }
    await Promise.all(work);
    const reserved = new Set((await db.reservedNumber.findMany({ select: { seq: true } })).map((r) => r.seq));
    const issued = await db.invoice.findMany({ select: { seq: true, eventId: true } });
    for (const i of issued) if (i.eventId) expect(reserved.has(i.seq)).toBe(false);
    const next = (await db.invoiceSeries.findFirstOrThrow({ where: { documentType: "INVOICE" } })).nextNumber;
    const issuedSet = new Set(issued.map((i) => i.seq));
    for (let s = 1; s < next; s++) expect(issuedSet.has(s) || reserved.has(s)).toBe(true); // gapless
    expect(issued).toHaveLength(60);
  });

  it("12. voided reserved numbers never return to apps; used numbers cannot be voided", async () => {
    const r = await createReservation(db, systemActor, "TEST", { fyCode: "2627", startNo: 2, endNo: 4, purpose: "AMC invoices" }, now);
    await issue("EFIQ_ATS"); // 1
    const used = await issueReservedInvoice(deps(), systemActor, r.id, "ADMIN-AMC-0001", reservedInput, now); // 2
    expect(used.number).toBe("TEST/2627/00002");
    await expect(voidReservedNumbers(db, systemActor, r.id, { seqs: [2], note: "not needed" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await voidReservedNumbers(db, systemActor, r.id, { note: "AMC renewals cancelled" })).toEqual({ voided: [3, 4] });
    expect((await db.invoiceReservation.findUniqueOrThrow({ where: { id: r.id } })).status).toBe("CLOSED");
    const next = (await issue("EFIQ_ONE")) as { number: string };
    expect(next.number).toBe("TEST/2627/00005");
    await expect(issueReservedInvoice(deps(), systemActor, r.id, "ADMIN-AMC-0002", reservedInput, now)).rejects.toMatchObject({ code: "NO_RESERVED_NUMBER" });
    // The database refuses to reopen or repurpose a closed reserved number.
    await expect(db.reservedNumber.updateMany({ where: { reservationId: r.id, seq: 3 }, data: { state: "RESERVED", voidNote: null } })).rejects.toThrow(/SB_IMMUTABLE/);
  });

  it("database rejects an app invoice on a reserved number and a USED link to the wrong invoice", async () => {
    const r = await createReservation(db, systemActor, "TEST", { fyCode: "2627", startNo: 2, endNo: 2, purpose: "Website project invoices" }, now);
    await issue("EFIQ_ATS"); // 1
    const strayEvent = await accept("EFIQ_ATS");
    await expect(
      db.$executeRaw`
        INSERT INTO "invoice" ("id","series_id","seq","number","supplier_id","integration_id","event_id","source_transaction_id","invoice_date","issued_at","status","document_status","payment_status","currency","supply_type","place_of_supply","taxable_value","cgst_amount","sgst_amount","igst_amount","total_amount","credited_amount","customer","supplier_snapshot","branding_snapshot")
        SELECT gen_random_uuid(),"series_id",2,'TEST/2627/00002',"supplier_id","integration_id",${strayEvent}::uuid,'stray',"invoice_date","issued_at","status","document_status","payment_status","currency","supply_type","place_of_supply","taxable_value","cgst_amount","sgst_amount","igst_amount","total_amount",0,"customer","supplier_snapshot","branding_snapshot"
          FROM "invoice" WHERE "seq" = 1`,
    ).rejects.toThrow(/SB_NUMBERING/);
    const first = await db.invoice.findFirstOrThrow({ where: { seq: 1 } });
    await expect(db.reservedNumber.updateMany({ where: { reservationId: r.id }, data: { state: "USED", invoiceId: first.id } })).rejects.toThrow(/SB_NUMBERING/);
  });

  it("14. financial-year transition at 1 April 00:00 IST starts a new series at 00001", async () => {
    const lastMoment2627 = new Date("2027-03-31T18:29:59.999Z"); // 31 Mar 23:59:59.999 IST
    const first2728 = new Date("2027-03-31T18:30:00.000Z"); // 1 Apr 00:00 IST
    await issue("EFIQ_ATS", now);
    const a = (await issue("EFIQ_ONE", lastMoment2627)) as { number: string };
    const b = (await issue("EFIQ_BIOMETRIC", first2728)) as { number: string };
    const c = (await issue("EFIQ_REWARDS", first2728)) as { number: string };
    expect(a.number).toBe("TEST/2627/00002");
    expect(b.number).toBe("TEST/2728/00001");
    expect(c.number).toBe("TEST/2728/00002");
    const series = await db.invoiceSeries.findMany({ where: { documentType: "INVOICE" }, orderBy: { fyCode: "asc" } });
    expect(series.map((s) => [s.fyCode, s.prefix, s.nextNumber])).toEqual([
      ["2627", "TEST/2627/", 3],
      ["2728", "TEST/2728/", 3],
    ]);
    const inv = await db.invoice.findFirstOrThrow({ where: { number: "TEST/2728/00001" } });
    expect(inv.invoiceDate.toISOString().slice(0, 10)).toBe("2027-04-01");
  });

  it("15. counter exhaustion fails the request permanently without issuing or consuming", async () => {
    const fy = financialYearOf(now);
    await db.invoiceSeries.create({
      data: { supplierId, documentType: "INVOICE", fyCode: fy.code, fyStart: fy.start, fyEnd: fy.end, prefix: "TEST/2627/", maxNumber: 3 },
    });
    for (let i = 0; i < 3; i++) expect(await issue(APPS[i]!)).toMatchObject({ kind: "ISSUED" });
    const id = await accept("EFIQ_ATS");
    expect(await issueInvoiceForEvent(deps(), id, now)).toEqual({ kind: "FAILED", code: "SERIES_EXHAUSTED" });
    expect(await db.invoice.count()).toBe(3);
    expect((await db.invoiceSeries.findFirstOrThrow({ where: { documentType: "INVOICE" } })).nextNumber).toBe(4);
    expect((await db.integrationEvent.findUniqueOrThrow({ where: { id } })).status).toBe("FAILED");
    expect(await db.callback.count({ where: { eventName: "invoice.failed" } })).toBe(1);
  });

  it("an app bound to a second supplier cannot open a parallel counter on the same prefix", async () => {
    await issue("EFIQ_ATS"); // series TEST/2627/ belongs to the default supplier
    const other = await db.supplier.create({
      data: { legalName: "Other Entity", gstin: KA_CUSTOMER_GSTIN, stateCode: "29", addressLine1: "1 MG Road", city: "Bengaluru", state: "Karnataka", postalCode: "560001", country: "India" },
    });
    const { integration } = await createIntegration({ db, cipher, appEnv: "test", callbackPolicy: policy, rotationOverlapHours: 24 }, systemActor, {
      code: "MISBOUND_APP",
      name: "Misbound app",
      supplierId: other.id,
      callbackUrl: "https://misbound.example.com/hook",
      permissions: ["invoices:create"],
      branding: {},
    });
    apps["MISBOUND_APP"] = (integration as { id: string }).id;
    await db.integration.update({ where: { id: apps["MISBOUND_APP"] }, data: { status: "ACTIVE" } });
    const id = await accept("MISBOUND_APP");
    expect(await issueInvoiceForEvent(deps(), id, now)).toEqual({ kind: "FAILED", code: "SERIES_CONFLICT" });
    expect(await invoiceSeriesCount()).toBe(1);
    expect(await db.invoice.count()).toBe(1);
  });
});
