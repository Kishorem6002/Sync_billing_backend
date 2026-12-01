import { z } from "zod";
import { Prisma } from "../../generated/prisma/client";
import type { Db } from "../../infrastructure/database/prisma";
import { AppError } from "../../shared/errors/app.error";
import { formatMoney } from "../../shared/utils/money";

/**
 * Revenue summaries for the portal (ADMIN and FINANCE). Aggregates only: no customer data, no
 * integration secrets, no audit or infrastructure data.
 *
 * Figures are sums of the amounts frozen on issued documents; no tax or revenue rule is applied
 * here. Invoices are counted by invoice date whatever their later status (a cancelled invoice
 * stays an issued document and is offset by its credit note). Credit notes are reported
 * separately by credit-note date. No "net revenue" figure is derived: how credit notes offset
 * revenue for reporting is a finance decision.
 */

const isoDate = z.iso.date();

export const revenueQuery = z
  .strictObject({
    from: isoDate,
    to: isoDate,
    groupBy: z.enum(["day", "month"]).default("month"),
    integration: z.string().max(40).optional(),
  })
  .refine((q) => q.from <= q.to, { message: "from must not be after to", path: ["from"] });

export type RevenueQuery = z.infer<typeof revenueQuery>;

interface SumRow {
  period: string;
  source: string;
  count: number;
  taxable: bigint;
  cgst: bigint;
  sgst: bigint;
  igst: bigint;
  total: bigint;
}

const money = (r: Omit<SumRow, "period" | "source">) => ({
  count: r.count,
  taxable: formatMoney(r.taxable),
  cgst: formatMoney(r.cgst),
  sgst: formatMoney(r.sgst),
  igst: formatMoney(r.igst),
  total: formatMoney(r.total),
});

function addInto(acc: Omit<SumRow, "period" | "source">, r: Omit<SumRow, "period" | "source">) {
  acc.count += r.count;
  acc.taxable += r.taxable;
  acc.cgst += r.cgst;
  acc.sgst += r.sgst;
  acc.igst += r.igst;
  acc.total += r.total;
}

const zero = () => ({ count: 0, taxable: 0n, cgst: 0n, sgst: 0n, igst: 0n, total: 0n });

function summarise(rows: SumRow[]) {
  const totals = zero();
  const byPeriod = new Map<string, ReturnType<typeof zero>>();
  const bySource = new Map<string, ReturnType<typeof zero>>();
  for (const r of rows) {
    addInto(totals, r);
    addInto(byPeriod.get(r.period) ?? byPeriod.set(r.period, zero()).get(r.period)!, r);
    addInto(bySource.get(r.source) ?? bySource.set(r.source, zero()).get(r.source)!, r);
  }
  return {
    totals: money(totals),
    byPeriod: [...byPeriod.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([period, v]) => ({ period, ...money(v) })),
    bySource: [...bySource.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([source, v]) => ({ source, ...money(v) })),
  };
}

export async function revenueSummary(db: Db, q: RevenueQuery) {
  // The bucket expression is chosen from a closed set, never interpolated from input.
  const invBucket = q.groupBy === "day" ? Prisma.sql`to_char(i."invoice_date", 'YYYY-MM-DD')` : Prisma.sql`to_char(i."invoice_date", 'YYYY-MM')`;
  const cnBucket = q.groupBy === "day" ? Prisma.sql`to_char(c."note_date", 'YYYY-MM-DD')` : Prisma.sql`to_char(c."note_date", 'YYYY-MM')`;
  let integrationId: string | null = null;
  if (q.integration) {
    const integ = await db.integration.findUnique({ where: { code: q.integration }, select: { id: true } });
    if (!integ) throw new AppError("NOT_FOUND", "Integration not found");
    integrationId = integ.id;
  }
  const invFilter = integrationId ? Prisma.sql`AND i."integration_id" = ${integrationId}::uuid` : Prisma.empty;

  const [invoices, creditNotes, statuses] = await Promise.all([
    db.$queryRaw<SumRow[]>`
      SELECT ${invBucket} AS period, COALESCE(g."code", 'ADMIN') AS source, count(*)::int AS count,
             COALESCE(sum(i."taxable_value"), 0)::bigint AS taxable, COALESCE(sum(i."cgst_amount"), 0)::bigint AS cgst,
             COALESCE(sum(i."sgst_amount"), 0)::bigint AS sgst, COALESCE(sum(i."igst_amount"), 0)::bigint AS igst,
             COALESCE(sum(i."total_amount"), 0)::bigint AS total
        FROM "invoice" i LEFT JOIN "integration" g ON g."id" = i."integration_id"
       WHERE i."invoice_date" BETWEEN ${q.from}::date AND ${q.to}::date ${invFilter}
       GROUP BY 1, 2`,
    db.$queryRaw<SumRow[]>`
      SELECT ${cnBucket} AS period, COALESCE(g."code", 'ADMIN') AS source, count(*)::int AS count,
             COALESCE(sum(c."taxable_value"), 0)::bigint AS taxable, COALESCE(sum(c."cgst_amount"), 0)::bigint AS cgst,
             COALESCE(sum(c."sgst_amount"), 0)::bigint AS sgst, COALESCE(sum(c."igst_amount"), 0)::bigint AS igst,
             COALESCE(sum(c."total_amount"), 0)::bigint AS total
        FROM "credit_note" c JOIN "invoice" i ON i."id" = c."invoice_id" LEFT JOIN "integration" g ON g."id" = i."integration_id"
       WHERE c."note_date" BETWEEN ${q.from}::date AND ${q.to}::date ${invFilter}
       GROUP BY 1, 2`,
    db.$queryRaw<{ status: string; payment_status: string; count: number }[]>`
      SELECT i."status"::text AS status, i."payment_status"::text AS payment_status, count(*)::int AS count
        FROM "invoice" i
       WHERE i."invoice_date" BETWEEN ${q.from}::date AND ${q.to}::date ${invFilter}
       GROUP BY 1, 2`,
  ]);

  return {
    from: q.from,
    to: q.to,
    groupBy: q.groupBy,
    integration: q.integration ?? null,
    currency: "INR",
    invoices: summarise(invoices),
    creditNotes: summarise(creditNotes),
    invoiceStatusCounts: statuses.map((s) => ({ status: s.status, paymentStatus: s.payment_status, count: s.count })),
  };
}
