import { NONCE_TTL_SECONDS } from "../config/constants";
import type { KeyValueStore } from "../../infrastructure/redis/redis";
import { redisKeys } from "../../infrastructure/redis/redis-keys";

export const NONCE_PATTERN = /^[A-Za-z0-9\-]{16,64}$/;

/**
 * Records a nonce for one integration key. Returns false when it was already used.
 * Throws if the store is unavailable: callers must fail closed (503), never skip the check.
 */
export async function claimNonce(store: KeyValueStore, keyId: string, nonce: string): Promise<boolean> {
  return store.setIfAbsent(redisKeys.nonce(keyId, nonce), NONCE_TTL_SECONDS);
}
