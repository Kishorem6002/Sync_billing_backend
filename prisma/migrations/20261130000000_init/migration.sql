-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "IntegrationStatus" AS ENUM ('PENDING', 'ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "ApiKeyStatus" AS ENUM ('ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "DocumentType" AS ENUM ('INVOICE', 'CREDIT_NOTE');

-- CreateEnum
CREATE TYPE "SeriesStatus" AS ENUM ('ACTIVE', 'CLOSED');

-- CreateEnum
CREATE TYPE "ReservationStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "ReservedNumberState" AS ENUM ('RESERVED', 'USED', 'VOIDED');

-- CreateEnum
CREATE TYPE "EventType" AS ENUM ('INVOICE_REQUEST', 'CREDIT_NOTE_REQUEST');

-- CreateEnum
CREATE TYPE "EventStatus" AS ENUM ('ACCEPTED', 'PROCESSING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "OutboxKind" AS ENUM ('PROCESS_EVENT', 'RENDER_PDF', 'SEND_CALLBACK');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'DISPATCHED');

-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('ISSUED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DocumentStatus" AS ENUM ('PENDING', 'GENERATED', 'FAILED');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PAID', 'UNPAID');

-- CreateEnum
CREATE TYPE "SupplyType" AS ENUM ('INTRA_STATE', 'INTER_STATE');

-- CreateEnum
CREATE TYPE "CreditNoteKind" AS ENUM ('FULL', 'PARTIAL');

-- CreateEnum
CREATE TYPE "CallbackStatus" AS ENUM ('PENDING', 'DELIVERED', 'FAILED');

-- CreateEnum
CREATE TYPE "AdminRole" AS ENUM ('ADMIN', 'FINANCE');

-- CreateEnum
CREATE TYPE "AdminUserStatus" AS ENUM ('ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('ADMIN', 'INTEGRATION', 'SYSTEM');

-- CreateTable
CREATE TABLE "supplier" (
    "id" UUID NOT NULL,
    "legal_name" TEXT NOT NULL,
    "trade_name" TEXT,
    "gstin" TEXT NOT NULL,
    "state_code" CHAR(2) NOT NULL,
    "address_line_1" TEXT NOT NULL,
    "address_line_2" TEXT,
    "city" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "postal_code" TEXT NOT NULL,
    "country" TEXT NOT NULL DEFAULT 'India',
    "email" TEXT,
    "phone" TEXT,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supplier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "hsn_sac" TEXT NOT NULL,
    "gst_rate_bp" INTEGER NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "product_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integration" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "status" "IntegrationStatus" NOT NULL DEFAULT 'PENDING',
    "supplier_id" UUID NOT NULL,
    "callback_url" TEXT,
    "permissions" TEXT[],
    "branding" JSONB NOT NULL DEFAULT '{}',
    "webhook_secret_enc" TEXT NOT NULL,
    "rate_limit_per_min" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "integration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integration_api_key" (
    "id" UUID NOT NULL,
    "integration_id" UUID NOT NULL,
    "key_id" TEXT NOT NULL,
    "secret_enc" TEXT NOT NULL,
    "status" "ApiKeyStatus" NOT NULL DEFAULT 'ACTIVE',
    "expires_at" TIMESTAMPTZ(3),
    "last_used_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "integration_api_key_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice_series" (
    "id" UUID NOT NULL,
    "supplier_id" UUID NOT NULL,
    "document_type" "DocumentType" NOT NULL,
    "fy_code" CHAR(4) NOT NULL,
    "fy_start" DATE NOT NULL,
    "fy_end" DATE NOT NULL,
    "prefix" TEXT NOT NULL,
    "pad_width" INTEGER NOT NULL DEFAULT 5,
    "next_number" INTEGER NOT NULL DEFAULT 1,
    "max_number" INTEGER NOT NULL DEFAULT 99999,
    "status" "SeriesStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoice_series_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice_reservation" (
    "id" UUID NOT NULL,
    "series_id" UUID NOT NULL,
    "start_no" INTEGER NOT NULL,
    "end_no" INTEGER NOT NULL,
    "purpose" TEXT NOT NULL,
    "status" "ReservationStatus" NOT NULL DEFAULT 'OPEN',
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMPTZ(3),

    CONSTRAINT "invoice_reservation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reserved_number" (
    "id" UUID NOT NULL,
    "reservation_id" UUID NOT NULL,
    "series_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "state" "ReservedNumberState" NOT NULL DEFAULT 'RESERVED',
    "invoice_id" UUID,
    "void_note" TEXT,
    "closed_by_id" UUID,
    "closed_at" TIMESTAMPTZ(3),

    CONSTRAINT "reserved_number_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integration_event" (
    "id" UUID NOT NULL,
    "integration_id" UUID NOT NULL,
    "type" "EventType" NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "source_transaction_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "payload_hash" CHAR(64) NOT NULL,
    "status" "EventStatus" NOT NULL DEFAULT 'ACCEPTED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error_code" TEXT,
    "error_message" TEXT,
    "invoice_id" UUID,
    "credit_note_id" UUID,
    "request_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "completed_at" TIMESTAMPTZ(3),

    CONSTRAINT "integration_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox" (
    "id" UUID NOT NULL,
    "kind" "OutboxKind" NOT NULL,
    "aggregate_id" UUID NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "available_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimed_by" TEXT,
    "claimed_until" TIMESTAMPTZ(3),
    "dispatched_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice" (
    "id" UUID NOT NULL,
    "series_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "number" TEXT NOT NULL,
    "supplier_id" UUID NOT NULL,
    "integration_id" UUID,
    "event_id" UUID,
    "admin_request_key" TEXT,
    "source_transaction_id" TEXT,
    "invoice_date" DATE NOT NULL,
    "issued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'ISSUED',
    "document_status" "DocumentStatus" NOT NULL DEFAULT 'PENDING',
    "payment_status" "PaymentStatus" NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'INR',
    "supply_type" "SupplyType" NOT NULL,
    "place_of_supply" CHAR(2) NOT NULL,
    "taxable_value" BIGINT NOT NULL,
    "cgst_amount" BIGINT NOT NULL,
    "sgst_amount" BIGINT NOT NULL,
    "igst_amount" BIGINT NOT NULL,
    "total_amount" BIGINT NOT NULL,
    "credited_amount" BIGINT NOT NULL DEFAULT 0,
    "customer" JSONB NOT NULL,
    "supplier_snapshot" JSONB NOT NULL,
    "branding_snapshot" JSONB NOT NULL,
    "payment" JSONB,
    "pdf_s3_key" TEXT,
    "pdf_sha256" CHAR(64),
    "pdf_generated_at" TIMESTAMPTZ(3),
    "cancelled_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,

    CONSTRAINT "invoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice_line" (
    "id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "product_code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "hsn_sac" TEXT NOT NULL,
    "quantity_milli" BIGINT NOT NULL,
    "unit_price" BIGINT NOT NULL,
    "discount" BIGINT NOT NULL,
    "taxable_value" BIGINT NOT NULL,
    "gst_rate_bp" INTEGER NOT NULL,
    "cgst_amount" BIGINT NOT NULL,
    "sgst_amount" BIGINT NOT NULL,
    "igst_amount" BIGINT NOT NULL,
    "total_amount" BIGINT NOT NULL,

    CONSTRAINT "invoice_line_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credit_note" (
    "id" UUID NOT NULL,
    "series_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "number" TEXT NOT NULL,
    "invoice_id" UUID NOT NULL,
    "event_id" UUID,
    "admin_request_key" TEXT,
    "kind" "CreditNoteKind" NOT NULL,
    "reason" TEXT NOT NULL,
    "refund_reference" TEXT,
    "note_date" DATE NOT NULL,
    "issued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "document_status" "DocumentStatus" NOT NULL DEFAULT 'PENDING',
    "taxable_value" BIGINT NOT NULL,
    "cgst_amount" BIGINT NOT NULL,
    "sgst_amount" BIGINT NOT NULL,
    "igst_amount" BIGINT NOT NULL,
    "total_amount" BIGINT NOT NULL,
    "pdf_s3_key" TEXT,
    "pdf_sha256" CHAR(64),
    "pdf_generated_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,

    CONSTRAINT "credit_note_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credit_note_line" (
    "id" UUID NOT NULL,
    "credit_note_id" UUID NOT NULL,
    "invoice_line_id" UUID NOT NULL,
    "taxable_value" BIGINT NOT NULL,
    "gst_rate_bp" INTEGER NOT NULL,
    "cgst_amount" BIGINT NOT NULL,
    "sgst_amount" BIGINT NOT NULL,
    "igst_amount" BIGINT NOT NULL,
    "total_amount" BIGINT NOT NULL,

    CONSTRAINT "credit_note_line_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "callback" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "integration_id" UUID NOT NULL,
    "event_name" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "CallbackStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_status_code" INTEGER,
    "last_error" TEXT,
    "delivered_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "callback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "callback_attempt" (
    "id" UUID NOT NULL,
    "callback_id" UUID NOT NULL,
    "attempt_no" INTEGER NOT NULL,
    "url" TEXT NOT NULL,
    "status_code" INTEGER,
    "error" TEXT,
    "duration_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "callback_attempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_user" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" "AdminRole" NOT NULL,
    "status" "AdminUserStatus" NOT NULL DEFAULT 'ACTIVE',
    "failed_login_count" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(3),
    "last_login_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "admin_user_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_log" (
    "id" BIGSERIAL NOT NULL,
    "actor_type" "ActorType" NOT NULL,
    "actor_id" TEXT,
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" TEXT,
    "details" JSONB NOT NULL DEFAULT '{}',
    "request_id" TEXT,
    "ip" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "supplier_gstin_key" ON "supplier"("gstin");

-- CreateIndex
CREATE UNIQUE INDEX "product_code_key" ON "product"("code");

-- CreateIndex
CREATE UNIQUE INDEX "integration_code_key" ON "integration"("code");

-- CreateIndex
CREATE UNIQUE INDEX "integration_api_key_key_id_key" ON "integration_api_key"("key_id");

-- CreateIndex
CREATE INDEX "integration_api_key_integration_id_idx" ON "integration_api_key"("integration_id");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_series_supplier_id_document_type_fy_code_key" ON "invoice_series"("supplier_id", "document_type", "fy_code");

-- CreateIndex
CREATE INDEX "invoice_reservation_series_id_start_no_idx" ON "invoice_reservation"("series_id", "start_no");

-- CreateIndex
CREATE UNIQUE INDEX "reserved_number_invoice_id_key" ON "reserved_number"("invoice_id");

-- CreateIndex
CREATE INDEX "reserved_number_reservation_id_state_seq_idx" ON "reserved_number"("reservation_id", "state", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "reserved_number_series_id_seq_key" ON "reserved_number"("series_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "integration_event_invoice_id_key" ON "integration_event"("invoice_id");

-- CreateIndex
CREATE UNIQUE INDEX "integration_event_credit_note_id_key" ON "integration_event"("credit_note_id");

-- CreateIndex
CREATE INDEX "integration_event_status_created_at_idx" ON "integration_event"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "integration_event_integration_id_idempotency_key_key" ON "integration_event"("integration_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "integration_event_integration_id_type_source_transaction_id_key" ON "integration_event"("integration_id", "type", "source_transaction_id");

-- CreateIndex
CREATE INDEX "outbox_status_available_at_idx" ON "outbox"("status", "available_at");

-- CreateIndex
CREATE INDEX "outbox_aggregate_id_idx" ON "outbox"("aggregate_id");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_number_key" ON "invoice"("number");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_event_id_key" ON "invoice"("event_id");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_admin_request_key_key" ON "invoice"("admin_request_key");

-- CreateIndex
CREATE INDEX "invoice_integration_id_issued_at_id_idx" ON "invoice"("integration_id", "issued_at", "id");

-- CreateIndex
CREATE INDEX "invoice_issued_at_id_idx" ON "invoice"("issued_at", "id");

-- CreateIndex
CREATE INDEX "invoice_integration_id_source_transaction_id_idx" ON "invoice"("integration_id", "source_transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_series_id_seq_key" ON "invoice"("series_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_line_invoice_id_line_no_key" ON "invoice_line"("invoice_id", "line_no");

-- CreateIndex
CREATE UNIQUE INDEX "credit_note_number_key" ON "credit_note"("number");

-- CreateIndex
CREATE UNIQUE INDEX "credit_note_event_id_key" ON "credit_note"("event_id");

-- CreateIndex
CREATE UNIQUE INDEX "credit_note_admin_request_key_key" ON "credit_note"("admin_request_key");

-- CreateIndex
CREATE INDEX "credit_note_invoice_id_idx" ON "credit_note"("invoice_id");

-- CreateIndex
CREATE UNIQUE INDEX "credit_note_series_id_seq_key" ON "credit_note"("series_id", "seq");

-- CreateIndex
CREATE INDEX "credit_note_line_invoice_line_id_idx" ON "credit_note_line"("invoice_line_id");

-- CreateIndex
CREATE UNIQUE INDEX "callback_event_id_key" ON "callback"("event_id");

-- CreateIndex
CREATE INDEX "callback_integration_id_created_at_id_idx" ON "callback"("integration_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "callback_status_created_at_idx" ON "callback"("status", "created_at");

-- CreateIndex
CREATE INDEX "callback_attempt_callback_id_attempt_no_idx" ON "callback_attempt"("callback_id", "attempt_no");

-- CreateIndex
CREATE UNIQUE INDEX "admin_user_email_key" ON "admin_user"("email");

-- CreateIndex
CREATE INDEX "audit_log_entity_type_entity_id_idx" ON "audit_log"("entity_type", "entity_id");

-- CreateIndex
CREATE INDEX "audit_log_created_at_idx" ON "audit_log"("created_at");

-- AddForeignKey
ALTER TABLE "integration" ADD CONSTRAINT "integration_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "integration_api_key" ADD CONSTRAINT "integration_api_key_integration_id_fkey" FOREIGN KEY ("integration_id") REFERENCES "integration"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_series" ADD CONSTRAINT "invoice_series_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_reservation" ADD CONSTRAINT "invoice_reservation_series_id_fkey" FOREIGN KEY ("series_id") REFERENCES "invoice_series"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reserved_number" ADD CONSTRAINT "reserved_number_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "invoice_reservation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "integration_event" ADD CONSTRAINT "integration_event_integration_id_fkey" FOREIGN KEY ("integration_id") REFERENCES "integration"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_series_id_fkey" FOREIGN KEY ("series_id") REFERENCES "invoice_series"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_integration_id_fkey" FOREIGN KEY ("integration_id") REFERENCES "integration"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_note" ADD CONSTRAINT "credit_note_series_id_fkey" FOREIGN KEY ("series_id") REFERENCES "invoice_series"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_note" ADD CONSTRAINT "credit_note_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_note_line" ADD CONSTRAINT "credit_note_line_credit_note_id_fkey" FOREIGN KEY ("credit_note_id") REFERENCES "credit_note"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_note_line" ADD CONSTRAINT "credit_note_line_invoice_line_id_fkey" FOREIGN KEY ("invoice_line_id") REFERENCES "invoice_line"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "callback" ADD CONSTRAINT "callback_integration_id_fkey" FOREIGN KEY ("integration_id") REFERENCES "integration"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "callback_attempt" ADD CONSTRAINT "callback_attempt_callback_id_fkey" FOREIGN KEY ("callback_id") REFERENCES "callback"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

