-- Phase 2 numbering: minimum-width sequences up to 999999, optional range-partitioned streams.
--
-- Visible format is unchanged: <BRAND>/<FY>/<seq>, seq printed with a MINIMUM width of 5
-- ("EFIQ/2627/00042", "EFIQ/2627/99999", "EFIQ/2627/100000", "EFIQ/2627/999999").
--
--  1. The artificial 99999 ceiling (max_number < 10^pad_width) is replaced by a hard 6-digit cap
--     (max_number <= 999999). pad_width is the minimum width and is fixed at 5.
--  2. CGST Rule 46(b) 16-character limit is KEPT and now covers the longest number a series can
--     produce: char_length(prefix) + greatest(pad_width, digits(max_number)) <= 16. Every invoice
--     and credit note number is also checked directly (char_length(number) <= 16).
--  3. Streams: a (supplier, document type, FY) may own several series rows ("streams") that share
--     one visible prefix but own DISJOINT ranges [start_number, max_number]. A prefix belongs to
--     exactly one supplier. No visible stream identifier is added. Stream 0 is the default; extra
--     streams exist only when an operator pre-creates them, and the application uses them only
--     when INVOICE_MULTI_SERIES_ENABLED=true.
--  4. Inserted invoice / credit-note numbers must equal the series prefix + minimum-width seq and
--     lie inside the series range, so (series_id, seq) uniqueness implies number uniqueness.
--  5. Existing ACTIVE series are widened to 999999 (or the most the 16-character limit allows).
--     No issued number, counter or reservation is changed.
--
-- Forward-only. Rollback would require restoring the previous constraints AND would be impossible
-- once any 6-digit number has been issued; do not roll back after issuance resumes.

-- Refuse to apply over data that the new rules would reject (operator must investigate first).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "invoice_series" WHERE "pad_width" <> 5) THEN
    RAISE EXCEPTION 'SB_MIGRATION: a series has pad_width <> 5; resolve before applying 20261207000000_numbering_six_digit_streams';
  END IF;
  IF EXISTS (SELECT 1 FROM "invoice_series" WHERE "max_number" > 999999 OR "next_number" > "max_number" + 1) THEN
    RAISE EXCEPTION 'SB_MIGRATION: a series counter or maximum is outside the 6-digit range';
  END IF;
  IF EXISTS (SELECT 1 FROM "invoice_series" WHERE right("prefix", 6) <> '/' || "fy_code" || '/') THEN
    RAISE EXCEPTION 'SB_MIGRATION: a series prefix does not end with /<fy_code>/';
  END IF;
  IF EXISTS (SELECT 1 FROM "invoice" WHERE char_length("number") > 16 OR "seq" > 999999)
     OR EXISTS (SELECT 1 FROM "credit_note" WHERE char_length("number") > 16 OR "seq" > 999999) THEN
    RAISE EXCEPTION 'SB_MIGRATION: an issued document number exceeds 16 characters or 6 digits';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Series columns: stream id and range start (existing rows: stream 0, range starts at 1).
-- ---------------------------------------------------------------------------
ALTER TABLE "invoice_series"
  ADD COLUMN "stream" SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN "start_number" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "invoice_series" ALTER COLUMN "max_number" SET DEFAULT 999999;

-- ---------------------------------------------------------------------------
-- Capacity and length constraints.
-- ---------------------------------------------------------------------------
ALTER TABLE "invoice_series"
  DROP CONSTRAINT "invoice_series_max_number_chk",
  DROP CONSTRAINT "invoice_series_pad_chk",
  DROP CONSTRAINT "invoice_series_length_chk",
  DROP CONSTRAINT "invoice_series_next_number_chk";

ALTER TABLE "invoice_series"
  -- Minimum width is always 5 ("00042"); a 6th digit appears only from 100000.
  ADD CONSTRAINT "invoice_series_pad_chk" CHECK ("pad_width" = 5),
  -- Hard 6-digit ceiling: never more than 999999 under this format.
  ADD CONSTRAINT "invoice_series_max_number_chk" CHECK ("max_number" BETWEEN 1 AND 999999),
  ADD CONSTRAINT "invoice_series_stream_chk" CHECK ("stream" BETWEEN 0 AND 99),
  ADD CONSTRAINT "invoice_series_start_chk" CHECK ("start_number" >= 1 AND "start_number" <= "max_number"),
  -- The counter stays inside the range; max_number + 1 means "exhausted". It never wraps.
  ADD CONSTRAINT "invoice_series_next_number_chk" CHECK ("next_number" >= "start_number" AND "next_number" <= "max_number" + 1),
  -- CGST Rule 46(b): the LONGEST number this series can produce is at most 16 characters.
  ADD CONSTRAINT "invoice_series_length_chk" CHECK (char_length("prefix") + greatest("pad_width", char_length("max_number"::text)) <= 16),
  -- The prefix carries its financial year, so two FYs can never share a prefix.
  ADD CONSTRAINT "invoice_series_prefix_fy_chk" CHECK (right("prefix", 6) = '/' || "fy_code" || '/');

-- ---------------------------------------------------------------------------
-- Ownership and uniqueness boundaries.
-- ---------------------------------------------------------------------------
-- One row per (supplier, document type, FY, stream).
DROP INDEX "invoice_series_supplier_id_document_type_fy_code_key";
CREATE UNIQUE INDEX "invoice_series_supplier_id_document_type_fy_code_stream_key"
  ON "invoice_series"("supplier_id", "document_type", "fy_code", "stream");

