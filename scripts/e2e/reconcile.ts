/**
 * End-to-end reconciliation for one test run (Phase K). Every check compares PostgreSQL (the
 * source of truth) with what the load generator sent and what the callback receiver saw.
 * A run is identified by testRunId, embedded as the prefix of every source_transaction_id.
 *
 * Usable stand-alone against a test database:
 *   TEST_DATABASE_URL=... npx tsx scripts/e2e/reconcile.ts <testRunId> [documentDir]
 */
// Must stay the first import: it snapshots the shell environment before any dotenv file is loaded.
import { guardBenchmark } from "../lib/benchmark-guard";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import "../../tests/setup-env";
import { createPrisma, type Db } from "../../src/infrastructure/database/prisma";

export interface ClientSide {
  /** Unique logical requests the generator sent (excludes deliberate duplicates). */
  uniqueRequests: number;
  /** Requests answered 202 (first time) or 200 (idempotent replay). */
  accepted: number;
  /** Deliberate duplicate submissions sent. */
  duplicatesSent: number;
  /** Duplicate submissions that returned the same event_id as the original. */
  duplicatesSameEvent: number;
}
export interface ReceiverSide {
  /** callback event_id -> number of times received with a valid signature. */
  received: Map<string, number>;
  invalidSignatures: number;
}

export interface Check {
  name: string;
  ok: boolean;
  expected: unknown;
  actual: unknown;
}

