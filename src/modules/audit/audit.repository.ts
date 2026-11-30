import type { Prisma } from "../../generated/prisma/client";
import type { ActorType } from "../../generated/prisma/enums";
import type { Db } from "../../infrastructure/database/prisma";
import type { Tx } from "../../infrastructure/database/transaction";

export interface AuditEntry {
  actorType: ActorType;
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  details?: Prisma.InputJsonValue;
  requestId?: string | null;
  ip?: string | null;
}

export async function insertAudit(db: Db | Tx, e: AuditEntry): Promise<void> {
  await db.auditLog.create({
    data: {
      actorType: e.actorType,
      actorId: e.actorId ?? null,
      action: e.action,
      entityType: e.entityType,
      entityId: e.entityId ?? null,
      details: e.details ?? {},
      requestId: e.requestId ?? null,
      ip: e.ip ?? null,
    },
  });
}

export function listAudit(db: Db, where: Prisma.AuditLogWhereInput, take: number) {
  return db.auditLog.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take });
}
