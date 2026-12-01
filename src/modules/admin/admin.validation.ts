import { z } from "zod";
import { PAGE_SIZE_DEFAULT, PAGE_SIZE_MAX } from "../../shared/config/constants";

const limit = z.coerce.number().int().min(1).max(PAGE_SIZE_MAX).default(PAGE_SIZE_DEFAULT);

export const invoiceListQuery = z.strictObject({
  limit,
  cursor: z.string().max(200).optional(),
  integration: z.string().max(40).optional(),
  status: z.enum(["ISSUED", "CANCELLED"]).optional(),
  documentStatus: z.enum(["PENDING", "GENERATED", "FAILED"]).optional(),
  number: z.string().max(20).optional(),
  /** Invoice date range (inclusive, YYYY-MM-DD). */
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});

export const eventListQuery = z.strictObject({
  limit,
  cursor: z.string().max(200).optional(),
  status: z.enum(["ACCEPTED", "PROCESSING", "COMPLETED", "FAILED"]).optional(),
  integration: z.string().max(40).optional(),
});

export const callbackListQuery = z.strictObject({
  limit,
  cursor: z.string().max(200).optional(),
  status: z.enum(["PENDING", "DELIVERED", "FAILED"]).optional(),
  integration: z.string().max(40).optional(),
});

export const registerQuery = z.strictObject({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const auditQuery = z.strictObject({
  limit,
  before: z
    .string()
    .regex(/^\d{1,19}$/)
    .optional(),
  entityType: z.string().max(50).optional(),
  entityId: z.string().max(64).optional(),
});

export const replayReasonSchema = z.strictObject({ reason: z.string().trim().min(3).max(300) });
export const cancelSchema = z.strictObject({ reason: z.string().trim().min(3).max(300) });
export const invoiceHistoryQuery = z.strictObject({ limit });
export const adminStatusSchema = z.strictObject({ status: z.enum(["ACTIVE", "DISABLED"]) });