export async function reconcile(db: Db, runId: string, client?: ClientSide, receiver?: ReceiverSide, documentDir?: string) {
  const like = `${runId}-%`;
  const checks: Check[] = [];
  const check = (name: string, expected: unknown, actual: unknown, ok = expected === actual) => checks.push({ name, ok, expected, actual });

  const one = async <T>(q: string, ...p: unknown[]) => ((await db.$queryRawUnsafe<T[]>(q, ...p))[0] ?? {}) as T;
  const n = (v: unknown) => Number(v ?? 0);

  const ev = await one<{ total: bigint; completed: bigint; failed: bigint; open: bigint; distinct_txn: bigint }>(
    `SELECT count(*) total,
            count(*) FILTER (WHERE status='COMPLETED') completed,
            count(*) FILTER (WHERE status='FAILED') failed,
            count(*) FILTER (WHERE status NOT IN ('COMPLETED','FAILED')) open,
            count(DISTINCT (integration_id, source_transaction_id)) distinct_txn
       FROM integration_event WHERE source_transaction_id LIKE $1`,
    like,
  );
  if (client) {
    check("1. events recorded == unique requests sent", client.uniqueRequests, n(ev.total));
    check("2. every request accepted (202/200)", client.uniqueRequests + client.duplicatesSent, client.accepted);
    check("3. duplicate submissions returned the original event_id", client.duplicatesSent, client.duplicatesSameEvent);
  }
  check("4. one event per (integration, source_transaction_id)", n(ev.total), n(ev.distinct_txn));
  check("5. no event left ACCEPTED/PROCESSING", 0, n(ev.open));
  check("6. no event FAILED", 0, n(ev.failed));

  const inv = await one<{ total: bigint; distinct_event: bigint; distinct_txn: bigint; generated: bigint; pdf_missing: bigint }>(
    `SELECT count(*) total, count(DISTINCT event_id) distinct_event,
            count(DISTINCT (integration_id, source_transaction_id)) distinct_txn,
            count(*) FILTER (WHERE document_status='GENERATED') generated,
            count(*) FILTER (WHERE document_status='GENERATED' AND (pdf_sha256 IS NULL OR pdf_s3_key IS NULL)) pdf_missing
       FROM invoice WHERE source_transaction_id LIKE $1`,
    like,
  );
  check("7. exactly one invoice per completed event", n(ev.completed), n(inv.total));
  check("8. no duplicate invoice for a source transaction", n(inv.total), n(inv.distinct_txn));
  check("9. every invoice PDF GENERATED", n(inv.total), n(inv.generated));
  check("10. generated documents have key + sha256", 0, n(inv.pdf_missing));

  // Numbering: across the whole series (the run may share it with earlier data), numbers are
  // unique and contiguous from 1 except reserved/void numbers.
  const gaps = await db.$queryRawUnsafe<{ series_id: string; issued: bigint; next_number: number; reserved: bigint }[]>(
    `SELECT s.id series_id, s.next_number,
            (SELECT count(*) FROM invoice i WHERE i.series_id = s.id) issued,
            (SELECT count(*) FROM reserved_number r WHERE r.series_id = s.id AND r.invoice_id IS NULL) reserved
       FROM invoice_series s WHERE s.document_type='INVOICE'`,
  );
  const badSeries = gaps.filter((g) => n(g.issued) + n(g.reserved) !== g.next_number - 1);
  check("11. invoice series gapless (issued + unused reserved == next_number - 1)", 0, badSeries.length);
  const dupNumbers = await one<{ c: bigint }>(`SELECT count(*) c FROM (SELECT number FROM invoice GROUP BY number HAVING count(*) > 1) d`);
  check("12. invoice numbers unique", 0, n(dupNumbers.c));

  const gst = await one<{ bad_total: bigint; bad_lines: bigint }>(
    `SELECT count(*) FILTER (WHERE i.total_amount <> i.taxable_value + i.cgst_amount + i.sgst_amount + i.igst_amount) bad_total,
            count(*) FILTER (WHERE l.taxable IS DISTINCT FROM i.taxable_value OR l.tax IS DISTINCT FROM i.cgst_amount + i.sgst_amount + i.igst_amount) bad_lines
       FROM invoice i
       LEFT JOIN (SELECT invoice_id, sum(taxable_value) taxable, sum(cgst_amount + sgst_amount + igst_amount) tax FROM invoice_line GROUP BY invoice_id) l
              ON l.invoice_id = i.id
      WHERE i.source_transaction_id LIKE $1`,
    like,
  );
  check("13. GST: total == taxable + CGST + SGST + IGST", 0, n(gst.bad_total));
  check("14. GST: header == sum of lines", 0, n(gst.bad_lines));

  const audit = await one<{ c: bigint }>(
    `SELECT count(*) c FROM audit_log a JOIN invoice i ON i.id::text = a.entity_id
      WHERE a.action='INVOICE_ISSUED' AND i.source_transaction_id LIKE $1`,
    like,
  );
  check("15. one INVOICE_ISSUED audit row per invoice", n(inv.total), n(audit.c));

  const cbAll = await db.$queryRawUnsafe<{ event_id: string; status: string; event_name: string }[]>(
    `SELECT c.event_id::text, c.status, c.event_name FROM callback c
       JOIN invoice i ON (c.payload->>'invoice_id') = i.id::text
      WHERE i.source_transaction_id LIKE $1`,
    like,
  );
  const cb = cbAll;
  const byName = (name: string) => cbAll.filter((c) => c.event_name === name).length;
  check("16. exactly one invoice.generated callback per invoice", n(inv.total), byName("invoice.generated"));
  check("17. exactly one invoice.document.generated callback per generated PDF", n(inv.generated), byName("invoice.document.generated"));
  check("17b. every callback DELIVERED", cb.length, cb.filter((c) => c.status === "DELIVERED").length);

  const outbox = await one<{ c: bigint }>(`SELECT count(*) c FROM outbox WHERE status <> 'DISPATCHED'`);
  check("18. outbox drained (no PENDING rows)", 0, n(outbox.c));

  if (receiver) {
    const missing = cb.filter((c) => !receiver.received.has(c.event_id)).length;
    const redelivered = [...receiver.received.values()].filter((v) => v > 1).length;
    check("19. receiver saw every callback event_id", 0, missing);
    check("20. no callback with an invalid signature", 0, receiver.invalidSignatures);
    checks.push({ name: "info: callbacks delivered more than once (at-least-once, deduplicate by event_id)", ok: true, expected: "any", actual: redelivered });
  }

  if (documentDir) {
    const docs = await db.$queryRawUnsafe<{ key: string; sha: string }[]>(
      `SELECT pdf_s3_key key, pdf_sha256 sha FROM invoice WHERE source_transaction_id LIKE $1 AND pdf_s3_key IS NOT NULL`,
      like,
    );
    let mismatch = 0;
    for (const d of docs) {
      const bytes = await readFile(resolve(documentDir, d.key)).catch(() => null);
      if (!bytes || createHash("sha256").update(bytes).digest("hex") !== d.sha) mismatch++;
    }
    check("21. stored PDF bytes match recorded sha256", 0, mismatch);
  }

  return { runId, ok: checks.every((c) => c.ok), checks };
}

if (require.main === module) {
  (async () => {
    const url = process.env["TEST_DATABASE_URL"];
    if (!url) throw new Error("TEST_DATABASE_URL is required");
    // Read-only, but it still connects: standalone runs must target the verified benchmark database.
    await guardBenchmark({ script: "reconcile", databaseUrl: url });
    const db = createPrisma(url, 4);
    const out = await reconcile(db, process.argv[2] ?? "", undefined, undefined, process.argv[3]);
    console.log(JSON.stringify(out, null, 2));
    await db.$disconnect();
    process.exit(out.ok ? 0 : 1);
  })().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
