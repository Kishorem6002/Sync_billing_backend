import { defineConfig } from "vitest/config";

/**
 * Focused administrator-setup and integration-status tests (disposable-database integration).
 * Independent of the main vitest.config.mts, whose tests/setup files are not present in this tree.
 *
 *   npx vitest run --config vitest.admin.config.mts
 *
 * Reuses tests/numbering/global-setup.ts: it creates throwaway databases (sb_numbering_<random>)
 * on a LOCAL PostgreSQL only, applies every migration, and drops them afterwards. When no local
 * server is configured or reachable the DB tests are skipped and reported as NOT executed.
 */
export default defineConfig({
  test: {
    include: ["tests/admin/**/*.test.ts", "tests/integrations/**/*.test.ts", "tests/purge/**/*.test.ts"],
    environment: "node",
    globalSetup: ["tests/numbering/global-setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
