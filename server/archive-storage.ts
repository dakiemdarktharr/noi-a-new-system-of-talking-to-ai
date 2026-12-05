import { createHash } from "node:crypto";
import { deleteFiles, downloadFile, listFiles, uploadFiles } from "@huggingface/hub";
import type { Sample } from "../src/types.js";
import { isCustomWordId } from "../src/lib/words.js";
import { readDataset } from "../src/lib/dataset.js";

export const CLIP_LIMIT = 3_500_000;
export const REQUEST_LIMIT = 4_000_000;
const missing = (error: unknown) => (error as { statusCode?: number })?.statusCode === 404 || (error as { status?: number })?.status === 404;
export const validArchiveId = (id: string) => /^[a-zA-Z0-9_-]{1,100}$/.test(id);
export const validArchiveLabel = (label: string) => label === "NO_SIGN" || /^NOI\d{4}$/.test(label) || isCustomWordId(label);
const clipName = (path: string) => /^([a-zA-Z0-9_-]{1,100})(?:~([a-f0-9]{64}))?\.zip$/.exec(path.split("/").at(-1) ?? "");
export class ArchiveConflictError extends Error {}

/** Ordered, stable routing; the original bucket remains the control bucket. */
export function archiveBuckets(raw?: string, legacy?: string): string[] {
  const names = [...new Set([legacy, ...(raw?.split(",") ?? [])].map(name => name?.trim()).filter((name): name is string => !!name))];
  if (!names.length || names.length > 4 || names.some(name => !/^[\w.-]+\/[\w.-]+$/.test(name)))
    throw new Error("Cấu hình kho video không hợp lệ.");
  return names;
}

export function bucketIndex(label: string, count: number) {
  const numeric = /^NOI(\d{4})$/.exec(label);
  if (numeric) return (Math.max(1, Number(numeric[1])) - 1) % count;
  return createHash("sha256").update(label).digest().readUInt32BE(0) % count;
}

const digest = async (blob: Blob) => createHash("sha256").update(new Uint8Array(await blob.arrayBuffer())).digest("hex");

/** Ignore ZIP timestamps and local backup flags when checking an idempotent retry. */
export async function sampleDigest(sample: Sample) {
  if (!sample.videoBlob) throw new Error("Mẫu không có video.");
  const metadata = JSON.stringify({
    schema: sample.schema, id: sample.id, labelId: sample.labelId, label: sample.label,
    sessionId: sample.sessionId, createdAt: sample.createdAt, frames: sample.frames,
    aspect: sample.aspect, trackingVariant: sample.trackingVariant, trackingPolicy: sample.trackingPolicy, gestureKind: sample.gestureKind,
  }, (_key, value: unknown) => typeof value === "number" ? Math.round(value * 1e6) / 1e6 : value);
  return createHash("sha256").update(metadata).update(new Uint8Array(await sample.videoBlob.arrayBuffer())).digest("hex");
}

export class ArchiveStorage {
  private readonly deadline = AbortSignal.timeout(23_000);
  readonly names: string[];
  private readonly accessToken: string;
  constructor(names: string[], accessToken: string) {
    this.names = names;
    this.accessToken = accessToken;
  }

  private credentials(name: string) {
    return {
      repo: { type: "bucket" as const, name }, accessToken: this.accessToken,
      fetch: (input: string | URL | Request, init?: RequestInit) => fetch(input, {
        ...init, signal: init?.signal ? AbortSignal.any([init.signal, this.deadline]) : this.deadline,
      }),
    };
  }

  private async list(name: string, path: string) {
    const rows: { path: string; type: string; size: number }[] = [];
    try {
      for await (const row of listFiles({ ...this.credentials(name), path, recursive: false }))
        rows.push({ path: row.path, type: row.type, size: row.type === "file" ? row.size : 0 });
    } catch (error) { if (!missing(error) || !path) throw error; }
    return rows;
  }

  private async get(name: string, path: string) {
    try { return await downloadFile({ ...this.credentials(name), path }); }
    catch (error) { if (missing(error)) return null; throw error; }
  }

  async putVerified(name: string, path: string, content: Blob) {
    await uploadFiles({ ...this.credentials(name), files: [{ path, content }] });
    const stored = await this.get(name, path);
    if (!stored || stored.size !== content.size || await digest(stored) !== await digest(content))
      throw new Error("Kho chưa xác nhận đầy đủ nội dung đã gửi.");
    return digest(content);
  }

  async inventory() {
    const rows = await Promise.all(this.names.map(name => this.list(name, "clips")));
    return [...new Set(rows.flat().filter(row => row.type === "directory")
      .map(row => row.path.replace(/\/$/, "").split("/").at(-1) ?? "")
      .filter(validArchiveLabel))].sort();
  }

