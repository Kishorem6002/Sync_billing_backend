-- Single administrative role: remove FINANCE from "AdminRole".
--
-- PostgreSQL cannot drop a value from an enum, so the type is replaced. Data safety:
--   * This migration refuses to run while any admin_user row still has role FINANCE.
--     It never converts, deletes or re-roles such accounts; an operator must decide
--     what to do with them first (disable/re-create as ADMIN), then re-run.
--   * ADMIN rows are cast unchanged; ids, emails, password hashes and status are untouched.
--   * Historical audit_log entries that mention FINANCE are append-only history and are
--     deliberately left as they are.
-- The guard runs before any schema change, so a refusal leaves the type and data untouched.

DO $$
DECLARE
  finance_count integer;
BEGIN
  SELECT count(*) INTO finance_count FROM "admin_user" WHERE "role"::text = 'FINANCE';
  IF finance_count > 0 THEN
    RAISE EXCEPTION 'Cannot remove AdminRole FINANCE: % admin_user row(s) still have role FINANCE. Resolve them manually before migrating.', finance_count;
  END IF;
END
$$;

ALTER TYPE "AdminRole" RENAME TO "AdminRole_old";
CREATE TYPE "AdminRole" AS ENUM ('ADMIN');
ALTER TABLE "admin_user" ALTER COLUMN "role" TYPE "AdminRole" USING ("role"::text::"AdminRole");
DROP TYPE "AdminRole_old";
