import type { OutboxKind } from "../../generated/prisma/enums";

/** One logical queue per kind of work, shared by all integrations. */
export const QUEUE_NAMES = {
  invoice: "sb-invoice",
  pdf: "sb-pdf",
  callback: "sb-callback",
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/** Jobs carry only identifiers; PostgreSQL holds the data. */
export interface InvoiceJob {
  eventId: string;
}
/** documentId is an invoice or credit note id (UUIDs never collide across the two tables). */
export interface PdfJob {
  documentId: string;
}
export interface CallbackJob {
  callbackId: string;
}

export const QUEUE_FOR_OUTBOX: Record<OutboxKind, QueueName> = {
  PROCESS_EVENT: QUEUE_NAMES.invoice,
  RENDER_PDF: QUEUE_NAMES.pdf,
  SEND_CALLBACK: QUEUE_NAMES.callback,
};
