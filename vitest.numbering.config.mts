import { defineConfig } from "vitest/config";

/**
 * Focused Phase 2 numbering tests (unit + disposable-database integration). Independent of the
 * main vitest.config.mts, whose tests/setup files are not present in this tree.
 *
 *   npx vitest run --config vitest.numbering.config.mts
 *
 * DB tests create throwaway databases (sb_numbering_<random>) on a LOCAL PostgreSQL only and drop
 * them afterwards; see tests/numbering/global-setup.ts for the safety rules.
 */
export default defineConfig({
  test: {
    include: ["tests/numbering/**/*.test.ts"],
    environment: "node",
    globalSetup: ["tests/numbering/global-setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
