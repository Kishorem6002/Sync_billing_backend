/**
 * Numbering load benchmark (PRD target: 200 invoices / minute sustained, peak 2,000).
 * Destructive: truncates the database. Runs only against a database that passes the benchmark
 * guard (scripts/lib/benchmark-guard.ts: explicit confirmation, host allowlist, exact name, marker).
 *
 *   TEST_DATABASE_URL=postgresql://.../sync_billing_test npm run bench:numbering -- 2000 16
 *   (args: total invoices, parallel workers)
 * Run `npm test` once first (or `npx prisma migrate deploy`) so the schema exists.
 */
// Must stay the first import: it snapshots the shell environment before any dotenv file is loaded.
import { guardBenchmark } from "./lib/benchmark-guard";
import "../tests/setup-env";
import { createPrisma } from "../src/infrastructure/database/prisma";
import { acceptEvent } from "../src/modules/events/event.service";
import { issueInvoiceForEvent } from "../src/modules/invoices/invoice.service";
import { invoiceRequest, resetDb, seedIntegration, seedProduct, seedSupplier } from "../tests/helpers/db";

async function main() {
  const url = process.env["TEST_DATABASE_URL"];
  if (!url) throw new Error("TEST_DATABASE_URL is required");
  await guardBenchmark({ script: "bench-numbering", databaseUrl: url });
  const total = Number(process.argv[2] ?? 2000);
  const parallel = Number(process.argv[3] ?? 16);
  const db = createPrisma(url, parallel + 4);

  await resetDb(db);
  await seedSupplier(db);
  await seedProduct(db);
  const { id: integrationId } = await seedIntegration(db);

  const ids: string[] = [];
  for (let i = 0; i < total; i++) {
    const p = invoiceRequest();
    ids.push(
      (
        await acceptEvent(db, {
          integrationId,
          type: "INVOICE_REQUEST",
          idempotencyKey: `B-${p.source_transaction_id}`,
          sourceTransactionId: p.source_transaction_id,
          payload: p,
        })
      ).eventId,
    );
  }

  const latencies: number[] = [];
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (next < ids.length) {
        const id = ids[next++]!;
        const t = performance.now();
        await issueInvoiceForEvent({ db, invoicePrefix: "TEST", creditNotePrefix: "TCN" }, id);
        latencies.push(performance.now() - t);
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;

  const seqs = (await db.invoice.findMany({ select: { seq: true }, orderBy: { seq: "asc" } })).map((r) => r.seq);
  const gapless = seqs.length === total && seqs.every((s, i) => s === i + 1);
  latencies.sort((a, b) => a - b);
  const pct = (q: number) => latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))]!.toFixed(1);

  console.log(
    JSON.stringify(
      {
        total,
        parallel,
        seconds: +seconds.toFixed(2),
        perMinute: Math.round((total / seconds) * 60),
        p50ms: pct(0.5),
        p95ms: pct(0.95),
        p99ms: pct(0.99),
        gapless,
      },
      null,
      2,
    ),
  );
  await db.$disconnect();
  if (!gapless) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
