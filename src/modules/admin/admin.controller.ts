import type { RequestHandler } from "express";
import { parseBody, parseQuery, requireIdempotencyKey, uuidParam } from "../../api/middleware/validation.middleware";
import { isAppError } from "../../shared/errors/app.error";
import type { ApiDeps } from "../../shared/types/deps";
import { revenueQuery, revenueSummary } from "../analytics/revenue.service";
import { adminAudit, listAuditPage, type AdminActor } from "../audit/audit.service";
import {
  createProduct,
  listProducts,
  listSuppliers,
  productSchema,
  productUpdateSchema,
  supplierSchema,
  upsertSupplier,
  updateProduct,
} from "../catalog/catalog.service";
import { currentAssetContent, parseAssetKind, removeBrandingAsset, uploadBrandingAsset } from "../catalog/branding.service";
import {
  createCustomTemplate,
  createCustomTemplateSchema,
  deleteCustomTemplate,
  duplicateTemplate,
  duplicateTemplateSchema,
  listTemplates,
  parseTemplateKey,
  previewSchema,
  previewTemplate,
  resetTemplate,
  saveTemplate,
  saveTemplateSchema,
  setDefaultCustomTemplate,
  setDefaultTemplate,
  updateCustomTemplate,
  updateCustomTemplateSchema,
} from "../catalog/invoice-template.service";
import { actorOf } from "../integrations/integration.controller";
import { createReservation, createReservationSchema, voidReservedNumbers, voidReservedSchema } from "../invoice-series/reservation.service";
import { listSeries, seriesRegister } from "../invoice-series/series.service";
import { adminCreditSchema, issueAdminCreditNote } from "../invoices/credit-note.service";
import { issueReservedInvoice, reservedInvoiceSchema, type IssuanceDeps } from "../invoices/invoice.service";
import { bulkPurgeSchema, isTestPurgeActive, purgeTestInvoice, purgeTestInvoicesBulk, testPurgeAvailability } from "../invoices/test-purge.service";
import {
  adminDocumentUrl,
  callbackDetail,
  invoiceDetail,
  invoiceHistory,
  listCallbacksPage,
  listEventsPage,
  listInvoicesPage,
  operationalMetrics,
  regenerateDocument,
  replayCallback,
  replayEvent,
} from "./admin.service";
import { capacitySnapshot } from "./capacity.service";
import {
  auditQuery,
  callbackListQuery,
  cancelSchema,
  eventListQuery,
  invoiceHistoryQuery,
  invoiceListQuery,
  registerQuery,
  replayReasonSchema,
} from "./admin.validation";

type H = RequestHandler;

/**
 * Financially consequential operations are audited when they are rejected too (successes are
 * audited inside their own transaction). The original error is always rethrown unchanged.
 */
async function auditedAttempt<T>(deps: ApiDeps, actor: AdminActor, action: string, invoiceId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const code = isAppError(e) ? e.code : "INTERNAL";
    await adminAudit(deps.db, actor, action, "invoice", invoiceId, { code }).catch(() => undefined);
    throw e;
  }
}

