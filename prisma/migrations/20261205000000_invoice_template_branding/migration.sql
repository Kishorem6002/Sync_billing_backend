-- Invoice template: company settings, branding assets, SaaS-aware invoice lines.
-- Backward compatible: every new column is nullable or has a default, so existing suppliers and
-- issued invoice lines keep working and keep rendering (null unit/frequency/period are omitted).

CREATE TYPE "BrandingAssetKind" AS ENUM ('LOGO', 'STAMP', 'SIGNATURE');
CREATE TYPE "BillingFrequency" AS ENUM ('MONTHLY', 'QUARTERLY', 'ANNUALLY', 'ONE_TIME', 'NONE');

-- Uploaded logo / stamp / signature. Content-addressed (the storage key derives from the SHA-256)
-- and immutable: a replaced or removed image keeps its row and object, so invoices that
-- snapshotted it always re-render identically.
CREATE TABLE "branding_asset" (
  "id"            UUID NOT NULL,
  "supplier_id"   UUID NOT NULL,
  "kind"          "BrandingAssetKind" NOT NULL,
  "content_type"  TEXT NOT NULL,
  "sha256"        CHAR(64) NOT NULL,
  "storage_key"   TEXT NOT NULL,
  "byte_size"     INTEGER NOT NULL,
  "width"         INTEGER NOT NULL,
  "height"        INTEGER NOT NULL,
  "created_at"    TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_by_id" UUID,
  CONSTRAINT "branding_asset_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "branding_asset_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "branding_asset_type_chk" CHECK ("content_type" IN ('image/png', 'image/jpeg', 'image/webp')),
  CONSTRAINT "branding_asset_size_chk" CHECK ("byte_size" > 0 AND "width" > 0 AND "height" > 0),
  CONSTRAINT "branding_asset_sha_chk" CHECK ("sha256" ~ '^[0-9a-f]{64}$')
);
CREATE INDEX "branding_asset_supplier_id_idx" ON "branding_asset"("supplier_id");
CREATE TRIGGER branding_asset_no_change BEFORE UPDATE OR DELETE ON "branding_asset" FOR EACH ROW EXECUTE FUNCTION sb_forbid_change();

ALTER TABLE "supplier"
  ADD COLUMN "website"             TEXT,
  ADD COLUMN "msme_number"         TEXT,
  ADD COLUMN "bank_account_name"   TEXT,
  ADD COLUMN "bank_account_number" TEXT,
  ADD COLUMN "bank_ifsc"           TEXT,
  ADD COLUMN "bank_name"           TEXT,
  ADD COLUMN "bank_branch"         TEXT,
  ADD COLUMN "invoice_notes"       TEXT,
  ADD COLUMN "payment_terms"       TEXT,
  ADD COLUMN "payment_due_days"    INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "signatory_name"      TEXT,
  ADD COLUMN "logo_asset_id"       UUID,
  ADD COLUMN "stamp_asset_id"      UUID,
  ADD COLUMN "signature_asset_id"  UUID,
  ADD CONSTRAINT "supplier_payment_due_days_chk" CHECK ("payment_due_days" BETWEEN 0 AND 365),
  ADD CONSTRAINT "supplier_logo_asset_id_fkey" FOREIGN KEY ("logo_asset_id") REFERENCES "branding_asset"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "supplier_stamp_asset_id_fkey" FOREIGN KEY ("stamp_asset_id") REFERENCES "branding_asset"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "supplier_signature_asset_id_fkey" FOREIGN KEY ("signature_asset_id") REFERENCES "branding_asset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Line attributes for physical goods and SaaS. Quantity stays quantity_milli; a subscription's
-- length is its billing frequency, never its quantity.
ALTER TABLE "invoice_line"
  ADD COLUMN "unit"                 TEXT,
  ADD COLUMN "billing_frequency"    "BillingFrequency",
  ADD COLUMN "service_period_start" DATE,
  ADD COLUMN "service_period_end"   DATE,
  ADD CONSTRAINT "invoice_line_service_period_chk" CHECK (
    ("service_period_start" IS NULL AND "service_period_end" IS NULL)
    OR ("service_period_start" IS NOT NULL AND "service_period_end" IS NOT NULL AND "service_period_end" >= "service_period_start")
  );

-- New catalogue products default to the standard 18% rate.
ALTER TABLE "product" ALTER COLUMN "gst_rate_bp" SET DEFAULT 1800;
