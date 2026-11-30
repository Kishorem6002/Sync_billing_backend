import type { Db } from "../../infrastructure/database/prisma";
import type { Tx } from "../../infrastructure/database/transaction";
import { insertAudit, listAudit, type AuditEntry } from "./audit.repository";

export interface AdminActor {
  adminId: string;
  requestId?: string;
  ip?: string;
}

/** Audit rows are written inside the same transaction as the change they describe. */
export const audit = (db: Db | Tx, entry: AuditEntry) => insertAudit(db, entry);

export const adminAudit = (
  db: Db | Tx,
  actor: AdminActor,
  action: string,
  entityType: string,
  entityId: string | null,
  details: Record<string, unknown> = {},
) =>
  insertAudit(db, {
    actorType: "ADMIN",
    actorId: actor.adminId,
    action,
    entityType,
    entityId,
    details: JSON.parse(JSON.stringify(details, (_k, v) => (typeof v === "bigint" ? v.toString() : v))),
    requestId: actor.requestId ?? null,
    ip: actor.ip ?? null,
  });

/** Keyset over the bigint id (strictly increasing). */
export async function listAuditPage(db: Db, opts: { limit: number; beforeId?: bigint; entityType?: string; entityId?: string }) {
  const rows = await listAudit(
    db,
    {
      ...(opts.beforeId !== undefined ? { id: { lt: opts.beforeId } } : {}),
      ...(opts.entityType ? { entityType: opts.entityType } : {}),
      ...(opts.entityId ? { entityId: opts.entityId } : {}),
    },
    opts.limit + 1,
  );
  const hasMore = rows.length > opts.limit;
  const items = hasMore ? rows.slice(0, opts.limit) : rows;
  return { items, nextCursor: hasMore ? items[items.length - 1]!.id.toString() : null };
}
