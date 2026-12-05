import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { Sample } from "../src/types.js";
import { packDataset, readDataset } from "../src/lib/dataset.js";
import { validateImport } from "../src/lib/storage.js";
import { VIDEO_GOAL } from "../src/lib/words.js";
import { workspaceRequest } from "../server/workspace.js";

import { ArchiveStorage, ArchiveConflictError, archiveBuckets, validArchiveId, validArchiveLabel, sampleDigest, CLIP_LIMIT, REQUEST_LIMIT } from "../server/archive-storage.js";
const noCache = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: noCache });
const SESSION_COOKIE = "__Secure-noi_archive";
const SESSION_TTL = 30 * 24 * 60 * 60;

function sessionSignature(payload: string, hash: string) {
  return createHmac("sha256", Buffer.from(hash, "hex"))
    .update(`noi-archive:${payload}`)
    .digest("hex");
}

function validSession(request: Request, hash: string) {
  const value = (request.headers.get("cookie") ?? "")
    .split(/;\s*/)
    .find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))
    ?.slice(SESSION_COOKIE.length + 1);
  const parts = /^(\d{10,12})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(
    value ?? "",
  );
  if (!parts || Number(parts[1]) <= Math.floor(Date.now() / 1000)) return false;
  return timingSafeEqual(
    Buffer.from(parts[3], "hex"),
    Buffer.from(sessionSignature(`${parts[1]}.${parts[2]}`, hash), "hex"),
  );
}

function sessionResponse(connected: boolean, hash: string) {
  const payload = `${Math.floor(Date.now() / 1000) + SESSION_TTL}.${randomBytes(16).toString("hex")}`;
  const value = connected
    ? `${payload}.${sessionSignature(payload, hash)}`
    : "";
  return Response.json(
    { connected },
    {
      headers: {
        ...noCache,
        "Set-Cookie": `${SESSION_COOKIE}=${value}; Path=/api/archive; Max-Age=${connected ? SESSION_TTL : 0}; Secure; HttpOnly; SameSite=Strict`,
      },
    },
  );
}

function validKey(request: Request, hash: string) {
  const auth = request.headers.get("authorization") ?? "";
  if (!/^Bearer [A-Za-z0-9_-]{43}$/.test(auth) || !/^[a-f0-9]{64}$/.test(hash))
    return false;
  return timingSafeEqual(
    createHash("sha256").update(auth.slice(7)).digest(),
    Buffer.from(hash, "hex"),
  );
}

function missing(error: unknown) {
  return (
    (error as { statusCode?: number; status?: number })?.statusCode === 404 ||
    (error as { status?: number })?.status === 404
  );
}

async function validVideo(file: File) {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (file.type.startsWith("video/webm"))
    return (
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    );
  if (file.type.startsWith("video/mp4"))
    return String.fromCharCode(...bytes.slice(4, 8)) === "ftyp";
  return false;
}

