import type { Prisma } from "../../generated/prisma/client";
import type { Db } from "../../infrastructure/database/prisma";
import { withTransaction } from "../../infrastructure/database/transaction";
import type { QueueRegistry } from "../../infrastructure/queues/queue.registry";
import type { KeyValueStore } from "../../infrastructure/redis/redis";
import { redisKeys } from "../../infrastructure/redis/redis-keys";
import { AppError } from "../../shared/errors/app.error";
import { formatMoney, formatQuantity } from "../../shared/utils/money";
import { afterCursor, decodeCursor, pageOf } from "../../shared/utils/pagination";
import { toIsoDate } from "../../shared/utils/time";
import { adminAudit, type AdminActor } from "../audit/audit.service";
import { getInvoiceDetail, listInvoices } from "../invoices/invoice.repository";
import { insertOutbox, outboxLagSeconds } from "../outbox/outbox.repository";
import type { DocumentStorage } from "../storage/storage.types";

const m = formatMoney;

export async function listInvoicesPage(
  db: Db,
  q: {
    limit: number;
    cursor?: string;
    integration?: string;
    status?: "ISSUED" | "CANCELLED";
    documentStatus?: "PENDING" | "GENERATED" | "FAILED";
    number?: string;
    from?: string;
    to?: string;
  },
) {
  if (q.from && q.to && q.from > q.to) throw new AppError("VALIDATION_FAILED", "from must not be after to");
  const where: Prisma.InvoiceWhereInput = {
    ...afterCursor("issuedAt", decodeCursor(q.cursor)),
    ...((q.from || q.to) && {
      invoiceDate: { ...(q.from && { gte: new Date(`${q.from}T00:00:00Z`) }), ...(q.to && { lte: new Date(`${q.to}T00:00:00Z`) }) },
    }),
    ...(q.integration && { integration: { code: q.integration } }),
    ...(q.status && { status: q.status }),
    ...(q.documentStatus && { documentStatus: q.documentStatus }),
    ...(q.number && { number: q.number }),
  };
  const rows = await listInvoices(db, where, q.limit + 1);
  const page = pageOf(rows, q.limit, (r) => r.issuedAt);
  return {
    items: page.items.map((r) => ({
      id: r.id,
      number: r.number,
      isTest: r.isTest,
      invoiceDate: toIsoDate(r.invoiceDate),
      issuedAt: r.issuedAt,
      status: r.status,
      documentStatus: r.documentStatus,
      paymentStatus: r.paymentStatus,
      total: m(r.totalAmount),
      credited: m(r.creditedAmount),
      source: r.integration?.code ?? "ADMIN",
      sourceTransactionId: r.sourceTransactionId,
      customerName: (r.customer as { name?: string }).name ?? null,
    })),
    nextCursor: page.nextCursor,
  };
}

export async function invoiceDetail(db: Db, id: string) {
  const inv = await getInvoiceDetail(db, id);
  if (!inv) throw new AppError("NOT_FOUND", "Invoice not found");
  return {
    id: inv.id,
    number: inv.number,
    invoiceDate: toIsoDate(inv.invoiceDate),
    issuedAt: inv.issuedAt,
    status: inv.status,
    documentStatus: inv.documentStatus,
    paymentStatus: inv.paymentStatus,
    source: inv.integration?.code ?? "ADMIN",
    sourceTransactionId: inv.sourceTransactionId,
    supplyType: inv.supplyType,
    placeOfSupply: inv.placeOfSupply,
    amounts: {
      taxable: m(inv.taxableValue),
      cgst: m(inv.cgstAmount),
      sgst: m(inv.sgstAmount),
      igst: m(inv.igstAmount),
      total: m(inv.totalAmount),
      credited: m(inv.creditedAmount),
    },
    customer: inv.customer,
    supplier: inv.supplierSnapshot,
    branding: inv.brandingSnapshot,
    payment: inv.payment,
    pdfSha256: inv.pdfSha256,
    lines: inv.lines.map((l) => ({
      lineNo: l.lineNo,
      productCode: l.productCode,
      name: l.name,
      description: l.description,
      hsnSac: l.hsnSac,
      quantity: formatQuantity(l.quantityMilli),
      unitPrice: m(l.unitPrice),
      discount: m(l.discount),
      taxable: m(l.taxableValue),
      gstRatePercent: (l.gstRateBp / 100).toString(),
      cgst: m(l.cgstAmount),
      sgst: m(l.sgstAmount),
      igst: m(l.igstAmount),
      total: m(l.totalAmount),
      unit: l.unit,
      billingFrequency: l.billingFrequency,
      servicePeriodStart: l.servicePeriodStart ? toIsoDate(l.servicePeriodStart) : null,
      servicePeriodEnd: l.servicePeriodEnd ? toIsoDate(l.servicePeriodEnd) : null,
    })),
    creditNotes: inv.creditNotes.map((c) => ({
      id: c.id,
      number: c.number,
      kind: c.kind,
      reason: c.reason,
      noteDate: toIsoDate(c.noteDate),
      documentStatus: c.documentStatus,
      total: m(c.totalAmount),
    })),
  };
}

