import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { fixtureSequence } from "../../src/lib/fixtures";
import type { Sample } from "../../src/types";

const remote = vi.hoisted(() => ({ files: new Map<string, Blob>(), writes: [] as string[], deletes: [] as string[], dropWrites: false, corruptWrites: false }));
vi.mock("@huggingface/hub", () => ({
  async *listFiles({ repo, path }: { repo: { name: string }; path: string }) {
    const prefix = `${repo.name}\n`, folder = path ? path.replace(/\/$/, "") + "/" : "";
    const directories = new Set<string>();
    for (const [key, blob] of remote.files) {
      if (!key.startsWith(prefix + folder)) continue;
      const file = key.slice(prefix.length), rest = file.slice(folder.length);
      if (rest.includes("/")) directories.add(folder + rest.split("/")[0]);
      else yield { type: "file", path: file, size: blob.size };
    }
    for (const directory of directories) yield { type: "directory", path: directory };
  },
  async downloadFile({ repo, path }: { repo: { name: string }; path: string }) { return remote.files.get(`${repo.name}\n${path}`) ?? null; },
  async uploadFiles({ repo, files }: { repo: { name: string }; files: { path: string; content: Blob }[] }) {
    for (const file of files) {
      const key = `${repo.name}\n${file.path}`; remote.writes.push(key);
      if (!remote.dropWrites) remote.files.set(key, remote.corruptWrites ? new Blob(["truncated"]) : file.content);
    }
  },
  async deleteFiles({ repo, paths }: { repo: { name: string }; paths: string[] }) {
    for (const path of paths) { const key = `${repo.name}\n${path}`; remote.deletes.push(key); remote.files.delete(key); }
  },
}));
import archive from "../../api/archive";
import { ArchiveStorage, archiveBuckets, sampleDigest } from "../../server/archive-storage";
import { packDataset } from "../../src/lib/dataset";

const names = ["test/original", "test/video-02", "test/video-03", "test/video-04"];
const code = "a".repeat(43), headers = { authorization: `Bearer ${code}`, origin: "https://noi.example" };
function sample(id = "sample", labelId = "NOI0001"): Sample {
  return { id, labelId, label: "ký hiệu", schema: 1, sessionId: "session-one", createdAt: "2026-12-05T00:00:00.000Z", durationMs: 2950,
    frames: fixtureSequence().map((frame, i) => ({ ...frame, ...(i === 0 ? { recoveryRotation: 90 as const } : {}) })), trackingVariant: "full", trackingPolicy: "mediapipe-rotation-recovery-v1", aspect: 16 / 9,
    videoBlob: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3])], { type: "video/webm" }) };
}
const endpoint = (s: Sample) => `https://noi.example/api/archive?label=${s.labelId}&id=${s.id}`;
async function post(s: Sample) {
  const { videoBlob, ...metadata } = s, body = new FormData();
  body.set("sample", JSON.stringify(metadata)); body.set("video", videoBlob!, "clip.webm");
  return archive.fetch(new Request(endpoint(s), { method: "POST", headers, body }));
}
beforeEach(() => {
  remote.files.clear(); remote.writes.length = 0; remote.deletes.length = 0; remote.dropWrites = false; remote.corruptWrites = false;
  vi.stubEnv("NOI_CLOUD_KEY_SHA256", createHash("sha256").update(code).digest("hex"));
  vi.stubEnv("NOI_HF_ACCESS_TOKEN", "test-only"); vi.stubEnv("NOI_HF_BUCKET", names[0]); vi.stubEnv("NOI_HF_BUCKETS", names.join(","));
});

