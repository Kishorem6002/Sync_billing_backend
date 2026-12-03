-- Test-invoice purge (development and staging only). See docs/architecture/TEST_INVOICE_PURGE.md.
--
--  1. deployment_environment: one immutable, operator-written row naming the deployment
--     (production | staging | development). Missing => treated as production (fail closed).
--  2. invoice.is_test / credit_note.is_test: set ONLY by BEFORE INSERT triggers from that row
--     (any application-supplied value is overwritten) and immutable afterwards. Production rows,
--     rows with an EFIQ prefix, and every row that existed before this migration are FALSE.
--     No backfill.
--  3. test_invoice_purge: retained operation state. Storage is deleted first; database rows only
--     after storage_confirmed_at is set. While a purge is pending the invoice's document set is
--     frozen (no new credit notes, no PDF state changes).
--  4. The existing *_no_delete triggers keep their names and still reject every DELETE, except a
--     delete of an is_test row in a non-production deployment, inside a transaction that names
--     exactly that invoice in sb.test_purge_invoice, after storage deletion was confirmed.
--     audit_log, invoice_series, invoice_reservation, reserved_number and branding_asset are
--     not touched. Series counters are never changed; purged numbers can never be inserted again.

BEGIN;

-- 1. Deployment environment --------------------------------------------------------------------
CREATE TABLE "deployment_environment" (
  "singleton"   BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK ("singleton"),
  "kind"        TEXT NOT NULL CHECK ("kind" IN ('production', 'staging', 'development')),
  "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);
CREATE TRIGGER deployment_environment_no_change BEFORE UPDATE OR DELETE ON "deployment_environment"
  FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER deployment_environment_no_truncate BEFORE TRUNCATE ON "deployment_environment"
  FOR EACH STATEMENT EXECUTE FUNCTION sb_forbid_change();

-- 'development' or 'staging' only when exactly one valid row says so; otherwise NULL (= not allowed).
CREATE OR REPLACE FUNCTION sb_test_deployment() RETURNS text AS $$
  SELECT CASE WHEN count(*) = 1 AND min("kind") IN ('development', 'staging') THEN min("kind") END
  FROM "deployment_environment";
$$ LANGUAGE sql STABLE;

-- 2. Database-controlled test flags -------------------------------------------------------------
ALTER TABLE "invoice" ADD COLUMN "is_test" BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE "credit_note" ADD COLUMN "is_test" BOOLEAN NOT NULL DEFAULT FALSE;

CREATE OR REPLACE FUNCTION sb_invoice_set_is_test() RETURNS trigger AS $$
DECLARE
  series_prefix text;
BEGIN
  SELECT s."prefix" INTO series_prefix FROM "invoice_series" s WHERE s."id" = NEW."series_id";
  NEW."is_test" := sb_test_deployment() IS NOT NULL
                   AND series_prefix IS NOT NULL
                   AND upper(left(series_prefix, 4)) <> 'EFIQ';
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- "zz_" sorts after every other BEFORE INSERT trigger, so nothing can change the value afterwards.
CREATE TRIGGER invoice_zz_set_is_test BEFORE INSERT ON "invoice" FOR EACH ROW EXECUTE FUNCTION sb_invoice_set_is_test();

CREATE OR REPLACE FUNCTION sb_credit_note_set_is_test() RETURNS trigger AS $$
BEGIN
  NEW."is_test" := sb_test_deployment() IS NOT NULL
                   AND COALESCE((SELECT i."is_test" FROM "invoice" i WHERE i."id" = NEW."invoice_id"), FALSE);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER credit_note_zz_set_is_test BEFORE INSERT ON "credit_note" FOR EACH ROW EXECUTE FUNCTION sb_credit_note_set_is_test();

CREATE OR REPLACE FUNCTION sb_is_test_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW."is_test" IS DISTINCT FROM OLD."is_test" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: is_test on % cannot change', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_is_test_immutable BEFORE UPDATE OF "is_test" ON "invoice" FOR EACH ROW EXECUTE FUNCTION sb_is_test_immutable();
CREATE TRIGGER credit_note_is_test_immutable BEFORE UPDATE OF "is_test" ON "credit_note" FOR EACH ROW EXECUTE FUNCTION sb_is_test_immutable();

-- 3. Purge operation state ----------------------------------------------------------------------
CREATE TABLE "test_invoice_purge" (
  "id"                   UUID PRIMARY KEY,
  "invoice_id"           UUID NOT NULL UNIQUE,
  "invoice_number"       TEXT NOT NULL,
  -- Invoice and credit-note numbers covered by this purge (never insertable again).
  "document_numbers"     TEXT[] NOT NULL,
  -- Storage keys to delete, derived server side from the documents (never from a request).
  "object_keys"          TEXT[] NOT NULL,
  "status"               TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING', 'COMPLETED')),
  "storage_confirmed_at" TIMESTAMPTZ(3),
  "attempts"             INTEGER NOT NULL DEFAULT 0,
  "last_error"           TEXT,
  "requested_by_id"      UUID NOT NULL,
  "created_at"           TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at"           TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "completed_at"         TIMESTAMPTZ(3),
  CONSTRAINT "test_invoice_purge_completed_chk" CHECK ("status" <> 'COMPLETED' OR ("storage_confirmed_at" IS NOT NULL AND "completed_at" IS NOT NULL))
);
CREATE INDEX "test_invoice_purge_numbers_idx" ON "test_invoice_purge" USING GIN ("document_numbers");
CREATE TRIGGER test_invoice_purge_no_delete BEFORE DELETE ON "test_invoice_purge" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER test_invoice_purge_no_truncate BEFORE TRUNCATE ON "test_invoice_purge" FOR EACH STATEMENT EXECUTE FUNCTION sb_forbid_change();

-- A purge can only be opened for an existing test invoice in a non-production deployment.
CREATE OR REPLACE FUNCTION sb_test_invoice_purge_insert_guard() RETURNS trigger AS $$
BEGIN
  IF sb_test_deployment() IS NULL THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: test purge is not available in this deployment' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "invoice" i WHERE i."id" = NEW."invoice_id" AND i."is_test") THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: invoice % is not a test invoice', NEW."invoice_id" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" <> 'PENDING' OR NEW."storage_confirmed_at" IS NOT NULL THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: a purge starts PENDING' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER test_invoice_purge_insert_guard BEFORE INSERT ON "test_invoice_purge" FOR EACH ROW EXECUTE FUNCTION sb_test_invoice_purge_insert_guard();

-- Identity and scope are frozen; COMPLETED is terminal; confirmation cannot be withdrawn.
CREATE OR REPLACE FUNCTION sb_test_invoice_purge_update_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."invoice_id" IS DISTINCT FROM OLD."invoice_id"
     OR NEW."invoice_number" IS DISTINCT FROM OLD."invoice_number"
     OR NEW."document_numbers" IS DISTINCT FROM OLD."document_numbers"
     OR NEW."object_keys" IS DISTINCT FROM OLD."object_keys"
     OR NEW."requested_by_id" IS DISTINCT FROM OLD."requested_by_id"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: purge scope cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" = 'COMPLETED' THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: completed purge cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."storage_confirmed_at" IS NOT NULL AND NEW."storage_confirmed_at" IS DISTINCT FROM OLD."storage_confirmed_at" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: storage confirmation cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" = 'COMPLETED' AND EXISTS (SELECT 1 FROM "invoice" i WHERE i."id" = NEW."invoice_id") THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: purge cannot complete while the invoice exists' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER test_invoice_purge_update_guard BEFORE UPDATE ON "test_invoice_purge" FOR EACH ROW EXECUTE FUNCTION sb_test_invoice_purge_update_guard();

-- While a purge is pending, the invoice's documents are frozen so nothing new reaches storage.
CREATE OR REPLACE FUNCTION sb_purge_freeze_guard() RETURNS trigger AS $$
DECLARE
  inv uuid;
BEGIN
  IF TG_TABLE_NAME = 'invoice' THEN inv := NEW."id"; ELSE inv := NEW."invoice_id"; END IF;
  IF EXISTS (SELECT 1 FROM "test_invoice_purge" p WHERE p."invoice_id" = inv AND p."status" = 'PENDING') THEN
    RAISE EXCEPTION 'SB_PURGE_PENDING: invoice % is being purged', inv USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_purge_freeze BEFORE UPDATE OF "document_status", "pdf_s3_key", "pdf_sha256" ON "invoice"
  FOR EACH ROW EXECUTE FUNCTION sb_purge_freeze_guard();
CREATE TRIGGER credit_note_purge_freeze BEFORE INSERT OR UPDATE OF "document_status", "pdf_s3_key", "pdf_sha256" ON "credit_note"
  FOR EACH ROW EXECUTE FUNCTION sb_purge_freeze_guard();

-- Purged numbers are never issued again (counters already only move forward; this is the backstop).
CREATE OR REPLACE FUNCTION sb_purged_number_guard() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "test_invoice_purge" p WHERE p."document_numbers" @> ARRAY[NEW."number"]::text[]) THEN
    RAISE EXCEPTION 'SB_NUMBERING: % was purged and cannot be reused', NEW."number" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_purged_number_guard BEFORE INSERT ON "invoice" FOR EACH ROW EXECUTE FUNCTION sb_purged_number_guard();
