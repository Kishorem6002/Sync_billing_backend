import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { sha256Hex } from "../../shared/security/hmac";
import { DocumentConsistencyError, ObjectTooLargeError, type DocumentStorage, type PutPdfOptions, type StoredObject } from "./storage.types";

/**
 * Write-once local storage with the same contract as S3DocumentStorage (O_EXCL create instead
 * of If-None-Match). For local development and end-to-end tests only: env validation refuses
 * DOCUMENT_STORAGE_DRIVER=filesystem when APP_ENV is production or staging.
 */
export class FilesystemDocumentStorage implements DocumentStorage {
  private readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }

  private pathFor(key: string) {
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error("storage key escapes the storage root");
    return p;
  }

  async putPdfOnce(key: string, body: Buffer, sha256: string, opts: PutPdfOptions = {}): Promise<StoredObject> {
    return this.putOnce(key, body, sha256, { sha256, sourceSha256: opts.sourceSha256 ?? null });
  }

  async putObjectOnce(key: string, body: Buffer, sha256: string, contentType: string): Promise<StoredObject> {
    return this.putOnce(key, body, sha256, { sha256, contentType });
  }

  async getObject(key: string, maxBytes: number): Promise<Buffer> {
    const path = this.pathFor(key);
    if ((await stat(path)).size > maxBytes) throw new ObjectTooLargeError(key, maxBytes);
    return readFile(path);
  }

  private async putOnce(key: string, body: Buffer, sha256: string, meta: Record<string, string | null>): Promise<StoredObject> {
    if (sha256Hex(body) !== sha256) throw new Error("putPdfOnce: sha256 does not match the body");
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(path, body, { flag: "wx" });
      await writeFile(`${path}.meta.json`, JSON.stringify(meta), { flag: "wx" });
      return { key, sha256, created: true, verification: "UPLOADED" };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    metrics.inc("s3_precondition_failed_total");
    const existing = sha256Hex(await readFile(path));
    if (existing !== sha256) {
      metrics.inc("pdf_checksum_mismatch_total");
      throw new DocumentConsistencyError("HASH_MISMATCH", `Existing object ${key} has different content than the regenerated document`, {
        key,
        expectedSha256: sha256,
        existingSha256: existing,
      });
    }
    return { key, sha256, created: false, verification: "EXISTING_HASH_MATCH" };
  }

  /** Removes the file and its metadata sidecar; a missing file means it was already deleted. */
  async deleteTestObject(key: string): Promise<"DELETED" | "NOT_FOUND"> {
    const path = this.pathFor(key);
    let found = false;
    for (const p of [path, `${path}.meta.json`]) {
      try {
        await unlink(p);
        if (p === path) found = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    return found ? "DELETED" : "NOT_FOUND";
  }

  async presignedGetUrl(key: string, _filename: string, ttlSeconds: number) {
    return { url: pathToFileURL(this.pathFor(key)).toString(), expiresAt: new Date(Date.now() + ttlSeconds * 1000) };
  }
}
