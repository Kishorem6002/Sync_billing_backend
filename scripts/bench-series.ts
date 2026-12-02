/**
 * Invoice-series contention benchmark (Phase C). Measures sustainable allocation throughput and
 * series-lock behaviour for N independent series (one supplier per series) under P parallel
 * issuers, using the production issuance code path against PostgreSQL.
 *
 * Destructive: truncates the database. Runs only against a database that passes the benchmark
 * guard (scripts/lib/benchmark-guard.ts: explicit confirmation, host allowlist, exact name, marker).
 *
 *   TEST_DATABASE_URL=postgresql://.../sync_billing_test npx tsx scripts/bench-series.ts <total> <parallel> <series> [poolMax]
 *
 * Scope: database-level issuance only (event already accepted; no HTTP, Redis, PDF or callbacks).
 * Numbers measured on a developer machine do not transfer to production hardware.
 */
// Must stay the first import: it snapshots the shell environment before any dotenv file is loaded.
import { guardBenchmark } from "./lib/benchmark-guard";
import "../tests/setup-env";
import { createPrisma } from "../src/infrastructure/database/prisma";
import { classifyDbError } from "../src/infrastructure/database/transaction";
import { metrics } from "../src/infrastructure/monitoring/metrics";
import { acceptEvent } from "../src/modules/events/event.service";
import { issueInvoiceForEvent } from "../src/modules/invoices/invoice.service";
import { invoiceRequest, resetDb, seedIntegration, seedProduct } from "../tests/helpers/db";

function gstin(i: number) {
  // Valid-format sample GSTINs (state 33); the check digit is not validated on supplier rows.
  return `33AAACE${String(1000 + i).padStart(4, "0")}F1Z${String.fromCharCode(65 + (i % 26))}`;
}

async function main() {
  const url = process.env["TEST_DATABASE_URL"];
  if (!url) throw new Error("TEST_DATABASE_URL is required");
  await guardBenchmark({ script: "bench-series", databaseUrl: url });
  const total = Number(process.argv[2] ?? 5000);
  const parallel = Number(process.argv[3] ?? 16);
  const seriesCount = Number(process.argv[4] ?? 1);
  const poolMax = Number(process.argv[5] ?? parallel + 4);
  const db = createPrisma(url, poolMax);

  await resetDb(db);
  await seedProduct(db);
  const integrations: string[] = [];
  // invoice.number is globally unique but series are per supplier, and production has ONE prefix
  // (INVOICE_PREFIX). Two suppliers sharing a prefix collide on invoice_number_key, so each
  // benchmark series gets its own prefix (see production-readiness-blockers.md).
  const prefixOf = new Map<string, string>();
  for (let s = 0; s < seriesCount; s++) {
    const supplier = await db.supplier.create({
      data: { legalName: `Supplier ${s}`, gstin: gstin(s), stateCode: "33", addressLine1: "1 St", city: "Chennai", state: "Tamil Nadu", postalCode: "600001", isDefault: s === 0 },
    });
    const integ = await seedIntegration(db, `BENCH_${s}`);
    await db.integration.update({ where: { id: integ.id }, data: { supplierId: supplier.id } });
    integrations.push(integ.id);
    prefixOf.set(integ.id, seriesCount === 1 ? "TEST" : `B${s}`);
  }

  const ids: string[] = [];
  const owner = new Map<string, string>();
  const batch = 200;
  for (let i = 0; i < total; i += batch) {
    const chunk = await Promise.all(
      Array.from({ length: Math.min(batch, total - i) }, async (_, j) => {
        const p = invoiceRequest();
        const integrationId = integrations[(i + j) % seriesCount]!;
        const { eventId } = await acceptEvent(db, { integrationId, type: "INVOICE_REQUEST", idempotencyKey: `B-${p.source_transaction_id}`, sourceTransactionId: p.source_transaction_id, payload: p });
        owner.set(eventId, integrationId);
        return eventId;
      }),
    );
    ids.push(...chunk);
  }

  metrics.reset();
  const errors: Record<string, number> = {};
  const latencies: number[] = [];
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (next < ids.length) {
        const id = ids[next++]!;
        const prefix = prefixOf.get(owner.get(id)!)!;
        for (let attempt = 0; attempt < 8; attempt++) {
          const t = performance.now();
          try {
            await issueInvoiceForEvent({ db, invoicePrefix: prefix, creditNotePrefix: "TCN" }, id);
            latencies.push(performance.now() - t);
            break;
          } catch (e) {
            const c = classifyDbError(e);
            if (process.env["BENCH_DEBUG"]) console.error(c, e instanceof Error ? e.message.slice(-400) : e);
            errors[c] = (errors[c] ?? 0) + 1;
            await new Promise((r) => setTimeout(r, 50 * 2 ** attempt * (0.5 + Math.random() / 2)));
          }
        }
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;

  // Correctness: every series gapless and every event issued exactly once.
  const perSeries = await db.$queryRaw<{ series_id: string; n: number; max: number; min: number }[]>`
    SELECT "series_id", count(*)::int AS n, max("seq")::int AS max, min("seq")::int AS min FROM "invoice" GROUP BY "series_id"`;
  const issued = perSeries.reduce((a, r) => a + r.n, 0);
  const gapless = perSeries.every((r) => r.min === 1 && r.max === r.n);
  latencies.sort((a, b) => a - b);
  const pct = (q: number) => +(latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))] ?? 0).toFixed(1);
  const snap = metrics.snapshot();

  console.log(
    JSON.stringify(
      {
        total,
        parallel,
        seriesCount,
        poolMax,
        seconds: +seconds.toFixed(2),
        invoicesPerSecond: +(issued / seconds).toFixed(1),
        issued,
        gapless,
        issueLatencyMs: { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99) },
        seriesLockWaitMs: snap.histograms["series_lock_wait_ms{doc=INVOICE}"],
        seriesLockHoldMs: snap.histograms["series_lock_hold_ms{doc=INVOICE}"],
        txMs: snap.histograms["db_tx_ms{name=issue_invoice,outcome=commit}"],
        transientErrors: errors,
      },
      null,
      2,
    ),
  );
  await db.$disconnect();
  if (!gapless || issued !== total) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
