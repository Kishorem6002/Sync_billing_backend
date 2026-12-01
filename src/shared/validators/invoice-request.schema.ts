import { z } from "zod";
import { GST_STATE_CODES } from "../config/constants";
import { isMoneyString, isQuantityString } from "../utils/money";

const text = (max: number) => z.string().trim().min(1).max(max);
const money = z.string().refine(isMoneyString, "must be a decimal string with at most 2 decimals");
const quantity = z
  .string()
  .refine(isQuantityString, "must be a decimal string with at most 3 decimals")
  .refine((v) => /[1-9]/.test(v), "must be greater than zero");
const isoDateTime = z.iso.datetime({ offset: true });

export const addressSchema = z.strictObject({
  address_line_1: text(200),
  address_line_2: z.string().trim().max(200).optional(),
  city: text(100),
  state: text(100),
  state_code: z.string().refine((v) => GST_STATE_CODES.has(v), 'must be a GST state code such as "33"'),
  postal_code: z.string().regex(/^[0-9A-Za-z \-]{3,12}$/),
  country: text(60),
});

export const customerSchema = z.strictObject({
  external_customer_id: text(100),
  name: text(200),
  email: z.email().max(254),
  phone: z.string().trim().max(20).optional(),
  gstin: z.string().trim().toUpperCase().length(15).nullish(),
  billing_address: addressSchema,
  /** Optional delivery address, shown as "Ship To". Place of supply always follows billing_address. */
  shipping_address: addressSchema.optional(),
});

export const BILLING_FREQUENCIES = ["monthly", "quarterly", "annually", "one_time", "none"] as const;

export const itemSchema = z.strictObject({
  product_code: z.string().regex(/^[A-Za-z0-9_.\-]{1,64}$/),
  name: text(200),
  description: z.string().trim().max(500).optional(),
  quantity,
  unit_price: money,
  /** Absolute rupee amount off this line's gross value (ASSUMED, decision B-04). */
  discount: money.optional(),
  /** Display unit, for example pcs, hours, users, seats, subscription. Does not affect amounts. */
  unit: z.string().trim().min(1).max(20).optional(),
  /** Subscription cadence. An annual plan is quantity 1 with billing_frequency "annually". */
  billing_frequency: z.enum(BILLING_FREQUENCIES).optional(),
  service_period: z
    .strictObject({ start: z.iso.date(), end: z.iso.date() })
    .refine((p) => p.start <= p.end, { message: "start must be on or before end", path: ["end"] })
    .optional(),
});

/** Request body of POST /api/v1/integrations/invoices (contract: app integration guide §1). */
export const invoiceRequestSchema = z.strictObject({
  source_transaction_id: z.string().regex(/^[A-Za-z0-9_.:\-]{1,100}$/),
  customer: customerSchema,
  transaction: z.strictObject({
    transaction_date: isoDateTime,
    currency: z.literal("INR"),
    description: text(300),
  }),
  items: z.array(itemSchema).min(1).max(100),
  payment: z.strictObject({
    status: z.literal("PAID"),
    method: text(50),
    transaction_reference: text(100),
    order_reference: z.string().trim().max(100).optional(),
    paid_at: isoDateTime,
    /** Optional total collected, checked against the computed invoice total (decision B-08). */
    amount: money.optional(),
  }),
});

export type InvoiceRequest = z.infer<typeof invoiceRequestSchema>;

/**
 * Request body of POST /api/v1/integrations/credit-notes.
 * ASSUMED contract (decision B-05): not in the company documents yet.
 */
export const creditNoteRequestSchema = z
  .strictObject({
    source_refund_id: z.string().regex(/^[A-Za-z0-9_.:\-]{1,100}$/),
    original_source_transaction_id: z.string().regex(/^[A-Za-z0-9_.:\-]{1,100}$/),
    kind: z.enum(["FULL", "PARTIAL"]),
    reason: text(300),
    lines: z
      .array(z.strictObject({ line_no: z.number().int().min(1), taxable_value: money }))
      .min(1)
      .max(100)
      .optional(),
    refund: z.strictObject({
      reference: text(100),
      amount: money.optional(),
      processed_at: isoDateTime,
    }),
  })
  .refine((v) => (v.kind === "PARTIAL") === (v.lines !== undefined), {
    message: "lines are required for PARTIAL and not allowed for FULL",
    path: ["lines"],
  });

export type CreditNoteRequest = z.infer<typeof creditNoteRequestSchema>;
