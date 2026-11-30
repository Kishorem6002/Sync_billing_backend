-- Admin portal JWT authentication: refresh-token persistence (additive only).
--
-- One row per issued refresh JWT (id = the token's jti). Only a SHA-256 hash of the token is
-- stored, never the JWT itself. Rows sharing family_id are one login; rotation revokes the old
-- row (reason ROTATED) and links it to its replacement via replaced_by_id, which is what makes
-- refresh-token reuse detectable. Expired rows are purged by the worker's hourly sweep.
-- No existing table or data is changed.

-- CreateEnum
CREATE TYPE "AdminTokenRevocationReason" AS ENUM ('ROTATED', 'LOGOUT', 'REUSE_DETECTED', 'PASSWORD_RESET', 'ACCOUNT_DISABLED');

-- CreateTable
CREATE TABLE "admin_refresh_token" (
    "id" UUID NOT NULL,
    "family_id" UUID NOT NULL,
    "admin_user_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "issued_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_reason" "AdminTokenRevocationReason",
    "replaced_by_id" UUID,

    CONSTRAINT "admin_refresh_token_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_refresh_token_token_hash_key" ON "admin_refresh_token"("token_hash");

-- CreateIndex
CREATE UNIQUE INDEX "admin_refresh_token_replaced_by_id_key" ON "admin_refresh_token"("replaced_by_id");

-- CreateIndex
CREATE INDEX "admin_refresh_token_family_id_revoked_at_idx" ON "admin_refresh_token"("family_id", "revoked_at");

-- CreateIndex
CREATE INDEX "admin_refresh_token_admin_user_id_revoked_at_idx" ON "admin_refresh_token"("admin_user_id", "revoked_at");

-- CreateIndex
CREATE INDEX "admin_refresh_token_expires_at_idx" ON "admin_refresh_token"("expires_at");

-- AddForeignKey
ALTER TABLE "admin_refresh_token" ADD CONSTRAINT "admin_refresh_token_admin_user_id_fkey" FOREIGN KEY ("admin_user_id") REFERENCES "admin_user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_refresh_token" ADD CONSTRAINT "admin_refresh_token_replaced_by_id_fkey" FOREIGN KEY ("replaced_by_id") REFERENCES "admin_refresh_token"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Integrity rules Prisma's schema language cannot express.
ALTER TABLE "admin_refresh_token"
  ADD CONSTRAINT "admin_refresh_token_lifetime_chk" CHECK ("expires_at" > "issued_at"),
  ADD CONSTRAINT "admin_refresh_token_revocation_chk" CHECK (("revoked_at" IS NULL) = ("revoked_reason" IS NULL));