export const adminHandlers = (deps: ApiDeps) => {
  const issuance: IssuanceDeps = {
    db: deps.db,
    invoicePrefix: deps.env.INVOICE_SERIES_PREFIX,
    multiSeries: deps.env.INVOICE_MULTI_SERIES_ENABLED,
    creditNotePrefix: deps.env.CREDIT_NOTE_SERIES_PREFIX,
  };
  const ttl = deps.env.DOCUMENT_URL_TTL_SECONDS;

  return {
    // ---- catalogue (finance owns GST rates) ----
    listProducts: (async (_req, res) => void res.json({ items: await listProducts(deps.db) })) as H,
    createProduct: (async (req, res) => void res.status(201).json(await createProduct(deps.db, actorOf(req), parseBody(req, productSchema)))) as H,
    updateProduct: (async (req, res) =>
      void res.json(await updateProduct(deps.db, actorOf(req), uuidParam(req, "id"), parseBody(req, productUpdateSchema)))) as H,
    listSuppliers: (async (_req, res) => void res.json({ items: await listSuppliers(deps.db) })) as H,
    createSupplier: (async (req, res) =>
      void res
        .status(201)
        .json(await upsertSupplier(deps.db, actorOf(req), parseBody(req, supplierSchema), { makeDefault: req.query["default"] === "true" }))) as H,
    updateSupplier: (async (req, res) =>
      void res.json(
        await upsertSupplier(deps.db, actorOf(req), parseBody(req, supplierSchema), {
          id: uuidParam(req, "id"),
          ...(req.query["default"] === "true" && { makeDefault: true }),
        }),
      )) as H,

    // ---- company branding images (logo, stamp, signature) ----
    getSupplierAsset: (async (req, res) => {
      const { body, contentType } = await currentAssetContent(deps, uuidParam(req, "id"), parseAssetKind(req.params["kind"] as string));
      res.set({
        "Content-Type": contentType,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
      });
      res.send(body);
    }) as H,
    uploadSupplierAsset: (async (req, res) =>
      void res.json(
        await uploadBrandingAsset(
          { db: deps.db, storage: deps.storage, appEnv: deps.env.APP_ENV },
          actorOf(req),
          uuidParam(req, "id"),
          parseAssetKind(req.params["kind"] as string),
          req.body,
          req.get("content-type"),
        ),
      )) as H,
    removeSupplierAsset: (async (req, res) =>
      void res.json(await removeBrandingAsset(deps.db, actorOf(req), uuidParam(req, "id"), parseAssetKind(req.params["kind"] as string)))) as H,

    // ---- invoice template gallery ----
    listInvoiceTemplates: (async (req, res) => void res.json(await listTemplates(deps.db, uuidParam(req, "id")))) as H,
    saveInvoiceTemplate: (async (req, res) =>
      void res.json(
        await saveTemplate(deps.db, actorOf(req), uuidParam(req, "id"), parseTemplateKey(req.params["key"] as string), parseBody(req, saveTemplateSchema)),
      )) as H,
    resetInvoiceTemplate: (async (req, res) =>
      void res.json(await resetTemplate(deps.db, actorOf(req), uuidParam(req, "id"), parseTemplateKey(req.params["key"] as string)))) as H,
    setDefaultInvoiceTemplate: (async (req, res) =>
      void res.json(await setDefaultTemplate(deps.db, actorOf(req), uuidParam(req, "id"), parseTemplateKey(req.params["key"] as string)))) as H,
    createCustomInvoiceTemplate: (async (req, res) =>
      void res.status(201).json(await createCustomTemplate(deps.db, actorOf(req), uuidParam(req, "id"), parseBody(req, createCustomTemplateSchema)))) as H,
    updateCustomInvoiceTemplate: (async (req, res) =>
      void res.json(
        await updateCustomTemplate(deps.db, actorOf(req), uuidParam(req, "id"), uuidParam(req, "templateId"), parseBody(req, updateCustomTemplateSchema)),
      )) as H,
    duplicateInvoiceTemplate: (async (req, res) =>
      void res.status(201).json(await duplicateTemplate(deps.db, actorOf(req), uuidParam(req, "id"), parseBody(req, duplicateTemplateSchema)))) as H,
    deleteCustomInvoiceTemplate: (async (req, res) =>
      void res.json(await deleteCustomTemplate(deps.db, actorOf(req), uuidParam(req, "id"), uuidParam(req, "templateId")))) as H,
    setDefaultCustomInvoiceTemplate: (async (req, res) =>
      void res.json(await setDefaultCustomTemplate(deps.db, actorOf(req), uuidParam(req, "id"), uuidParam(req, "templateId")))) as H,
    previewInvoiceTemplate: (async (req, res) => {
      const out = await previewTemplate({ db: deps.db, storage: deps.storage }, parseBody(req, previewSchema));
      res.set("Cache-Control", "private, no-store");
      res.json({ html: out.html, sampleCompany: out.sampleCompany, placeholders: out.placeholders });
    }) as H,

    // ---- series, reservations, register ----
    listSeries: (async (_req, res) => void res.json({ items: await listSeries(deps.db) })) as H,
    register: (async (req, res) => {
      const q = parseQuery(req, registerQuery);
      res.json(await seriesRegister(deps.db, uuidParam(req, "id"), q.after, q.limit));
    }) as H,
    createReservation: (async (req, res) =>
      void res.status(201).json(await createReservation(deps.db, actorOf(req), deps.env.INVOICE_SERIES_PREFIX, parseBody(req, createReservationSchema)))) as H,
    useReservation: (async (req, res) => {
      const key = requireIdempotencyKey(req);
      const result = await issueReservedInvoice(issuance, actorOf(req), uuidParam(req, "id"), key, parseBody(req, reservedInvoiceSchema));
      res.status(result.replayed ? 200 : 201).json(result);
    }) as H,
    voidReservation: (async (req, res) =>
      void res.json(await voidReservedNumbers(deps.db, actorOf(req), uuidParam(req, "id"), parseBody(req, voidReservedSchema)))) as H,

    // ---- invoices & credit notes ----
    listInvoices: (async (req, res) => void res.json(await listInvoicesPage(deps.db, parseQuery(req, invoiceListQuery)))) as H,
    getInvoice: (async (req, res) => void res.json(await invoiceDetail(deps.db, uuidParam(req, "id")))) as H,
    // Test-invoice purge (mounted only in development/staging; see admin.routes.ts).
    testPurgeEnvironment: (async (_req, res) => void res.json(await isTestPurgeActive({ db: deps.db, appEnv: deps.env.APP_ENV }))) as H,
    testPurgeStatus: (async (req, res) =>
      void res.json(await testPurgeAvailability({ db: deps.db, storage: deps.storage, appEnv: deps.env.APP_ENV }, uuidParam(req, "id")))) as H,
    purgeTestInvoice: (async (req, res) =>
      void res.json(await purgeTestInvoice({ db: deps.db, storage: deps.storage, appEnv: deps.env.APP_ENV }, actorOf(req), uuidParam(req, "id")))) as H,
    purgeTestInvoicesBulk: (async (req, res) => {
      const { ids } = parseBody(req, bulkPurgeSchema);
      res.json(await purgeTestInvoicesBulk({ db: deps.db, storage: deps.storage, appEnv: deps.env.APP_ENV }, actorOf(req), ids));
    }) as H,
    invoiceHistory: (async (req, res) => void res.json(await invoiceHistory(deps.db, uuidParam(req, "id"), parseQuery(req, invoiceHistoryQuery).limit))) as H,
    cancelInvoice: (async (req, res) => {
      const invoiceId = uuidParam(req, "id");
      const actor = actorOf(req);
      const result = await auditedAttempt(deps, actor, "INVOICE_CANCEL_REJECTED", invoiceId, async () => {
        const key = requireIdempotencyKey(req);
        const { reason } = parseBody(req, cancelSchema);
        return issueAdminCreditNote(issuance, actor, invoiceId, key, { kind: "FULL", reason });
      });
      res.status(result.replayed ? 200 : 201).json(result);
    }) as H,
    creditInvoice: (async (req, res) => {
      const invoiceId = uuidParam(req, "id");
      const actor = actorOf(req);
      const result = await auditedAttempt(deps, actor, "CREDIT_NOTE_REJECTED", invoiceId, async () => {
        const key = requireIdempotencyKey(req);
        return issueAdminCreditNote(issuance, actor, invoiceId, key, parseBody(req, adminCreditSchema));
      });
      res.status(result.replayed ? 200 : 201).json(result);
    }) as H,
    invoiceDocument: (async (req, res) =>
      void res.json(await adminDocumentUrl(deps.db, deps.storage, ttl, uuidParam(req, "id"), "invoice", actorOf(req)))) as H,
    creditNoteDocument: (async (req, res) =>
      void res.json(await adminDocumentUrl(deps.db, deps.storage, ttl, uuidParam(req, "id"), "credit_note", actorOf(req)))) as H,
    regenerateDocument: (async (req, res) => {
      await regenerateDocument(deps.db, actorOf(req), uuidParam(req, "id"));
      res.status(202).json({ queued: true });
    }) as H,

    // ---- events, callbacks, audit, metrics ----
    listEvents: (async (req, res) => void res.json(await listEventsPage(deps.db, parseQuery(req, eventListQuery)))) as H,
    replayEvent: (async (req, res) => {
      await replayEvent(deps.db, actorOf(req), uuidParam(req, "id"), parseBody(req, replayReasonSchema).reason);
      res.status(202).json({ queued: true });
    }) as H,
    listCallbacks: (async (req, res) => void res.json(await listCallbacksPage(deps.db, parseQuery(req, callbackListQuery)))) as H,
    getCallback: (async (req, res) => void res.json(await callbackDetail(deps.db, uuidParam(req, "id")))) as H,
    replayCallback: (async (req, res) => {
      await replayCallback(deps.db, actorOf(req), uuidParam(req, "id"), parseBody(req, replayReasonSchema).reason);
      res.status(202).json({ queued: true });
    }) as H,
    listAudit: (async (req, res) => {
      const q = parseQuery(req, auditQuery);
      res.json(
        await listAuditPage(deps.db, {
          limit: q.limit,
          ...(q.before && { beforeId: BigInt(q.before) }),
          ...(q.entityType && { entityType: q.entityType }),
          ...(q.entityId && { entityId: q.entityId }),
        }),
      );
    }) as H,
    metrics: (async (_req, res) => void res.json(await operationalMetrics(deps))) as H,
    capacity: (async (_req, res) => void res.json(await capacitySnapshot(deps))) as H,

    // ---- revenue analytics (aggregates only) ----
    revenue: (async (req, res) => void res.json(await revenueSummary(deps.db, parseQuery(req, revenueQuery)))) as H,
  };
};
