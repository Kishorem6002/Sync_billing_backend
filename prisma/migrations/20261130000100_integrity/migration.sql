-- Financial integrity guarantees that Prisma's schema language cannot express.
-- Additive only. Each rule below is relied upon by application code; do not drop
-- one without replacing it.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------------------
-- Series
-- ---------------------------------------------------------------------------
ALTER TABLE "invoice_series"
  ADD CONSTRAINT "invoice_series_next_number_chk" CHECK ("next_number" >= 1),
  ADD CONSTRAINT "invoice_series_max_number_chk" CHECK ("max_number" >= 1 AND "max_number" < 10 ^ "pad_width"),
  ADD CONSTRAINT "invoice_series_pad_chk" CHECK ("pad_width" BETWEEN 1 AND 10),
  -- CGST Rule 46(b): serial number at most 16 characters.
  ADD CONSTRAINT "invoice_series_length_chk" CHECK (char_length("prefix") + "pad_width" <= 16),
  ADD CONSTRAINT "invoice_series_fy_chk" CHECK ("fy_end" > "fy_start");

-- ---------------------------------------------------------------------------
-- Reservations: no overlapping ranges within a series.
-- ---------------------------------------------------------------------------
ALTER TABLE "invoice_reservation"
  ADD CONSTRAINT "invoice_reservation_range_chk" CHECK ("start_no" >= 1 AND "end_no" >= "start_no"),
  ADD CONSTRAINT "invoice_reservation_no_overlap"
    EXCLUDE USING gist ("series_id" WITH =, int4range("start_no", "end_no", '[]') WITH &&);

ALTER TABLE "reserved_number"
  ADD CONSTRAINT "reserved_number_seq_chk" CHECK ("seq" >= 1),
  ADD CONSTRAINT "reserved_number_state_chk" CHECK (
    ("state" = 'RESERVED' AND "invoice_id" IS NULL) OR
    ("state" = 'USED' AND "invoice_id" IS NOT NULL) OR
    ("state" = 'VOIDED' AND "invoice_id" IS NULL AND "void_note" IS NOT NULL)
  );

-- ---------------------------------------------------------------------------
-- Catalogue and money
-- ---------------------------------------------------------------------------
ALTER TABLE "product"
  ADD CONSTRAINT "product_rate_chk" CHECK ("gst_rate_bp" BETWEEN 0 AND 10000);

ALTER TABLE "invoice"
  ADD CONSTRAINT "invoice_seq_chk" CHECK ("seq" >= 1),
  ADD CONSTRAINT "invoice_amounts_chk" CHECK (
    "taxable_value" >= 0 AND "cgst_amount" >= 0 AND "sgst_amount" >= 0 AND "igst_amount" >= 0
    AND "total_amount" = "taxable_value" + "cgst_amount" + "sgst_amount" + "igst_amount"),
  ADD CONSTRAINT "invoice_supply_chk" CHECK (
    ("supply_type" = 'INTRA_STATE' AND "igst_amount" = 0) OR
    ("supply_type" = 'INTER_STATE' AND "cgst_amount" = 0 AND "sgst_amount" = 0)),
  ADD CONSTRAINT "invoice_credited_chk" CHECK ("credited_amount" BETWEEN 0 AND "total_amount"),
  ADD CONSTRAINT "invoice_source_chk" CHECK ("event_id" IS NOT NULL OR "admin_request_key" IS NOT NULL);

ALTER TABLE "invoice_line"
  ADD CONSTRAINT "invoice_line_amounts_chk" CHECK (
    "quantity_milli" > 0 AND "unit_price" >= 0 AND "discount" >= 0
    AND "taxable_value" >= 0 AND "gst_rate_bp" BETWEEN 0 AND 10000
    AND "total_amount" = "taxable_value" + "cgst_amount" + "sgst_amount" + "igst_amount");

ALTER TABLE "credit_note"
  ADD CONSTRAINT "credit_note_seq_chk" CHECK ("seq" >= 1),
  ADD CONSTRAINT "credit_note_amounts_chk" CHECK (
    "taxable_value" >= 0 AND "cgst_amount" >= 0 AND "sgst_amount" >= 0 AND "igst_amount" >= 0
    AND "total_amount" = "taxable_value" + "cgst_amount" + "sgst_amount" + "igst_amount"),
  ADD CONSTRAINT "credit_note_source_chk" CHECK ("event_id" IS NOT NULL OR "admin_request_key" IS NOT NULL);

ALTER TABLE "credit_note_line"
  ADD CONSTRAINT "credit_note_line_amounts_chk" CHECK (
    "taxable_value" >= 0
    AND "total_amount" = "taxable_value" + "cgst_amount" + "sgst_amount" + "igst_amount");

ALTER TABLE "integration_event"
  ADD CONSTRAINT "integration_event_key_chk" CHECK (char_length("idempotency_key") BETWEEN 8 AND 128);

-- ---------------------------------------------------------------------------
-- Immutability triggers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sb_forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'SB_IMMUTABLE: % on % is not allowed', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

-- Never deleted.
CREATE TRIGGER invoice_no_delete BEFORE DELETE ON "invoice" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER invoice_line_no_delete BEFORE DELETE ON "invoice_line" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER credit_note_no_delete BEFORE DELETE ON "credit_note" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER credit_note_line_no_delete BEFORE DELETE ON "credit_note_line" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER reserved_number_no_delete BEFORE DELETE ON "reserved_number" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER invoice_reservation_no_delete BEFORE DELETE ON "invoice_reservation" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER invoice_series_no_delete BEFORE DELETE ON "invoice_series" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();

