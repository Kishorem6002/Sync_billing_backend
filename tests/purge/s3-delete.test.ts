import { DeleteObjectCommand, ListObjectVersionsCommand, type S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { S3DocumentStorage } from "../../src/modules/storage/s3.service";
import { StorageDeleteError } from "../../src/modules/storage/storage.types";

type Version = { Key: string; VersionId: string };
const KEY = "staging/invoices/2627/TEST-2627-00001.pdf";

/** In-memory S3 double: ListObjectVersions (optionally paginated) and DeleteObject by version. */
function fakeS3(initial: { versions: Version[]; markers?: Version[] }, opts: { pageSize?: number; failDelete?: Error; ignoreDeletes?: boolean } = {}) {
  let versions = [...initial.versions];
  let markers = [...(initial.markers ?? [])];
  const deletes: Record<string, unknown>[] = [];
  const client = {
    send: async (cmd: unknown) => {
      if (cmd instanceof ListObjectVersionsCommand) {
        const all = [...versions.map((v) => ({ ...v, t: "v" })), ...markers.map((m) => ({ ...m, t: "m" }))].filter((v) =>
          v.Key.startsWith(cmd.input.Prefix ?? ""),
        );
        const start = cmd.input.KeyMarker ? Number(cmd.input.VersionIdMarker) : 0;
        const size = opts.pageSize ?? 1000;
        const page = all.slice(start, start + size);
        const more = start + size < all.length;
        return {
          Versions: page.filter((p) => p.t === "v"),
          DeleteMarkers: page.filter((p) => p.t === "m"),
          IsTruncated: more,
          NextKeyMarker: more ? "k" : undefined,
          NextVersionIdMarker: more ? String(start + size) : undefined,
        };
      }
      if (cmd instanceof DeleteObjectCommand) {
        deletes.push({ ...cmd.input });
        if (opts.failDelete) throw opts.failDelete;
        if (!opts.ignoreDeletes) {
          versions = versions.filter((v) => !(v.Key === cmd.input.Key && v.VersionId === cmd.input.VersionId));
          markers = markers.filter((v) => !(v.Key === cmd.input.Key && v.VersionId === cmd.input.VersionId));
        }
        return {};
      }
      throw new Error(`unexpected command ${(cmd as object).constructor.name}`);
    },
  };
  const storage = new S3DocumentStorage(client as unknown as S3Client, { bucket: "test-bucket", sse: "AES256" });
  return { storage, deletes, remaining: () => [...versions, ...markers] };
}

describe("S3DocumentStorage.deleteTestObject", () => {
  it("unversioned bucket: deletes the 'null' version and never bypasses retention", async () => {
    const s = fakeS3({ versions: [{ Key: KEY, VersionId: "null" }] });
    expect(await s.storage.deleteTestObject(KEY)).toBe("DELETED");
    expect(s.deletes).toEqual([{ Bucket: "test-bucket", Key: KEY, VersionId: "null" }]);
    expect(s.deletes.some((d) => "BypassGovernanceRetention" in d)).toBe(false);
  });

  it("versioned bucket: removes every version and delete marker of exactly that key", async () => {
    const s = fakeS3({
      versions: [
        { Key: KEY, VersionId: "v1" },
        { Key: KEY, VersionId: "v2" },
        { Key: `${KEY}.bak`, VersionId: "other" },
      ],
      markers: [{ Key: KEY, VersionId: "m1" }],
    });
    expect(await s.storage.deleteTestObject(KEY)).toBe("DELETED");
    expect(s.deletes.map((d) => d["VersionId"]).sort()).toEqual(["m1", "v1", "v2"]);
    expect(s.remaining()).toEqual([{ Key: `${KEY}.bak`, VersionId: "other" }]);
  });

  it("follows pagination", async () => {
    const versions = Array.from({ length: 5 }, (_, i) => ({ Key: KEY, VersionId: `v${i}` }));
    const s = fakeS3({ versions }, { pageSize: 2 });
    expect(await s.storage.deleteTestObject(KEY)).toBe("DELETED");
    expect(s.deletes).toHaveLength(5);
  });

  it("a missing object is NOT_FOUND and nothing is deleted", async () => {
    const s = fakeS3({ versions: [] });
    expect(await s.storage.deleteTestObject(KEY)).toBe("NOT_FOUND");
    expect(s.deletes).toHaveLength(0);
  });

  it("propagates AccessDenied (Object Lock retention, legal hold or missing IAM permission)", async () => {
    const denied = Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
    const s = fakeS3({ versions: [{ Key: KEY, VersionId: "v1" }] }, { failDelete: denied });
    await expect(s.storage.deleteTestObject(KEY)).rejects.toThrow("Access Denied");
    expect(s.remaining()).toHaveLength(1);
  });

  it("fails when a version survives the deletion", async () => {
    const s = fakeS3({ versions: [{ Key: KEY, VersionId: "v1" }] }, { ignoreDeletes: true });
    const e = await s.storage.deleteTestObject(KEY).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StorageDeleteError);
    expect(e).toMatchObject({ operation: "VerifyDeleted", key: KEY, code: "VersionsRemain" });
    expect((e as Error).message).toMatch(/still holds 1 version/);
  });

  it("every command targets the configured bucket and exactly the given key", async () => {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const s = fakeS3({ versions: [{ Key: KEY, VersionId: "v1" }] });
    const inner = (s.storage as unknown as { s3: { send: (c: unknown) => Promise<unknown> } }).s3;
    const send = inner.send;
    inner.send = (c: unknown) => {
      sent.push({ name: (c as object).constructor.name, input: (c as { input: Record<string, unknown> }).input });
      return send(c);
    };
    await s.storage.deleteTestObject(KEY);
    expect(sent.map((c) => c.name)).toEqual(["ListObjectVersionsCommand", "DeleteObjectCommand", "ListObjectVersionsCommand"]);
    expect(sent.every((c) => c.input["Bucket"] === "test-bucket")).toBe(true);
    expect(sent[0]!.input["Prefix"]).toBe(KEY);
    expect(sent[1]!.input).toMatchObject({ Key: KEY, VersionId: "v1" });
  });
});