-- A prefix may now be shared by several streams, but their ranges can never overlap, and a
-- prefix belongs to one supplier only. Together with the per-series (series_id, seq) unique keys
-- and the global unique "number" indexes, no two series can ever mint the same number.
DROP INDEX "invoice_series_prefix_key";
ALTER TABLE "invoice_series"
  ADD CONSTRAINT "invoice_series_prefix_range_no_overlap"
    EXCLUDE USING gist ("prefix" WITH =, int4range("start_number", "max_number", '[]') WITH &&),
  ADD CONSTRAINT "invoice_series_prefix_single_owner"
    EXCLUDE USING gist ("prefix" WITH =, "supplier_id" WITH <>);

-- ---------------------------------------------------------------------------
-- Series guard: counter forward-only, identity and range start frozen, maximum may only grow.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sb_series_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."next_number" < OLD."next_number" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: series counter cannot move backwards' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."prefix" IS DISTINCT FROM OLD."prefix" OR NEW."fy_code" IS DISTINCT FROM OLD."fy_code"
     OR NEW."supplier_id" IS DISTINCT FROM OLD."supplier_id" OR NEW."document_type" IS DISTINCT FROM OLD."document_type"
     OR NEW."pad_width" IS DISTINCT FROM OLD."pad_width" OR NEW."stream" IS DISTINCT FROM OLD."stream"
     OR NEW."start_number" IS DISTINCT FROM OLD."start_number" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: series identity cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."max_number" < OLD."max_number" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: series maximum cannot be lowered' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- Issued numbers: format, range and length checked at insert.
-- ---------------------------------------------------------------------------
ALTER TABLE "invoice"
  ADD CONSTRAINT "invoice_number_length_chk" CHECK (char_length("number") <= 16) NOT VALID,
  ADD CONSTRAINT "invoice_seq_range_chk" CHECK ("seq" BETWEEN 1 AND 999999) NOT VALID;
ALTER TABLE "invoice" VALIDATE CONSTRAINT "invoice_number_length_chk";
ALTER TABLE "invoice" VALIDATE CONSTRAINT "invoice_seq_range_chk";
ALTER TABLE "credit_note"
  ADD CONSTRAINT "credit_note_number_length_chk" CHECK (char_length("number") <= 16) NOT VALID,
  ADD CONSTRAINT "credit_note_seq_range_chk" CHECK ("seq" BETWEEN 1 AND 999999) NOT VALID;
ALTER TABLE "credit_note" VALIDATE CONSTRAINT "credit_note_number_length_chk";
ALTER TABLE "credit_note" VALIDATE CONSTRAINT "credit_note_seq_range_chk";

-- Minimum-width rendering: lpad() would TRUNCATE a 6-digit value at width 5, so it is used only
-- when the value is shorter than the width.
CREATE OR REPLACE FUNCTION sb_format_document_number(prefix text, pad_width integer, seq integer) RETURNS text AS $$
  SELECT prefix || CASE WHEN char_length(seq::text) >= pad_width THEN seq::text ELSE lpad(seq::text, pad_width, '0') END;
$$ LANGUAGE sql IMMUTABLE STRICT;

CREATE OR REPLACE FUNCTION sb_document_number_guard() RETURNS trigger AS $$
DECLARE
  s record;
BEGIN
  SELECT "prefix", "pad_width", "start_number", "max_number", "document_type" INTO s
    FROM "invoice_series" WHERE "id" = NEW."series_id";
  IF (TG_TABLE_NAME = 'invoice' AND s."document_type" <> 'INVOICE')
     OR (TG_TABLE_NAME = 'credit_note' AND s."document_type" <> 'CREDIT_NOTE') THEN
    RAISE EXCEPTION 'SB_NUMBERING: % uses a series of the wrong document type', NEW."number" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."seq" < s."start_number" OR NEW."seq" > s."max_number" THEN
    RAISE EXCEPTION 'SB_NUMBERING: sequence % is outside the series range %-%', NEW."seq", s."start_number", s."max_number"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."number" IS DISTINCT FROM sb_format_document_number(s."prefix", s."pad_width", NEW."seq") THEN
    RAISE EXCEPTION 'SB_NUMBERING: number % does not match its series and sequence', NEW."number" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_number_format_guard BEFORE INSERT ON "invoice" FOR EACH ROW EXECUTE FUNCTION sb_document_number_guard();
CREATE TRIGGER credit_note_number_format_guard BEFORE INSERT ON "credit_note" FOR EACH ROW EXECUTE FUNCTION sb_document_number_guard();

-- ---------------------------------------------------------------------------
-- Widen existing ACTIVE series: 99999 -> 999999 (or the most 16 characters allow).
-- Issued numbers, counters and reservations are untouched; the counter simply continues.
-- ---------------------------------------------------------------------------
UPDATE "invoice_series"
   SET "max_number" = least(999999::numeric, 10::numeric ^ (16 - char_length("prefix")) - 1)::integer
 WHERE "status" = 'ACTIVE'
   AND least(999999::numeric, 10::numeric ^ (16 - char_length("prefix")) - 1)::integer > "max_number";
