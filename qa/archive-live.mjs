// Explicit opt-in only: creates four disposable public-photo QA samples,
// proves server persistence after closing the browser, then deletes ONLY those
// exact samples. Never reads a user's dataset/model or writes their workspace.
import { chromium } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import JSZip from "jszip";

if (process.env.NOI_LIVE_ARCHIVE_QA !== "1" || !process.env.NOI_QA_ACCESS_CODE_FILE)
  throw Error("Set NOI_LIVE_ARCHIVE_QA=1 and NOI_QA_ACCESS_CODE_FILE to run this disposable live-storage check.");
const base = process.env.NOI_QA_BASE_URL || "https://noi-ai.vercel.app";
if (new URL(base).hostname !== "noi-ai.vercel.app") throw Error("Unexpected production host");
const code = (await readFile(process.env.NOI_QA_ACCESS_CODE_FILE, "utf8")).trim();
if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw Error("Invalid access-code file");
const headers = { authorization: `Bearer ${code}`, origin: base };
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const source = await JSZip.loadAsync(await readFile("qa/test-dataset.zip"));
const dataset = JSON.parse(await source.file("dataset.json").async("string"));
const fixture = dataset.samples.find(sample => sample.videoFile && source.file(sample.videoFile));
if (!fixture) throw Error("Run qa/integration.mjs first to create a public-photo video fixture.");
const video = await source.file(fixture.videoFile).async("nodebuffer");
const mimeType = fixture.videoFile.endsWith(".mp4") ? "video/mp4" : "video/webm";
const chosen = new Map();
while (chosen.size < 4) {
  const label = `NOI_USER_${randomUUID()}`;
  const slot = createHash("sha256").update(label).digest().readUInt32BE(0) % 4;
  if (!chosen.has(slot)) chosen.set(slot, label);
}
const records = [...chosen.entries()].sort(([a], [b]) => a - b).map(([slot, labelId]) => ({
  ...fixture, id: `qa-${randomUUID()}`, labelId, label: `QA disposable storage ${slot + 1}`,
  createdAt: new Date().toISOString(), sessionId: "qa-storage-disposable", videoFile: undefined,
}));
async function request(params, init = {}) {
  const response = await fetch(`${base}/api/archive?${new URLSearchParams(params)}`, {
    ...init, headers: { ...headers, ...init.headers }, signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw Error(`Archive HTTP ${response.status} during ${init.method || "GET"}`);
  return response;
}
const created = [], report = { scope: "Disposable public-photo fixture; no user dataset/model or graph read/written", uploads: [], restoredAfterBrowserClose: [], cleanup: [] };
let browser;
try {
  report.storage = await (await request({ action: "storage" })).json();
  if (report.storage.bucketCount !== 4 || report.storage.buckets.some(bucket => !bucket.available))
    throw Error("Four storage buckets are not all readable by the server");
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext();
  const page = await context.newPage(); await page.goto(base, { waitUntil: "networkidle" });
  for (const [index, sample] of records.entries()) {
    const body = new FormData(); body.set("sample", JSON.stringify(sample));
    body.set("video", new Blob([video], { type: mimeType }), "clip.webm");
    // Register before the request: a timeout can still leave a successfully
    // written object. Finally checks/deletes only this generated exact ID.
    created.push(sample);
    const response = await request({ label: sample.labelId, id: sample.id }, { method: "POST", body });
    const acknowledgement = await response.json();
    if (acknowledgement.id !== sample.id || !acknowledgement.verified || acknowledgement.bucket !== index + 1)
      throw Error("Unverified or misrouted upload acknowledgement");
    report.uploads.push({ id: sample.id, bucket: acknowledgement.bucket, bytes: acknowledgement.bytes, sha256: acknowledgement.sha256 });
  }
  await browser.close(); browser = undefined;
  // A fresh browser/context has no old local storage, IndexedDB, or session.
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const fresh = await browser.newContext();
  const freshPage = await fresh.newPage(); await freshPage.goto(base, { waitUntil: "networkidle" });
  for (const [index, sample] of records.entries()) {
    const response = await fresh.request.get(`${base}/api/archive?${new URLSearchParams({ label: sample.labelId, id: sample.id })}`, { headers });
    if (!response.ok()) throw Error(`Readback HTTP ${response.status()}`);
    const bytes = await response.body();
    if (sha(bytes) !== report.uploads[index].sha256) throw Error("Readback checksum changed after browser close");
    const archive = await JSZip.loadAsync(bytes), manifest = JSON.parse(await archive.file("dataset.json").async("string"));
    const decoded = manifest.samples[0];
    if (manifest.samples.length !== 1 || decoded.id !== sample.id || decoded.labelId !== sample.labelId || sha(await archive.file(decoded.videoFile).async("nodebuffer")) !== sha(video))
      throw Error("Readback metadata/video differs from the public fixture");
    report.restoredAfterBrowserClose.push({ id: sample.id, bucket: index + 1, videoMatches: true });
  }
} finally {
  await browser?.close();
  for (const sample of created) {
    if (!sample.id.startsWith("qa-") || !sample.label.startsWith("QA disposable storage ")) throw Error("Refusing unexpected QA cleanup target");
    const response = await fetch(`${base}/api/archive?${new URLSearchParams({ label: sample.labelId, id: sample.id })}`, { method: "DELETE", headers, signal: AbortSignal.timeout(60000) });
    report.cleanup.push({ id: sample.id, status: response.status });
  }
  await writeFile("qa/archive-live-report.json", JSON.stringify(report, null, 2));
}
if (report.cleanup.some(result => result.status !== 200 && result.status !== 404)) throw Error("A disposable QA fixture still needs cleanup; see archive-live-report.json");
console.log("ARCHIVE_LIVE_PASS", JSON.stringify({ buckets: report.storage.bucketCount, verifiedUploads: report.uploads.length, restoredAfterBrowserClose: report.restoredAfterBrowserClose.length, cleaned: report.cleanup.length }));