-- Append-only audit log.
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON "audit_log" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();

-- Lines are immutable once written.
CREATE TRIGGER invoice_line_no_update BEFORE UPDATE ON "invoice_line" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();
CREATE TRIGGER credit_note_line_no_update BEFORE UPDATE ON "credit_note_line" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();

-- Invoice: identity, amounts and snapshots are frozen at issue. Only status,
-- document and credit tracking columns may change, and CANCELLED is terminal.
CREATE OR REPLACE FUNCTION sb_invoice_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."series_id" IS DISTINCT FROM OLD."series_id"
     OR NEW."seq" IS DISTINCT FROM OLD."seq"
     OR NEW."number" IS DISTINCT FROM OLD."number"
     OR NEW."supplier_id" IS DISTINCT FROM OLD."supplier_id"
     OR NEW."integration_id" IS DISTINCT FROM OLD."integration_id"
     OR NEW."event_id" IS DISTINCT FROM OLD."event_id"
     OR NEW."invoice_date" IS DISTINCT FROM OLD."invoice_date"
     OR NEW."issued_at" IS DISTINCT FROM OLD."issued_at"
     OR NEW."supply_type" IS DISTINCT FROM OLD."supply_type"
     OR NEW."place_of_supply" IS DISTINCT FROM OLD."place_of_supply"
     OR NEW."taxable_value" IS DISTINCT FROM OLD."taxable_value"
     OR NEW."cgst_amount" IS DISTINCT FROM OLD."cgst_amount"
     OR NEW."sgst_amount" IS DISTINCT FROM OLD."sgst_amount"
     OR NEW."igst_amount" IS DISTINCT FROM OLD."igst_amount"
     OR NEW."total_amount" IS DISTINCT FROM OLD."total_amount"
     OR NEW."customer" IS DISTINCT FROM OLD."customer"
     OR NEW."supplier_snapshot" IS DISTINCT FROM OLD."supplier_snapshot"
     OR NEW."branding_snapshot" IS DISTINCT FROM OLD."branding_snapshot" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: issued invoice % cannot be altered', OLD."number"
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" = 'CANCELLED' AND NEW."status" <> 'CANCELLED' THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: cancelled invoice % cannot be reinstated', OLD."number"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."credited_amount" < OLD."credited_amount" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: credited amount cannot decrease' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."pdf_sha256" IS NOT NULL AND NEW."pdf_sha256" IS DISTINCT FROM OLD."pdf_sha256" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: stored PDF of % cannot be replaced', OLD."number" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_guard BEFORE UPDATE ON "invoice" FOR EACH ROW EXECUTE FUNCTION sb_invoice_guard();

CREATE OR REPLACE FUNCTION sb_credit_note_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."series_id" IS DISTINCT FROM OLD."series_id"
     OR NEW."seq" IS DISTINCT FROM OLD."seq"
     OR NEW."number" IS DISTINCT FROM OLD."number"
     OR NEW."invoice_id" IS DISTINCT FROM OLD."invoice_id"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."note_date" IS DISTINCT FROM OLD."note_date"
     OR NEW."taxable_value" IS DISTINCT FROM OLD."taxable_value"
     OR NEW."total_amount" IS DISTINCT FROM OLD."total_amount" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: credit note % cannot be altered', OLD."number" USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."pdf_sha256" IS NOT NULL AND NEW."pdf_sha256" IS DISTINCT FROM OLD."pdf_sha256" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: stored PDF of % cannot be replaced', OLD."number" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER credit_note_guard BEFORE UPDATE ON "credit_note" FOR EACH ROW EXECUTE FUNCTION sb_credit_note_guard();

-- Series: the counter only moves forward; identity is frozen.
CREATE OR REPLACE FUNCTION sb_series_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."next_number" < OLD."next_number" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: series counter cannot move backwards' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."prefix" IS DISTINCT FROM OLD."prefix" OR NEW."fy_code" IS DISTINCT FROM OLD."fy_code"
     OR NEW."supplier_id" IS DISTINCT FROM OLD."supplier_id" OR NEW."document_type" IS DISTINCT FROM OLD."document_type"
     OR NEW."pad_width" IS DISTINCT FROM OLD."pad_width" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: series identity cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_series_guard BEFORE UPDATE ON "invoice_series" FOR EACH ROW EXECUTE FUNCTION sb_series_guard();

-- Reservation range is frozen once created.
CREATE OR REPLACE FUNCTION sb_reservation_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."start_no" IS DISTINCT FROM OLD."start_no" OR NEW."end_no" IS DISTINCT FROM OLD."end_no"
     OR NEW."series_id" IS DISTINCT FROM OLD."series_id" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: reservation range cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_reservation_guard BEFORE UPDATE ON "invoice_reservation" FOR EACH ROW EXECUTE FUNCTION sb_reservation_guard();

-- A reserved number is closed exactly once (RESERVED -> USED | VOIDED).
CREATE OR REPLACE FUNCTION sb_reserved_number_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."seq" IS DISTINCT FROM OLD."seq" OR NEW."series_id" IS DISTINCT FROM OLD."series_id"
     OR NEW."reservation_id" IS DISTINCT FROM OLD."reservation_id" THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: reserved number identity cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."state" <> 'RESERVED' THEN
    RAISE EXCEPTION 'SB_IMMUTABLE: reserved number % is already %', OLD."seq", OLD."state" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER reserved_number_guard BEFORE UPDATE ON "reserved_number" FOR EACH ROW EXECUTE FUNCTION sb_reserved_number_guard();
