import { z } from "zod";
import { ALL_PERMISSIONS, INTEGRATION_CODE_PATTERN } from "../../shared/config/constants";
import { brandingSchema } from "./integration.types";

const permissions = z
  .array(z.string().refine((p) => ALL_PERMISSIONS.includes(p), "unknown permission"))
  .max(ALL_PERMISSIONS.length)
  .transform((p) => [...new Set(p)]);

export const createIntegrationSchema = z.strictObject({
  code: z.string().regex(INTEGRATION_CODE_PATTERN, "uppercase letters, digits and underscores, e.g. EFIQ_ATS"),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  supplierId: z.uuid().optional(),
  callbackUrl: z.string().max(500).optional(),
  permissions,
  branding: brandingSchema.default({}),
  rateLimitPerMin: z.number().int().min(1).max(100_000).optional(),
});

export const updateIntegrationSchema = z.strictObject({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  callbackUrl: z.string().max(500).nullable().optional(),
  permissions: permissions.optional(),
  branding: brandingSchema.optional(),
  rateLimitPerMin: z.number().int().min(1).max(100_000).nullable().optional(),
});

export const setStatusSchema = z.strictObject({ status: z.enum(["ACTIVE", "DISABLED"]) });

export const rotateKeySchema = z.strictObject({
  overlapHours: z
    .number()
    .int()
    .min(0)
    .max(24 * 30)
    .optional(),
});