describe("four-bucket durable archive", () => {
  it("keeps the original bucket first and refuses an invalid or expanded configuration", () => {
    expect(archiveBuckets(names.slice(1).join(","), names[0])).toEqual(names);
    expect(() => archiveBuckets([...names, "test/fifth"].join(","))).toThrow();
    expect(() => archiveBuckets("https://example.com/bucket")).toThrow();
  });
  it("routes four labels across four private stores and reads them in new requests", async () => {
    for (let i = 0; i < names.length; i++) {
      const s = sample(`sample-${i}`, `NOI000${i + 1}`), response = await post(s);
      expect(response.status).toBe(201);
      const ack = await response.json(); expect(ack).toMatchObject({ id: s.id, verified: true, bucket: i + 1 });
      expect(ack.sha256).toMatch(/^[a-f0-9]{64}$/);
      const restored = await archive.fetch(new Request(endpoint(s), { headers }));
      expect(restored.status).toBe(200); expect((await restored.blob()).size).toBe(ack.bytes);
    }
    const inventory = await archive.fetch(new Request("https://noi.example/api/archive?action=inventory", { headers }));
    expect(await inventory.json()).toEqual({ labels: ["NOI0001", "NOI0002", "NOI0003", "NOI0004"] });
    const state = await (await archive.fetch(new Request("https://noi.example/api/archive?action=storage", { headers }))).json();
    expect(state.bucketCount).toBe(4); expect(state.buckets.every((b: { available: boolean }) => b.available)).toBe(true);
    expect(remote.deletes).toEqual([]);
  });
  it("reads a legacy clip without migrating or removing it", async () => {
    const s = sample("legacy", "NOI0004"), key = `${names[0]}\nclips/${s.labelId}/${s.id}.zip`;
    remote.files.set(key, await packDataset([s], true));
    expect((await archive.fetch(new Request(endpoint(s), { headers }))).status).toBe(200);
    expect(await (await post(s)).json()).toMatchObject({ id: s.id, exists: true, verified: true });
    expect(remote.files.size).toBe(1); expect(remote.files.has(key)).toBe(true); expect(remote.deletes).toEqual([]);
  });
  it("rejects missing or truncated readback instead of confirming a false backup", async () => {
    remote.dropWrites = true;
    expect((await post(sample())).status).toBe(502); expect(remote.files.size).toBe(0);
    remote.dropWrites = false; remote.corruptWrites = true;
    expect((await post(sample())).status).toBe(502);
    expect(remote.deletes).toEqual([]);
    remote.corruptWrites = false;
    expect((await post(sample())).status).toBe(201);
    expect(remote.files.size).toBe(1);
  });
  it("accepts identical retries but preserves the original when the ID is reused", async () => {
    const first = sample(); expect((await post(first)).status).toBe(201);
    const snapshot = [...remote.files.entries()];
    expect((await post(first)).status).toBe(200);
    const changed = { ...first, videoBlob: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 9])], { type: "video/webm" }) };
    expect((await post(changed)).status).toBe(409);
    expect([...remote.files.entries()]).toEqual(snapshot); expect(remote.deletes).toEqual([]);
  });
  it("preserves both contents of a conflicting concurrent logical ID", async () => {
    const first = sample(), changed = { ...first, label: "khác" }, store = new ArchiveStorage(names, "test-only");
    await store.upload(first.labelId, first.id, await packDataset([first], true), await sampleDigest(first));
    await store.upload(changed.labelId, changed.id, await packDataset([changed], true), await sampleDigest(changed));
    expect(remote.files.size).toBe(2);
    expect((await archive.fetch(new Request(endpoint(first), { headers }))).status).toBe(409);
    expect(remote.files.size).toBe(2); expect(remote.deletes).toEqual([]);
  });
  it("requires a verified explicit deletion and blocks stale queued uploads", async () => {
    const s = sample("delete-me", "NOI0003"); await post(s);
    remote.dropWrites = true;
    expect((await archive.fetch(new Request(endpoint(s), { method: "DELETE", headers }))).status).toBe(502);
    expect(remote.deletes).toEqual([]);
    remote.dropWrites = false;
    expect((await archive.fetch(new Request(endpoint(s), { method: "DELETE", headers }))).status).toBe(200);
    expect((await post(s)).status).toBe(410);
    expect((await archive.fetch(new Request(endpoint(s), { headers }))).status).toBe(404);
    expect([...remote.files.keys()]).toEqual([`${names[0]}\ndeleted/${s.labelId}/${s.id}.json`]);
  });
  it("treats 30 clips as a collection goal rather than deleting or blocking clip 31", async () => {
    const s = sample("clip-31");
    for (let i = 0; i < 30; i++) remote.files.set(`${names[0]}\nclips/${s.labelId}/old-${i}.zip`, new Blob(["legacy"]));
    const response = await post(s); expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ verified: true, complete: true });
    expect((await new ArchiveStorage(names, "test-only").entries(s.labelId)).length).toBe(31);
    expect(remote.deletes).toEqual([]);
  });
});
