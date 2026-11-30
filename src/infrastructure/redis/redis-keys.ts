/** Every Redis key Sync Billing writes. Redis holds no authoritative financial state. */
const P = "sb";

export const redisKeys = {
  nonce: (keyId: string, nonce: string) => `${P}:nonce:${keyId}:${nonce}`,
  rateLimit: (bucket: string, subject: string, window: number) => `${P}:rl:${bucket}:${subject}:${window}`,
  session: (sid: string) => `${P}:sess:${sid}`,
  workerHeartbeat: (workerId: string) => `${P}:worker:hb:${workerId}`,
  workerHeartbeatPattern: () => `${P}:worker:hb:*`,
  bullPrefix: () => `${P}:bull`,
};
