-- Registering an app no longer requires a supplier. integration.supplier_id becomes nullable;
-- invoices for an app without a supplier use the default supplier at issue time.
-- Existing rows keep their supplier. Every invoice still records its own supplier_id (NOT NULL).
ALTER TABLE "integration" ALTER COLUMN "supplier_id" DROP NOT NULL;