CREATE TRIGGER credit_note_purged_number_guard BEFORE INSERT ON "credit_note" FOR EACH ROW EXECUTE FUNCTION sb_purged_number_guard();

-- 4. Narrowed no-delete triggers (same names; still reject everything else) ---------------------
CREATE OR REPLACE FUNCTION sb_forbid_delete_unless_test_purge() RETURNS trigger AS $$
DECLARE
  inv uuid;
  row_is_test boolean;
BEGIN
  IF TG_TABLE_NAME = 'invoice' THEN
    inv := OLD."id"; row_is_test := OLD."is_test";
  ELSIF TG_TABLE_NAME = 'credit_note' THEN
    inv := OLD."invoice_id"; row_is_test := OLD."is_test";
  ELSIF TG_TABLE_NAME = 'invoice_line' THEN
    inv := OLD."invoice_id";
    SELECT i."is_test" INTO row_is_test FROM "invoice" i WHERE i."id" = inv;
  ELSIF TG_TABLE_NAME = 'credit_note_line' THEN
    SELECT c."invoice_id", c."is_test" INTO inv, row_is_test FROM "credit_note" c WHERE c."id" = OLD."credit_note_id";
  END IF;

  IF sb_test_deployment() IS NOT NULL
     AND COALESCE(row_is_test, FALSE)
     AND inv IS NOT NULL
     AND current_setting('sb.test_purge_invoice', TRUE) = inv::text
     AND EXISTS (SELECT 1 FROM "test_invoice_purge" p
                 WHERE p."invoice_id" = inv AND p."status" = 'PENDING' AND p."storage_confirmed_at" IS NOT NULL) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'SB_IMMUTABLE: % on % is not allowed', TG_OP, TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER "invoice_no_delete" ON "invoice";