/**
 * Short-lived presigned link to a generated PDF. Every issued link is audited (who downloaded
 * which document), because a link can be used by anyone who holds it until it expires.
 */
export async function adminDocumentUrl(db: Db, storage: DocumentStorage, ttl: number, id: string, kind: "invoice" | "credit_note", actor?: AdminActor) {
  const doc =
    kind === "invoice"
      ? await db.invoice.findUnique({ where: { id }, select: { number: true, pdfS3Key: true, documentStatus: true } })
      : await db.creditNote.findUnique({ where: { id }, select: { number: true, pdfS3Key: true, documentStatus: true } });
  if (!doc) throw new AppError("NOT_FOUND", "Document not found");
  if (doc.documentStatus !== "GENERATED" || !doc.pdfS3Key) throw new AppError("DOCUMENT_NOT_READY", "The PDF is not ready yet");
  const { url, expiresAt } = await storage.presignedGetUrl(doc.pdfS3Key, `${doc.number}.pdf`, ttl);
  if (actor) await adminAudit(db, actor, "DOCUMENT_DOWNLOAD_LINK_ISSUED", kind, id, { number: doc.number, ttlSeconds: ttl });
  return { url, expires_at: expiresAt.toISOString() };
}

/**
 * Audit history of one invoice and its credit notes, for the invoice screen. Only document
 * events are returned (never login, integration or user-management entries), and the client IP
 * is omitted.
 */
