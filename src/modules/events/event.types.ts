import type { EventStatus, EventType } from "../../generated/prisma/enums";

export interface AcceptEventInput {
  integrationId: string;
  type: EventType;
  idempotencyKey: string;
  sourceTransactionId: string;
  payload: unknown;
  requestId?: string;
}

export interface AcceptedEvent {
  eventId: string;
  status: EventStatus;
  /** false when an identical earlier request was returned (idempotent replay). */
  created: boolean;
}

/** Response body of POST /api/v1/integrations/invoices (contract: status is always "PROCESSING"). */
export const acceptedResponse = (eventId: string) => ({ success: true as const, event_id: eventId, status: "PROCESSING" as const });
