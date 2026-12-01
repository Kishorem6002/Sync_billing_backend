/**
 * Child process for tests/concurrency/shared-series.concurrency.test.ts (not a test file).
 *
 * Simulates an invoice worker that crashes in the middle of issuing: as its own OS process (own
 * Node runtime and PostgreSQL connection) it opens the issuing transaction, locks the shared
 * series row, takes the next number and advances the counter, prints "LOCKED <seq>" and then
 * waits forever without committing. The test kills the process; PostgreSQL must roll the
 * transaction back so the number is not consumed.
 */
import { createPrisma } from "../../src/infrastructure/database/prisma";
import { withTransaction } from "../../src/infrastructure/database/transaction";
import { allocateNumber } from "../../src/modules/invoice-series/number-allocator.service";
import { financialYearOf } from "../../src/shared/utils/time";

async function main() {
  const url = process.env["TEST_DATABASE_URL"];
  const supplierId = process.env["SUPPLIER_ID"];
  if (!url || !supplierId || !/test/i.test(new URL(url).pathname)) throw new Error("SUPPLIER_ID and a test TEST_DATABASE_URL are required");
  const db = createPrisma(url, 1);
  await withTransaction(
    db,
    async (tx) => {
      const alloc = await allocateNumber(tx, supplierId, "INVOICE", financialYearOf(new Date("2026-12-01T06:00:00Z")), "TEST");
      process.stdout.write(`LOCKED ${alloc.seq}\n`);
      await new Promise(() => undefined); // never commits
    },
    { timeoutMs: 120_000, name: "crash_child" },
  );
}

main().catch((e) => {
  process.stderr.write(`${String(e)}\n`);
  process.exit(1);
});
