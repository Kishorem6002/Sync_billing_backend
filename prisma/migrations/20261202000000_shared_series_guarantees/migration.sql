-- Shared invoice series (design record v1.4): database-level guarantees that were previously
-- enforced by application code only. Additive: no column, table or existing row is changed.
--
--  1. A series prefix (e.g. 'EFIQ/2627/') belongs to exactly one series. Two series can therefore
--     never mint the same document number, and a second supplier/GST registration cannot silently
--     open a parallel 'EFIQ/2627/' counter (it fails loudly instead; a different registration needs
--     its own approved prefix).
--  2. Reserved numbers never reach applications: an app-issued invoice (event_id set) cannot take a
--     reserved sequence number, and an admin-issued invoice (no event) must take one.
--  3. Only future numbers can be reserved: a reservation (and each reserved number) must start at
--     or after the series counter, may not exceed the series maximum, and may not cover an issued number.
--  4. A reserved number marked USED points at the invoice that carries exactly that series and seq.
--
-- Rollback: DROP the four triggers and three functions below and DROP INDEX "invoice_series_prefix_key".
-- Nothing else depends on them.

-- Refuse to apply over data that already violates the new rules (operator must investigate first).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "invoice_series" GROUP BY "prefix" HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'SB_MIGRATION: two invoice series share one prefix; resolve before applying 20261202000000_shared_series_guarantees';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "invoice" i JOIN "reserved_number" r ON r."series_id" = i."series_id" AND r."seq" = i."seq"
     WHERE i."event_id" IS NOT NULL) THEN
    RAISE EXCEPTION 'SB_MIGRATION: an app-issued invoice holds a reserved number; resolve before applying';
  END IF;
END $$;

-- 1. One series per prefix.
CREATE UNIQUE INDEX "invoice_series_prefix_key" ON "invoice_series"("prefix");

-- 2. Reserved numbers are issued only from the admin portal, and only reserved numbers are.
CREATE OR REPLACE FUNCTION sb_invoice_number_source_guard() RETURNS trigger AS $$
DECLARE
  is_reserved boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM "reserved_number" r WHERE r."series_id" = NEW."series_id" AND r."seq" = NEW."seq") INTO is_reserved;
  IF NEW."event_id" IS NOT NULL AND is_reserved THEN
    RAISE EXCEPTION 'SB_NUMBERING: % is a reserved number and cannot be issued to an application', NEW."number"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."event_id" IS NULL AND NOT is_reserved THEN
    RAISE EXCEPTION 'SB_NUMBERING: admin-issued invoice % must use a reserved number', NEW."number"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_number_source_guard BEFORE INSERT ON "invoice" FOR EACH ROW EXECUTE FUNCTION sb_invoice_number_source_guard();

-- 3. Only future, unissued numbers within the series maximum can be reserved.
CREATE OR REPLACE FUNCTION sb_reservation_future_guard() RETURNS trigger AS $$
DECLARE
  s record;
BEGIN
  SELECT "next_number", "max_number" INTO s FROM "invoice_series" WHERE "id" = NEW."series_id";
  IF NEW."start_no" < s."next_number" THEN
    RAISE EXCEPTION 'SB_NUMBERING: reservation must start at or after the next number (%)', s."next_number"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."end_no" > s."max_number" THEN
    RAISE EXCEPTION 'SB_NUMBERING: reservation exceeds the series maximum (%)', s."max_number"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_reservation_future_guard BEFORE INSERT ON "invoice_reservation" FOR EACH ROW EXECUTE FUNCTION sb_reservation_future_guard();

CREATE OR REPLACE FUNCTION sb_reserved_number_insert_guard() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "invoice_reservation" v
     WHERE v."id" = NEW."reservation_id" AND v."series_id" = NEW."series_id" AND NEW."seq" BETWEEN v."start_no" AND v."end_no") THEN
    RAISE EXCEPTION 'SB_NUMBERING: reserved number % lies outside its reservation', NEW."seq" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."seq" < (SELECT "next_number" FROM "invoice_series" WHERE "id" = NEW."series_id") THEN
    RAISE EXCEPTION 'SB_NUMBERING: number % is not in the future and cannot be reserved', NEW."seq" USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM "invoice" i WHERE i."series_id" = NEW."series_id" AND i."seq" = NEW."seq") THEN
    RAISE EXCEPTION 'SB_NUMBERING: number % was already issued and cannot be reserved', NEW."seq" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER reserved_number_insert_guard BEFORE INSERT ON "reserved_number" FOR EACH ROW EXECUTE FUNCTION sb_reserved_number_insert_guard();

-- 4. USED reserved numbers point at the invoice with exactly that series and seq.
CREATE OR REPLACE FUNCTION sb_reserved_number_use_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."state" = 'USED' AND NOT EXISTS (
    SELECT 1 FROM "invoice" i WHERE i."id" = NEW."invoice_id" AND i."series_id" = NEW."series_id" AND i."seq" = NEW."seq") THEN
    RAISE EXCEPTION 'SB_NUMBERING: reserved number % can only be used by the invoice carrying it', NEW."seq"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER reserved_number_use_guard BEFORE UPDATE ON "reserved_number" FOR EACH ROW EXECUTE FUNCTION sb_reserved_number_use_guard();
