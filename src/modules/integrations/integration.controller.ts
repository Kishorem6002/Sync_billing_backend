import type { RequestHandler } from "express";
import { parseBody, uuidParam } from "../../api/middleware/validation.middleware";
import type { ApiDeps } from "../../shared/types/deps";
import type { AdminActor } from "../audit/audit.service";
import {
  createIntegration,
  getIntegration,
  listIntegrations,
  revokeApiKey,
  rotateApiKey,
  rotateWebhookSecret,
  setIntegrationStatus,
  updateIntegration,
  type IntegrationDeps,
} from "./integration.service";
import { createIntegrationSchema, rotateKeySchema, setStatusSchema, updateIntegrationSchema } from "./integration.validation";

/** POST /api/v1/integrations/test-connection */
export const testConnection: RequestHandler = (req, res) => {
  res.json({ success: true, integration: req.integration!.code });
};

export const actorOf = (req: Parameters<RequestHandler>[0]): AdminActor => ({
  adminId: req.admin!.id,
  requestId: req.requestId,
  ip: req.ip,
});

const integrationDeps = (deps: ApiDeps): IntegrationDeps => ({
  db: deps.db,
  cipher: deps.cipher,
  appEnv: deps.env.APP_ENV,
  callbackPolicy: deps.callbackPolicy,
  rotationOverlapHours: deps.env.KEY_ROTATION_OVERLAP_HOURS,
});

export const adminIntegrationHandlers = (deps: ApiDeps) => ({
  list: (async (_req, res) => {
    res.json({ items: await listIntegrations(deps.db) });
  }) as RequestHandler,

  get: (async (req, res) => {
    res.json(await getIntegration(deps.db, uuidParam(req, "id")));
  }) as RequestHandler,

  /** Response contains the API and webhook secrets exactly once. */
  create: (async (req, res) => {
    const result = await createIntegration(integrationDeps(deps), actorOf(req), parseBody(req, createIntegrationSchema));
    res.status(201).json(result);
  }) as RequestHandler,

  update: (async (req, res) => {
    res.json(await updateIntegration(integrationDeps(deps), actorOf(req), uuidParam(req, "id"), parseBody(req, updateIntegrationSchema)));
  }) as RequestHandler,

  setStatus: (async (req, res) => {
    const { status } = parseBody(req, setStatusSchema);
    res.json(await setIntegrationStatus(integrationDeps(deps), actorOf(req), uuidParam(req, "id"), status));
  }) as RequestHandler,

  rotateKey: (async (req, res) => {
    const { overlapHours } = parseBody(req, rotateKeySchema);
    res.status(201).json(await rotateApiKey(integrationDeps(deps), actorOf(req), uuidParam(req, "id"), overlapHours));
  }) as RequestHandler,

  revokeKey: (async (req, res) => {
    const keyId = String(req.params["keyId"] ?? "");
    await revokeApiKey(integrationDeps(deps), actorOf(req), uuidParam(req, "id"), keyId);
    res.status(204).end();
  }) as RequestHandler,

  rotateWebhookSecret: (async (req, res) => {
    res.status(201).json(await rotateWebhookSecret(integrationDeps(deps), actorOf(req), uuidParam(req, "id")));
  }) as RequestHandler,
});
