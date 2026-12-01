-- Two portal roles: ADMIN and FINANCE (reverses 20261201000000_admin_role_single by requirement
-- "Two-Role Authentication and Authorization"). Additive only: existing ADMIN rows are untouched.
-- The new label is not used in this migration, so ADD VALUE is safe inside a transaction.
ALTER TYPE "AdminRole" ADD VALUE IF NOT EXISTS 'FINANCE';

-- Changing a user's role revokes all of their refresh-token families.
ALTER TYPE "AdminTokenRevocationReason" ADD VALUE IF NOT EXISTS 'ROLE_CHANGED';

-- Date-range filters and revenue analytics aggregate by document date.
CREATE INDEX IF NOT EXISTS "invoice_invoice_date_idx" ON "invoice" ("invoice_date");
CREATE INDEX IF NOT EXISTS "credit_note_note_date_idx" ON "credit_note" ("note_date");
