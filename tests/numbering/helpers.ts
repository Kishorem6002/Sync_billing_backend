import { randomBytes, randomUUID } from "node:crypto";
import { inject } from "vitest";
import { createPrisma, type Db } from "../../src/infrastructure/database/prisma";
import type { Tx } from "../../src/infrastructure/database/transaction";
import type { AllocatedNumber } from "../../src/modules/invoice-series/number-allocator.service";

export const dbInfo = inject("numberingDb");
export const dbSkipReason = inject("numberingDbSkipReason");
export const hasDb = dbInfo !== null;

const clients: Db[] = [];
/** A separate client (its own connection pool), i.e. what a separate API/worker process would have. */
export function client(url = dbInfo!.fullUrl, poolMax = 10): Db {
  const c = createPrisma(url, poolMax);
  clients.push(c);
  return c;
}
export async function closeClients() {
  await Promise.all(clients.splice(0).map((c) => c.$disconnect()));
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const rand = (alphabet: string, n: number) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join("");

/** A fresh 4-character brand per test, so every test owns its own prefixes. */
export const uniqueBrand = () => `Q${rand(LETTERS, 3)}`;

export async function seedSupplier(db: Db | Tx): Promise<string> {
  const s = await db.supplier.create({
    data: {
      legalName: "Numbering Test Supplier",
      gstin: `33${rand(LETTERS, 5)}${rand("0123456789", 4)}F1Z${rand(LETTERS, 1)}`,
      stateCode: "33",
      addressLine1: "1 Test Street",
      city: "Chennai",
      state: "Tamil Nadu",
      postalCode: "600001",
    },
    select: { id: true },
  });
  return s.id;
}

/** Minimal invoice row for an allocated number (app-issued unless eventId is null). */
export function insertInvoice(
  tx: Db | Tx,
  supplierId: string,
  alloc: Pick<AllocatedNumber, "seriesId" | "seq" | "number">,
  eventId: string | null = randomUUID(),
) {
  return tx.invoice.create({
    data: {
      seriesId: alloc.seriesId,
      seq: alloc.seq,
      number: alloc.number,
      supplierId,
      eventId,
      // Admin-issued rows (no event) carry an idempotency key instead (invoice_source_chk).
      adminRequestKey: eventId === null ? `admin-${randomUUID()}` : null,
      invoiceDate: new Date("2026-12-02"),
      paymentStatus: "PAID",
      supplyType: "INTRA_STATE",
      placeOfSupply: "33",
      taxableValue: 10000n,
      cgstAmount: 900n,
      sgstAmount: 900n,
      igstAmount: 0n,
      totalAmount: 11800n,
      customer: { name: "Test Customer" },
      supplierSnapshot: { legalName: "Numbering Test Supplier" },
      brandingSnapshot: {},
    },
    select: { id: true, number: true, seq: true },
  });
}

export function insertCreditNote(tx: Db | Tx, invoiceId: string, alloc: Pick<AllocatedNumber, "seriesId" | "seq" | "number">) {
  return tx.creditNote.create({
    data: {
      seriesId: alloc.seriesId,
      seq: alloc.seq,
      number: alloc.number,
      invoiceId,
      eventId: randomUUID(),
      kind: "PARTIAL",
      reason: "numbering test",
      noteDate: new Date("2026-12-02"),
      taxableValue: 100n,
      cgstAmount: 9n,
      sgstAmount: 9n,
      igstAmount: 0n,
      totalAmount: 118n,
    },
    select: { id: true, number: true },
  });
}

/** Creates a series row directly (operator configuration), bypassing the allocator. */
export async function createSeries(
  db: Db | Tx,
  v: {
    supplierId: string;
    prefix: string;
    fyCode: string;
    stream?: number;
    startNumber?: number;
    nextNumber?: number;
    maxNumber?: number;
    documentType?: "INVOICE" | "CREDIT_NOTE";
  },
) {
  const start = 2000 + Number(v.fyCode.slice(0, 2));
  return db.invoiceSeries.create({
    data: {
      supplierId: v.supplierId,
      documentType: v.documentType ?? "INVOICE",
      fyCode: v.fyCode,
      fyStart: new Date(`${start}-04-01`),
      fyEnd: new Date(`${start + 1}-03-31`),
      prefix: v.prefix,
      stream: v.stream ?? 0,
      padWidth: 5,
      startNumber: v.startNumber ?? 1,
      nextNumber: v.nextNumber ?? v.startNumber ?? 1,
      maxNumber: v.maxNumber ?? 999_999,
    },
  });
}

/** Postgres error text of a rejected promise (Prisma wraps driver errors). */
export async function rejection(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return String((e as Error)?.message ?? e);
  }
  throw new Error("expected the operation to be rejected");
}