describe("S3DocumentStorage.deleteTestObject error diagnostics", () => {
  const awsError = (name: string, status: number, message: string) =>
    Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status, requestId: "REQ123" } });

  it("ListObjectVersions AccessDenied (missing s3:ListBucketVersions) keeps operation, code, status, request id and cause", async () => {
    const denied = awsError("AccessDenied", 403, "User is not authorized to perform: s3:ListBucketVersions");
    const deletes: unknown[] = [];
    const client = {
      send: async (cmd: unknown) => {
        if (cmd instanceof ListObjectVersionsCommand) throw denied;
        deletes.push(cmd);
        return {};
      },
    };
    const storage = new S3DocumentStorage(client as unknown as S3Client, { bucket: "test-bucket", sse: "AES256" });
    const e = (await storage.deleteTestObject(KEY).catch((x: unknown) => x)) as StorageDeleteError;
    expect(e).toBeInstanceOf(StorageDeleteError);
    expect(e).toMatchObject({ operation: "ListObjectVersions", key: KEY, code: "AccessDenied", httpStatus: 403, requestId: "REQ123" });
    expect(e.cause).toBe(denied);
    expect(e.message).toContain("s3:ListBucketVersions");
    expect(e.summary()).toBe(
      `AccessDenied (HTTP 403) on ListObjectVersions ${KEY} [requestId REQ123]: User is not authorized to perform: s3:ListBucketVersions`,
    );
    expect(deletes).toHaveLength(0);
  });

  it("DeleteObject AccessDenied (Object Lock / missing s3:DeleteObjectVersion) names the version", async () => {
    const denied = awsError("AccessDenied", 403, "Access Denied");
    const s = fakeS3({ versions: [{ Key: KEY, VersionId: "v1" }] }, { failDelete: denied });
    const e = (await s.storage.deleteTestObject(KEY).catch((x: unknown) => x)) as StorageDeleteError;
    expect(e).toMatchObject({ operation: "DeleteObject", key: KEY, versionId: "v1", code: "AccessDenied", httpStatus: 403 });
    expect(e.cause).toBe(denied);
  });
});
