import type { z } from "zod";
import { AppError } from "../errors/app.error";

/** Converts Zod issues into a 422 with field paths, without echoing submitted values. */
export function toValidationError(error: z.ZodError): AppError {
  const issues = error.issues.slice(0, 50).map((i) => ({ path: i.path.join("."), message: i.message }));
  return new AppError("VALIDATION_FAILED", "Request validation failed", { issues });
}

export function parseOrThrow<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw toValidationError(r.error);
  return r.data;
}
