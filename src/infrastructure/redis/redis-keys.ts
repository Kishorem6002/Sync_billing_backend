/** Every Redis key Sync Billing writes. Redis holds no authoritative financial state. */
const P = "sb";

export const redisKeys = {
  nonce: (keyId: string, nonce: string) => `${P}:nonce:${keyId}:${nonce}`,
  rateLimit: (bucket: string, subject: string, window: number) => `${P}:rl:${bucket}:${subject}:${window}`,
  workerHeartbeat: (workerId: string) => `${P}:worker:hb:${workerId}`,
  workerHeartbeatPattern: () => `${P}:worker:hb:*`,
  /** Per-worker capacity snapshot (configuration + process stats, no secrets), refreshed with the heartbeat. */
  workerCapacity: (workerId: string) => `${P}:worker:cap:${workerId}`,
  workerCapacityPattern: () => `${P}:worker:cap:*`,
  bullPrefix: () => `${P}:bull`,
};