export default {
  async fetch(request: Request) {
    const hash = process.env.NOI_CLOUD_KEY_SHA256;
    const accessToken = process.env.NOI_HF_ACCESS_TOKEN;
    let names: string[];
    try { names = archiveBuckets(process.env.NOI_HF_BUCKETS, process.env.NOI_HF_BUCKET); }
    catch { return json({ error: "Kho mẫu chưa được cấu hình đúng." }, 503); }
    if (!hash || !/^[a-f0-9]{64}$/.test(hash) || !accessToken)
      return json({ error: "Kho mẫu chưa được kết nối." }, 503);
    const url = new URL(request.url);
    const action = url.searchParams.get("action");
    const key = validKey(request, hash);
    const session = validSession(request, hash);
    const origin = request.headers.get("origin");
    if (
      request.method !== "GET" &&
      ((origin && origin !== url.origin) ||
        request.headers.get("sec-fetch-site") === "cross-site")
    )
      return json({ error: "Yêu cầu kho phải đến từ Nối." }, 403);
    if (action === "session" && request.method === "GET")
      return json({ connected: session });
    if (action === "connect" && request.method === "POST") {
      return key
        ? sessionResponse(true, hash)
        : json({ error: "Mã kho không đúng." }, 401);
    }
    if (action === "disconnect" && request.method === "POST")
      return sessionResponse(false, hash);
    if (!key && !session)
      return json(
        { error: "Kết nối kho đã hết hạn hoặc mã kho không đúng." },
        401,
      );

    if (action === "workspace") return workspaceRequest(request, names[0], accessToken);
    const storage = new ArchiveStorage(names, accessToken);
    const label = url.searchParams.get("label") ?? "";
    const id = url.searchParams.get("id");
    try {
      if (action === "storage" && request.method === "GET") return json(await storage.status());
      if (action === "inventory" && request.method === "GET") return json({ labels: await storage.inventory() });
      if (!validArchiveLabel(label) || (id !== null && !validArchiveId(id)))
        return json({ error: "Nhãn hoặc mã mẫu không hợp lệ." }, 400);
      if (request.method === "GET") {
        if (!id) {
          const [samples, completed] = await Promise.all([storage.entries(label), storage.completions()]);
          return json({ samples, completed, goal: VIDEO_GOAL, storage: { bucketCount: names.length, retention: "until-explicit-delete", sharedQuota: true } });
        }
        const archive = await storage.clip(label, id);
        if (!archive) return json({ error: "Không tìm thấy mẫu." }, 404);
        return new Response(archive, { headers: { ...noCache, "Content-Type": "application/zip" } });
      }
      if (request.method === "DELETE" && id) {
        const rows = await storage.entries(label);
        if (!rows.some(row => row.id === id) && !(await storage.deleted(label, id))) return json({ error: "Không tìm thấy mẫu." }, 404);
        await storage.remove(label, id);
        const remaining = (await storage.entries(label)).length;
        if (remaining >= VIDEO_GOAL) await storage.markComplete(label, remaining);
        return json({ id });
      }
      if (request.method !== "POST" || !id) return json({ error: "Thao tác không hợp lệ." }, 405);
      if (Number(request.headers.get("content-length") ?? 0) > REQUEST_LIMIT)
        return json({ error: "Mẫu quá lớn. Quay clip ngắn hơn." }, 413);
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > REQUEST_LIMIT) return json({ error: "Mẫu quá lớn." }, 413);
      let sample: Sample;
      try {
        const form = await new Response(bytes, { headers: { "Content-Type": request.headers.get("content-type") ?? "" } }).formData();
        const record = form.get("sample"), video = form.get("video");
        if (typeof record !== "string" || !(video instanceof File) || !video.size || !(await validVideo(video))) throw new Error();
        const raw = JSON.parse(record);
        if (raw?.id !== id || raw.labelId !== label) throw new Error();
        [sample] = validateImport({ schema: 1, samples: [raw] }, new Set([label]));
        sample.videoBlob = video;
      } catch { return json({ error: "Video hoặc dữ liệu tay không hợp lệ." }, 400); }
      if (await storage.deleted(label, id)) return json({ error: "Mẫu này đã bị xóa khỏi kho. Quay mẫu mới để tiếp tục." }, 410);
      const contentDigest = await sampleDigest(sample);
      let existing = await storage.clip(label, id);
      if (existing) {
        let decoded: Sample[];
        try { decoded = await readDataset(new File([existing], "clip.zip"), new Set([label])); }
        catch (error) {
          // Retry an interrupted write only at the exact content-addressed key
          // requested by this clip. Never repair/replace a legacy or valid clip.
          if (!(await storage.canRepair(label, id, contentDigest))) throw error;
          existing = null; decoded = [];
        }
        if (existing && (decoded.length !== 1 || decoded[0].id !== id || decoded[0].labelId !== label || await sampleDigest(decoded[0]) !== contentDigest))
          return json({ error: "Mã mẫu đã có nội dung khác trên kho. Bản cũ được giữ nguyên." }, 409);
      }
      if (existing) {
        const rows = await storage.entries(label);
        if (rows.length >= VIDEO_GOAL) await storage.markComplete(label, rows.length);
        return json({ id, exists: true, verified: true, bytes: existing.size, complete: rows.length >= VIDEO_GOAL });
      }
      const archive = await packDataset([sample], true);
      if (archive.size > CLIP_LIMIT) return json({ error: "Gói mẫu vượt 3,5 MB. Quay clip ngắn hơn; bản trên máy vẫn được giữ." }, 413);
      const receipt = await storage.upload(label, id, archive, contentDigest);
      if (await storage.deleted(label, id)) {
        await storage.remove(label, id);
        return json({ error: "Mẫu đã bị xóa trong lúc gửi." }, 410);
      }
      // A second concurrent writer cannot overwrite this immutable file. Detect
      // conflicting logical IDs before acknowledging either content as saved.
      await storage.clip(label, id);
      const count = (await storage.entries(label)).length;
      if (count >= VIDEO_GOAL) await storage.markComplete(label, count);
      return json({ id, verified: true, bytes: archive.size, complete: count >= VIDEO_GOAL, ...receipt }, 201);
    } catch (error) {
      if (error instanceof ArchiveConflictError) return json({ error: error.message }, 409);
      if (missing(error)) return json({ error: "Không tìm thấy mẫu." }, 404);
      return json({ error: "Kho chưa xác nhận dữ liệu. Mẫu trên máy vẫn được giữ để thử lại." }, 502);
    }
  },
};