CREATE TRIGGER "invoice_no_delete" BEFORE DELETE ON "invoice" FOR EACH ROW EXECUTE FUNCTION sb_forbid_delete_unless_test_purge();
DROP TRIGGER "invoice_line_no_delete" ON "invoice_line";
CREATE TRIGGER "invoice_line_no_delete" BEFORE DELETE ON "invoice_line" FOR EACH ROW EXECUTE FUNCTION sb_forbid_delete_unless_test_purge();
DROP TRIGGER "credit_note_no_delete" ON "credit_note";
CREATE TRIGGER "credit_note_no_delete" BEFORE DELETE ON "credit_note" FOR EACH ROW EXECUTE FUNCTION sb_forbid_delete_unless_test_purge();
DROP TRIGGER "credit_note_line_no_delete" ON "credit_note_line";
CREATE TRIGGER "credit_note_line_no_delete" BEFORE DELETE ON "credit_note_line" FOR EACH ROW EXECUTE FUNCTION sb_forbid_delete_unless_test_purge();

-- TRUNCATE never fires row triggers: block it on the four tables outright.
CREATE TRIGGER invoice_no_truncate BEFORE TRUNCATE ON "invoice" FOR EACH STATEMENT EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER invoice_line_no_truncate BEFORE TRUNCATE ON "invoice_line" FOR EACH STATEMENT EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER credit_note_no_truncate BEFORE TRUNCATE ON "credit_note" FOR EACH STATEMENT EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER credit_note_line_no_truncate BEFORE TRUNCATE ON "credit_note_line" FOR EACH STATEMENT EXECUTE FUNCTION sb_forbid_change();

COMMIT;
