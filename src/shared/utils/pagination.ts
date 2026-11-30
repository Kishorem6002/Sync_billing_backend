import { z } from "zod";
import { PAGE_SIZE_DEFAULT, PAGE_SIZE_MAX } from "../config/constants";
import { AppError } from "../errors/app.error";

/** Keyset cursor over (createdAt, id). Opaque base64url to clients. */
export interface Cursor {
  t: string;
  id: string;
}

export const encodeCursor = (createdAt: Date, id: string) =>
  Buffer.from(JSON.stringify({ t: createdAt.toISOString(), id } satisfies Cursor)).toString("base64url");

export function decodeCursor(raw: string | undefined): { createdAt: Date; id: string } | undefined {
  if (!raw) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Cursor;
    const createdAt = new Date(c.t);
    if (Number.isNaN(createdAt.getTime()) || !z.uuid().safeParse(c.id).success) throw new Error("bad cursor");
    return { createdAt, id: c.id };
  } catch {
    throw new AppError("VALIDATION_FAILED", "Invalid cursor");
  }
}

export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(PAGE_SIZE_MAX).default(PAGE_SIZE_DEFAULT),
  cursor: z.string().max(200).optional(),
});

/** Prisma `where` fragment for rows strictly after the cursor in (createdAt DESC, id DESC) order. */
export function afterCursor(field: string, cursor: { createdAt: Date; id: string } | undefined) {
  if (!cursor) return {};
  return {
    OR: [{ [field]: { lt: cursor.createdAt } }, { [field]: cursor.createdAt, id: { lt: cursor.id } }],
  };
}

export function pageOf<T extends { id: string }>(rows: T[], limit: number, dateOf: (r: T) => Date) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return { items, nextCursor: hasMore && last ? encodeCursor(dateOf(last), last.id) : null };
}
