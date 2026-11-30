import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * AES-256-GCM envelope for integration secrets at rest.
 * Format: "v1:" + base64(iv[12] | tag[16] | ciphertext). The version prefix lets the
 * key be rotated later without ambiguity.
 */
const VERSION = "v1";

export class SecretCipher {
  private readonly key: Buffer;

  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, "base64");
    if (this.key.length !== 32) throw new Error("INTEGRATION_SECRET_KEY must decode to 32 bytes");
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return `${VERSION}:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64")}`;
  }

  decrypt(envelope: string): string {
    const [version, payload] = envelope.split(":", 2);
    if (version !== VERSION || !payload) throw new Error("Unsupported secret envelope");
    const buf = Buffer.from(payload, "base64");
    if (buf.length < 29) throw new Error("Corrupt secret envelope");
    const decipher = createDecipheriv("aes-256-gcm", this.key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
  }
}
