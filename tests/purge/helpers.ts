import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { createPrisma, type Db } from "../../src/infrastructure/database/prisma";
import { objectKey } from "../../src/modules/pdf/pdf.service";
import type { DocumentStorage } from "../../src/modules/storage/storage.types";
import { sha256Hex } from "../../src/shared/security/hmac";
import { dbInfo } from "../admin/helpers";
import { createSeries, insertCreditNote, insertInvoice, seedSupplier } from "../numbering/helpers";

/**
 * Disposable databases on the same LOCAL server the global setup already validated (it refuses
 * non-local hosts). Names are always new (sb_purge_<random>) and only those are ever dropped.
 */
const created: string[] = [];
const clients: Db[] = [];

async function exec(url: string, sql: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}
const withDb = (db: string) => {
  const u = new URL(dbInfo!.fullUrl);
  u.pathname = `/${db}`;
  return u.toString();
};

/** A fresh database with every migration applied and, optionally, its deployment_environment row. */
export async function disposableDb(kind: "development" | "staging" | "production" | null, beforeEnvRow?: (db: Db) => Promise<void>): Promise<Db> {
  const name = `sb_purge_${randomBytes(6).toString("hex")}`;
  await exec(withDb("postgres"), `CREATE DATABASE ${name}`);
  created.push(name);
  const url = withDb(name);
  const dir = join("prisma", "migrations");
  for (const m of readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort())
    await exec(url, readFileSync(join(dir, m, "migration.sql"), "utf8"));
  const db = createPrisma(url, 10);
  clients.push(db);
  if (beforeEnvRow) await beforeEnvRow(db);
  if (kind) await db.$executeRaw`INSERT INTO "deployment_environment" ("kind") VALUES (${kind})`;
  return db;
}

export async function dropDisposableDbs() {
  await Promise.all(clients.splice(0).map((c) => c.$disconnect()));
  for (const n of created.splice(0)) await exec(withDb("postgres"), `DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => undefined);
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const brand = () => `T${Array.from(randomBytes(3), (b) => LETTERS[b % 26]).join("")}`;

export interface Fixture {
  supplierId: string;
  invoiceSeriesId: string;
  creditSeriesId: string;
  invoicePrefix: string;
  creditPrefix: string;
  nextSeq: number;
}

/** Supplier plus one invoice and one credit-note series with a fresh prefix. */
export async function fixture(db: Db, invoicePrefix = `${brand()}/2627/`): Promise<Fixture> {
  const supplierId = await seedSupplier(db);
  const creditPrefix = `${brand()}/2627/`;
  const inv = await createSeries(db, { supplierId, prefix: invoicePrefix, fyCode: "2627", nextNumber: 100 });
  const cn = await createSeries(db, { supplierId, prefix: creditPrefix, fyCode: "2627", documentType: "CREDIT_NOTE", nextNumber: 100 });
  return { supplierId, invoiceSeriesId: inv.id, creditSeriesId: cn.id, invoicePrefix, creditPrefix, nextSeq: 1 };
}

const num = (prefix: string, seq: number) => `${prefix}${String(seq).padStart(5, "0")}`;

/** An app-issued invoice with one line and `creditNotes` credit notes (each with one line). */
export async function issue(db: Db, f: Fixture, creditNotes = 0) {
  const seq = f.nextSeq++;
  const invoice = await insertInvoice(db, f.supplierId, { seriesId: f.invoiceSeriesId, seq, number: num(f.invoicePrefix, seq) });
  const line = await db.invoiceLine.create({
    data: {
      invoiceId: invoice.id,
      lineNo: 1,
      productCode: "P1",
      name: "Item",
      hsnSac: "998314",
      quantityMilli: 1000n,
      unitPrice: 10000n,
      discount: 0n,
      taxableValue: 10000n,
      gstRateBp: 1800,
      cgstAmount: 900n,
      sgstAmount: 900n,
      igstAmount: 0n,
      totalAmount: 11800n,
    },
    select: { id: true },
  });
  const notes: { id: string; number: string }[] = [];
  for (let i = 0; i < creditNotes; i++) {
    const cseq = f.nextSeq++;
    const cn = await insertCreditNote(db, invoice.id, { seriesId: f.creditSeriesId, seq: cseq, number: num(f.creditPrefix, cseq) });
    await db.creditNoteLine.create({
      data: {
        creditNoteId: cn.id,
        invoiceLineId: line.id,
        taxableValue: 100n,
        gstRateBp: 1800,
        cgstAmount: 9n,
        sgstAmount: 9n,
        igstAmount: 0n,
        totalAmount: 118n,
      },
    });
    notes.push(cn);
  }
  // No PDF yet: FAILED (a test opts into PENDING or a stored PDF explicitly).
  await db.invoice.update({ where: { id: invoice.id }, data: { documentStatus: "FAILED" } });
  await db.creditNote.updateMany({ where: { invoiceId: invoice.id }, data: { documentStatus: "FAILED" } });
  return { ...invoice, creditNotes: notes };
}

/** Marks a document GENERATED with its PDF stored under the real key rule. */
export async function storePdf(db: Db, storage: DocumentStorage, appEnv: string, kind: "invoice" | "credit_note", id: string, number: string) {
  const key = objectKey(appEnv, kind === "invoice" ? "invoices" : "credit-notes", "2627", number);
  const body = Buffer.from(`%PDF test ${number} ${randomUUID()}`);
  const sha = sha256Hex(body);
  await storage.putPdfOnce(key, body, sha);
  const data = { documentStatus: "GENERATED" as const, pdfS3Key: key, pdfSha256: sha, pdfGeneratedAt: new Date() };
  if (kind === "invoice") await db.invoice.update({ where: { id }, data });
  else await db.creditNote.update({ where: { id }, data });
  return key;
}

/** Postgres error text of a rejected promise. */
export async function rejection(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return String((e as Error)?.message ?? e);
  }
  throw new Error("expected the operation to be rejected");
}
