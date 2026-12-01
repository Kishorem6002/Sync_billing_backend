-- Invoice designs: each supplier picks a default template and may save one customisation per
-- template. These are live settings (mutable); issued invoices are unaffected because the
-- resolved design is frozen into invoice.supplier_snapshot at issue.
-- Backward compatible: existing suppliers default to 'classic', which renders like the
-- previous fixed template; invoices without a design in their snapshot also render as Classic.

ALTER TABLE "supplier"
  ADD COLUMN "invoice_template_key" TEXT NOT NULL DEFAULT 'classic',
  ADD CONSTRAINT "supplier_invoice_template_key_chk" CHECK ("invoice_template_key" IN ('classic', 'modern', 'corporate', 'elegant', 'bold'));

CREATE TABLE "invoice_template_config" (
  "supplier_id"   UUID NOT NULL,
  "template_key"  TEXT NOT NULL,
  "options"       JSONB NOT NULL,
  "updated_at"    TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_by_id" UUID,
  CONSTRAINT "invoice_template_config_pkey" PRIMARY KEY ("supplier_id", "template_key"),
  CONSTRAINT "invoice_template_config_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "invoice_template_config_key_chk" CHECK ("template_key" IN ('classic', 'modern', 'corporate', 'elegant', 'bold')),
  CONSTRAINT "invoice_template_config_options_chk" CHECK (jsonb_typeof("options") = 'object' AND pg_column_size("options") < 16384)
);
