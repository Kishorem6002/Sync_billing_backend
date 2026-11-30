import { z } from "zod";

/** Per-integration branding profile. Resolved from the authenticated key; never from the request body. */
export const brandingSchema = z.strictObject({
  displayName: z.string().trim().min(1).max(100).optional(),
  logoUrl: z
    .url({ protocol: /^https$/ })
    .max(500)
    .optional(),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  supportEmail: z.email().max(254).optional(),
  supportPhone: z.string().trim().max(20).optional(),
  defaultLineDescription: z.string().trim().max(200).optional(),
  emailSenderName: z.string().trim().max(100).optional(),
  emailReplyTo: z.email().max(254).optional(),
});
export type Branding = z.infer<typeof brandingSchema>;

/** Identity attached to a request after successful HMAC verification. */
export interface AuthenticatedIntegration {
  integrationId: string;
  code: string;
  name: string;
  keyId: string;
  permissions: string[];
  rateLimitPerMin: number | null;
}

export interface IssuedCredentials {
  keyId: string;
  apiSecret: string;
  webhookSecret?: string;
}