  async deleted(label: string, id: string) {
    return !!(await this.get(this.names[0], `deleted/${label}/${id}.json`));
  }

  async entries(label: string) {
    const [groups, deleted] = await Promise.all([
      Promise.all(this.names.map(name => this.list(name, `clips/${label}`))),
      this.list(this.names[0], `deleted/${label}`),
    ]);
    const removed = new Set(deleted.map(row => row.path.split("/").at(-1)?.replace(/\.json$/, "")));
    const found = new Map<string, { id: string; bytes: number; bucket: number }>();
    groups.forEach((rows, index) => rows.forEach(row => {
      const filename = clipName(row.path);
      const id = filename?.[1];
      if (row.type === "file" && id && !removed.has(id) && !found.has(id))
        found.set(id, { id, bytes: row.size, bucket: index + 1 });
    }));
    return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async completions() {
    const groups = await Promise.all(this.names.map(name => this.list(name, "completed")));
    return [...new Set(groups.flat().filter(row => row.type === "file" && row.path.endsWith(".json"))
      .map(row => row.path.split("/").at(-1)!.slice(0, -5)).filter(validArchiveLabel))].sort();
  }

  async clip(label: string, id: string) {
    if (await this.deleted(label, id)) return null;
    const groups = await Promise.all(this.names.map(name => this.list(name, `clips/${label}`)));
    const paths = groups.flatMap((rows, index) => rows.filter(row => row.type === "file" && clipName(row.path)?.[1] === id)
      .map(row => ({ name: this.names[index], path: row.path })));
    let selected: Blob | null = null, identity: string | undefined;
    for (const { name, path } of paths) {
      const blob = await this.get(name, path);
      if (!blob) continue;
      if (blob.size > CLIP_LIMIT) throw new Error("Mẫu trong kho vượt giới hạn đọc.");
      if (paths.length > 1) {
        const decoded = await readDataset(new File([blob], "clip.zip"), new Set([label]));
        if (decoded.length !== 1 || decoded[0].id !== id || decoded[0].labelId !== label) throw new Error("Mẫu trong kho không khớp mã.");
        const current = await sampleDigest(decoded[0]);
        if (identity && identity !== current) throw new ArchiveConflictError("Có hai nội dung khác nhau cùng mã mẫu. Cả hai được giữ trên kho; hãy kiểm tra trước khi xóa.");
        identity = current;
      }
      selected ??= blob;
    }
    return selected;
  }

  async upload(label: string, id: string, archive: Blob, contentDigest: string) {
    const index = bucketIndex(label, this.names.length);
    // Content-addressed files preserve both concurrent writers instead of
    // overwriting a previously acknowledged clip with a reused logical ID.
    const sha256 = await this.putVerified(this.names[index], `clips/${label}/${id}~${contentDigest}.zip`, archive);
    return { bucket: index + 1, sha256 };
  }

  async canRepair(label: string, id: string, contentDigest: string) {
    const target = this.names[bucketIndex(label, this.names.length)];
    const groups = await Promise.all(this.names.map(name => this.list(name, `clips/${label}`)));
    const copies = groups.flatMap((rows, index) => rows.filter(row => row.type === "file" && clipName(row.path)?.[1] === id)
      .map(row => ({ name: this.names[index], hash: clipName(row.path)?.[2] })));
    return copies.length === 1 && copies[0].name === target && copies[0].hash === contentDigest;
  }

  async markComplete(label: string, videos: number) {
    await this.putVerified(this.names[bucketIndex(label, this.names.length)], `completed/${label}.json`,
      new Blob([JSON.stringify({ labelId: label, videos })], { type: "application/json" }));
  }

  /** Only explicit DELETE requests call this. A verified tombstone defeats stale retries. */
  async remove(label: string, id: string) {
    await this.putVerified(this.names[0], `deleted/${label}/${id}.json`,
      new Blob([JSON.stringify({ id, labelId: label, deletedAt: new Date().toISOString() })], { type: "application/json" }));
    await Promise.all(this.names.map(async name => {
      const rows = await this.list(name, `clips/${label}`);
      const paths = rows.filter(row => row.type === "file" && clipName(row.path)?.[1] === id).map(row => row.path);
      if (await this.get(name, `completed/${label}.json`)) paths.push(`completed/${label}.json`);
      if (paths.length) await deleteFiles({ ...this.credentials(name), paths });
    }));
  }

  async status() {
    const checks = await Promise.allSettled(this.names.map(name => this.list(name, "")));
    return {
      bucketCount: this.names.length,
      retention: "until-explicit-delete" as const,
      sharedQuota: true,
      buckets: checks.map((result, index) => ({ name: this.names[index], available: result.status === "fulfilled" })),
    };
  }
}