export async function invoiceHistory(db: Db, id: string, limit: number) {
  const inv = await db.invoice.findUnique({ where: { id }, select: { id: true, creditNotes: { select: { id: true } } } });
  if (!inv) throw new AppError("NOT_FOUND", "Invoice not found");
  const rows = await db.auditLog.findMany({
    where: {
      OR: [
        { entityType: "invoice", entityId: id },
        ...(inv.creditNotes.length ? [{ entityType: "credit_note", entityId: { in: inv.creditNotes.map((c) => c.id) } }] : []),
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit,
    select: { id: true, createdAt: true, actorType: true, actorId: true, action: true, entityType: true, entityId: true, details: true },
  });
  return { items: rows.map((r) => ({ ...r, id: r.id.toString() })) };
}

/** Re-queues PDF generation for a document whose rendering failed. Never re-issues. */
export async function regenerateDocument(db: Db, actor: AdminActor, id: string) {
  return withTransaction(db, async (tx) => {
    const inv = await tx.invoice.findUnique({ where: { id }, select: { documentStatus: true } });
    const cn = inv ? null : await tx.creditNote.findUnique({ where: { id }, select: { documentStatus: true } });
    const status = inv?.documentStatus ?? cn?.documentStatus;
    if (!status) throw new AppError("NOT_FOUND", "Document not found");
    if (status === "GENERATED") throw new AppError("CONFLICT", "The PDF already exists and is immutable");
    if (inv) await tx.invoice.update({ where: { id }, data: { documentStatus: "PENDING" } });
    else await tx.creditNote.update({ where: { id }, data: { documentStatus: "PENDING" } });
    await insertOutbox(tx, "RENDER_PDF", id);
    await adminAudit(tx, actor, "DOCUMENT_REGENERATION_REQUESTED", inv ? "invoice" : "credit_note", id);
  });
}

export async function listEventsPage(
  db: Db,
  q: { limit: number; cursor?: string; status?: "ACCEPTED" | "PROCESSING" | "COMPLETED" | "FAILED"; integration?: string },
) {
  const rows = await db.integrationEvent.findMany({
    where: {
      ...afterCursor("createdAt", decodeCursor(q.cursor)),
      ...(q.status && { status: q.status }),
      ...(q.integration && { integration: { code: q.integration } }),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: q.limit + 1,
    select: {
      id: true,
      type: true,
      status: true,
      idempotencyKey: true,
      sourceTransactionId: true,
      attempts: true,
      errorCode: true,
      errorMessage: true,
      invoiceId: true,
      creditNoteId: true,
      createdAt: true,
      completedAt: true,
      integration: { select: { code: true } },
    },
  });
  return pageOf(rows, q.limit, (r) => r.createdAt);
}

/** Replays a FAILED event (e.g. after finance adds a missing product). Issuance stays idempotent. */
export async function replayEvent(db: Db, actor: AdminActor, id: string, reason: string) {
  return withTransaction(db, async (tx) => {
    const res = await tx.integrationEvent.updateMany({
      where: { id, status: "FAILED" },
      data: { status: "ACCEPTED", errorCode: null, errorMessage: null },
    });
    if (res.count === 0) throw new AppError("CONFLICT", "Only FAILED events can be replayed");
    await insertOutbox(tx, "PROCESS_EVENT", id);
    await adminAudit(tx, actor, "EVENT_REPLAYED", "integration_event", id, { reason });
  });
}

export async function listCallbacksPage(db: Db, q: { limit: number; cursor?: string; status?: "PENDING" | "DELIVERED" | "FAILED"; integration?: string }) {
  const rows = await db.callback.findMany({
    where: {
      ...afterCursor("createdAt", decodeCursor(q.cursor)),
      ...(q.status && { status: q.status }),
      ...(q.integration && { integration: { code: q.integration } }),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: q.limit + 1,
    select: {
      id: true,
      eventId: true,
      eventName: true,
      status: true,
      attempts: true,
      lastStatusCode: true,
      lastError: true,
      deliveredAt: true,
      createdAt: true,
      payload: true,
      integration: { select: { code: true } },
    },
  });
  return pageOf(rows, q.limit, (r) => r.createdAt);
}

export async function callbackDetail(db: Db, id: string) {
  const cb = await db.callback.findUnique({
    where: { id },
    include: { attemptLog: { orderBy: { attemptNo: "asc" }, take: 100 }, integration: { select: { code: true } } },
  });
  if (!cb) throw new AppError("NOT_FOUND", "Callback not found");
  return cb;
}

/** Manual replay: sends the same event_id again (apps dedupe by it). */
export async function replayCallback(db: Db, actor: AdminActor, id: string, reason: string) {
  return withTransaction(db, async (tx) => {
    const res = await tx.callback.updateMany({ where: { id, status: { in: ["FAILED", "DELIVERED"] } }, data: { status: "PENDING" } });
    if (res.count === 0) throw new AppError("CONFLICT", "Callback is already pending delivery");
    await insertOutbox(tx, "SEND_CALLBACK", id);
    await adminAudit(tx, actor, "CALLBACK_REPLAYED", "callback", id, { reason });
  });
}

/** Operational metrics for the portal dashboard and alerting. */
export async function operationalMetrics(deps: { db: Db; kv: KeyValueStore; queues?: QueueRegistry }) {
  const [lag, pendingOutbox, eventsByStatus, callbacksFailed, documentsFailed, documentsPending, workers] = await Promise.all([
    outboxLagSeconds(deps.db),
    deps.db.outbox.count({ where: { status: "PENDING" } }),
    deps.db.integrationEvent.groupBy({ by: ["status"], where: { status: { in: ["ACCEPTED", "PROCESSING", "FAILED"] } }, _count: true }),
    deps.db.callback.count({ where: { status: "FAILED" } }),
    deps.db.invoice.count({ where: { documentStatus: "FAILED" } }),
    deps.db.invoice.count({ where: { documentStatus: "PENDING" } }),
    deps.kv.countKeys(redisKeys.workerHeartbeatPattern()).catch(() => -1),
  ]);
  const issuance = await deps.db.$queryRaw<{ p50: number | null; p95: number | null; n: number }[]>`
    SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (i."issued_at" - e."created_at")))::float8 AS p50,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (i."issued_at" - e."created_at")))::float8 AS p95,
           count(*)::int AS n
      FROM "invoice" i JOIN "integration_event" e ON e."id" = i."event_id"
     WHERE i."issued_at" > now() - interval '1 hour'`;
  const queues = deps.queues
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(deps.queues).map(
            async ([name, q]) => [name, await q.getJobCounts("waiting", "active", "delayed", "failed").catch(() => null)] as const,
          ),
        ),
      )
    : null;
  return {
    outbox: { pending: pendingOutbox, oldestPendingSeconds: lag },
    events: Object.fromEntries(eventsByStatus.map((e) => [e.status, e._count])),
    callbacks: { failed: callbacksFailed },
    documents: { pending: documentsPending, failed: documentsFailed },
    issuanceLatencySecondsLastHour: issuance[0] ?? null,
    workersAlive: workers,
    queues,
  };
}
