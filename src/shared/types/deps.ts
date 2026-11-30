import type { Db } from "../../infrastructure/database/prisma";
import type { Logger } from "../../infrastructure/monitoring/logger";
import type { QueueRegistry } from "../../infrastructure/queues/queue.registry";
import type { KeyValueStore } from "../../infrastructure/redis/redis";
import type { CallbackUrlPolicy } from "../../modules/callbacks/callback-url.guard";
import type { DocumentStorage } from "../../modules/storage/storage.types";
import type { Env } from "../config/env";
import type { SecretCipher } from "../security/encryption";

/** Everything the API needs, built once in server.ts (or in tests with fakes). */
export interface ApiDeps {
  env: Env;
  db: Db;
  kv: KeyValueStore;
  cipher: SecretCipher;
  logger: Logger;
  storage: DocumentStorage;
  callbackPolicy: CallbackUrlPolicy;
  /** Optional: read-only queue counts for the metrics endpoint. */
  queues?: QueueRegistry;
}
