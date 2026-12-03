import type { Prisma } from "../../generated/prisma/client";
import type { Db } from "../../infrastructure/database/prisma";
import type { Tx } from "../../infrastructure/database/transaction";
import type { ProductRate } from "./invoice.types";

export interface LockedEvent {
  id: string;
  integration_id: string;
  type: "INVOICE_REQUEST" | "CREDIT_NOTE_REQUEST";
  status: "ACCEPTED" | "PROCESSING" | "COMPLETED" | "FAILED";
  payload: unknown;
  source_transaction_id: string;
  /** X-Request-ID of the HTTP request that submitted the event (audit correlation). */
  request_id: string | null;
}

/** Row lock on the event: concurrent deliveries of the same job serialise here. */
export async function lockEvent(tx: Tx, eventId: string): Promise<LockedEvent | undefined> {
  const rows = await tx.$queryRaw<LockedEvent[]>`
    SELECT "id", "integration_id", "type", "status", "payload", "source_transaction_id", "request_id"
      FROM "integration_event" WHERE "id" = ${eventId}::uuid FOR UPDATE`;
  return rows[0];
}

export async function loadProducts(tx: Tx, codes: string[]): Promise<Map<string, ProductRate>> {
  const rows = await tx.product.findMany({
    where: { code: { in: [...new Set(codes)] } },
    select: { code: true, hsnSac: true, gstRateBp: true, isActive: true },
  });
  return new Map(rows.map((p) => [p.code, p]));
}

export async function lockInvoice(tx: Tx, invoiceId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "invoice" WHERE "id" = ${invoiceId}::uuid FOR UPDATE`;
  if (!rows[0]) return null;
  return tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lines: { orderBy: { lineNo: "asc" } } } });
}

export const invoiceListSelect = {
  id: true,
  number: true,
  isTest: true,
  invoiceDate: true,
  issuedAt: true,
  status: true,
  documentStatus: true,
  paymentStatus: true,
  totalAmount: true,
  creditedAmount: true,
  sourceTransactionId: true,
  integration: { select: { code: true } },
  customer: true,
} satisfies Prisma.InvoiceSelect;

export function listInvoices(db: Db, where: Prisma.InvoiceWhereInput, take: number) {
  return db.invoice.findMany({ where, orderBy: [{ issuedAt: "desc" }, { id: "desc" }], take, select: invoiceListSelect });
}

export function getInvoiceDetail(db: Db, id: string) {
  return db.invoice.findUnique({
    where: { id },
    include: {
      lines: { orderBy: { lineNo: "asc" } },
      creditNotes: { orderBy: { issuedAt: "asc" }, include: { lines: true } },
      integration: { select: { code: true, name: true } },
    },
  });
}
