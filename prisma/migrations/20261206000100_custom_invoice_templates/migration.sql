-- Custom personal invoice templates per supplier. Built-in templates (including 'classic',
-- registered as Default Template) stay immutable; users can create, customize, rename,
-- duplicate, delete, and set any personal design as their default without losing historical
-- snapshots (issued invoices still freeze the resolved DesignOptions at issue).

CREATE TABLE "custom_invoice_template" (
  "id"            UUID NOT NULL,
  "supplier_id"   UUID NOT NULL,
  "name"          TEXT NOT NULL,
  "base_key"      TEXT NOT NULL,
  "options"       JSONB NOT NULL,
  "created_at"    TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"    TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_by_id" UUID,
  "updated_by_id" UUID,
  CONSTRAINT "custom_invoice_template_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "custom_invoice_template_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "custom_invoice_template_base_key_chk" CHECK ("base_key" IN ('classic', 'modern', 'corporate', 'elegant', 'bold')),
  CONSTRAINT "custom_invoice_template_name_chk" CHECK (char_length(trim("name")) BETWEEN 1 AND 100),
  CONSTRAINT "custom_invoice_template_options_chk" CHECK (jsonb_typeof("options") = 'object' AND pg_column_size("options") < 16384)
);
CREATE INDEX "custom_invoice_template_supplier_id_idx" ON "custom_invoice_template"("supplier_id");

ALTER TABLE "supplier"
  ADD COLUMN "default_custom_template_id" UUID,
  ADD CONSTRAINT "supplier_default_custom_template_id_fkey" FOREIGN KEY ("default_custom_template_id") REFERENCES "custom_invoice_template"("id") ON DELETE SET NULL ON UPDATE CASCADE;
