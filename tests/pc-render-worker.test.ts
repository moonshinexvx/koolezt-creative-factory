import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainError, planRenderFiles, recipeToRenderInput, SERVER_RENDER_WORKER_ID } from "@koolezt/domain";
import type { PlanRenderRecipe } from "@koolezt/domain";
import { DesktopCompositionProvider, InMemoryPlanRenderJobStore, InMemoryRenderSettingsStore, InMemoryRenderWorkerIdentityStore } from "@koolezt/infrastructure";
import { buildPlanVideoArguments, FfprobeMediaInspector, LocalStorageProvider, PlanVideoRenderer } from "@koolezt/media";
import { RenderWorkerClient } from "../apps/render-worker/src/client.js";
import { renderJob } from "../apps/render-worker/src/job.js";
import { captionFfmpegPath } from "./support/ffmpeg.js";
import { execFileSync } from "node:child_process";
import { detectEncoder, detectTools } from "../apps/render-worker/src/renderer.js";
import type { PlanJobManifest } from "../apps/render-worker/src/types.js";
import { expectedPlanVideoMs, registerPlanRenderRoutes } from "../apps/api/src/plan-render-routes.js";

const roots: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const file = (name: string, extension = "jpg") => ({ storageKey: `k/${name}.${extension}`, sha256: sha(Buffer.from(name)), extension, byteSize: name.length });
const recipe: PlanRenderRecipe = {
  version: 1, title: "Porch sign", hookText: "Hook", ctaText: "Shop now", targetDurationMs: 15_000, style: "PHOTO_MOTION",
  scenes: [
    { file: file("a"), width: 1200, height: 1500, motion: "ZOOM_IN", caption: "One", durationMs: 7_500, focusX: 0.3, focusY: 0.6, punch: true },
    { file: file("a"), width: 1200, height: 1500, motion: "PAN_LEFT", caption: "Two", durationMs: 4_000, transition: "FLASH" },
    { file: file("clip", "mp4"), width: 1080, height: 1920, motion: "DRIFT", caption: "Three", durationMs: 3_500, fullFrame: true, clipStartMs: 500 }
  ],
  voice: { file: file("voice", "mp3"), durationMs: 12_000 }, music: { file: file("music", "mp3") }
};
const config = (dataRoot: string) => ({ serverUrl: "http://127.0.0.1:3100", workerId: "pc-1", workerVersion: "2.0.0", token: "worker-secret", ffmpegPath: "ffmpeg", ffprobePath: "ffprobe", dataRoot, cacheMaxBytes: 1024 * 1024, threads: 4 });
const manifest = (files: PlanJobManifest["files"] = []): PlanJobManifest => ({ protocolVersion: "render-worker/v1", jobId: "job-1", videoId: "video-1", leaseToken: "lease-token-0123456789", leaseMs: 120_000, recipe, expectedDurationMs: 15_000, files });
async function scratch(name: string) { const root = await mkdtemp(join(tmpdir(), `${name}-`)); roots.push(root); return root; }

describe("render recipe", () => {
  it("lists each file once and turns the recipe into the same renderer input the server uses", () => {
    expect(planRenderFiles(recipe).map((item) => item.storageKey)).toEqual(["k/a.jpg", "k/clip.mp4", "k/voice.mp3", "k/music.mp3"]);
    const paths = Object.fromEntries(planRenderFiles(recipe).map((item) => [item.sha256, `/tmp/${item.storageKey}`]));
    const input = recipeToRenderInput(recipe, paths);
    expect(input.scenes[0]).toMatchObject({ photoPath: "/tmp/k/a.jpg", focusX: 0.3, focusY: 0.6, punch: true });
    expect(input.scenes[2]).toMatchObject({ photoPath: "/tmp/k/clip.mp4", fullFrame: true, clip: { startMs: 500 } });
    expect(input).toMatchObject({ voicePath: "/tmp/k/voice.mp3", musicPath: "/tmp/k/music.mp3", voiceDurationMs: 12_000 });
    expect(() => recipeToRenderInput(recipe, {})).toThrow(DomainError);
    expect(() => recipeToRenderInput({ ...recipe, version: 2 } as unknown as PlanRenderRecipe, paths)).toThrow(/newer render worker/);
  });

  it("encodes on the NVIDIA card when asked and on the processor otherwise", () => {
    const scenes = [{ photoPath: "p.jpg", photoWidth: 1080, photoHeight: 1920, motion: "DRIFT" as const, caption: "", durationMs: 5_000, fullFrame: true }];
    const base = { scenes, sceneMs: [5_000], totalMs: 5_000, voicePath: "v.mp3", outputPath: "o.mp4", fontPath: "f.ttf", textLayers: [], threads: 2 };
    const gpu = buildPlanVideoArguments({ ...base, videoEncoder: "h264_nvenc" });
    expect(gpu.slice(gpu.indexOf("-c:v"), gpu.indexOf("-c:v") + 2)).toEqual(["-c:v", "h264_nvenc"]);
    expect(gpu).not.toContain("-crf");
    const cpu = buildPlanVideoArguments(base);
    expect(cpu.slice(cpu.indexOf("-c:v"), cpu.indexOf("-c:v") + 2)).toEqual(["-c:v", "libx264"]);
  });

  it("expects the video length the renderer will make: longer than the target when the voice runs long", () => {
    const job = { recipe } as never;
    expect(expectedPlanVideoMs(job)).toBe(15_000);
    expect(expectedPlanVideoMs({ recipe: { ...recipe, voice: { ...recipe.voice, durationMs: 30_000 } } } as never)).toBeGreaterThan(15_000);
  });
});

describe("plan render job store", () => {
  it("gives a job to one worker at a time, and to another only when the lease runs out", async () => {
    let now = new Date("2026-12-08T10:00:00Z");
    const store = new InMemoryPlanRenderJobStore(() => now);
    const job = await store.ensure({ videoId: "v1", operationKey: "plan:render:v1:a", recipe });
    expect(await store.ensure({ videoId: "v1", operationKey: "plan:render:v1:a", recipe })).toMatchObject({ id: job.id });
    const first = (await store.claim("pc-1", 60_000))!;
    expect(first.job).toMatchObject({ state: "CLAIMED", workerId: "pc-1" });
    expect(await store.claim("pc-2", 60_000)).toBeUndefined();
    await expect(store.progress(job.id, "pc-1", "wrong-token", "Rendering", 30)).rejects.toMatchObject({ code: "PLAN_RENDER_LEASE_INVALID" });
    expect(await store.progress(job.id, "pc-1", first.leaseToken, "Rendering", 30)).toMatchObject({ state: "RENDERING", progressPercent: 30 });
    now = new Date(now.getTime() + 61_000);
    const second = (await store.claim("pc-2", 60_000))!;
    expect(second.job.workerId).toBe("pc-2");
    await expect(store.renew(job.id, "pc-1", first.leaseToken, 60_000)).rejects.toMatchObject({ code: "PLAN_RENDER_LEASE_INVALID" });
    const done = await store.succeed(job.id, "pc-2", second.leaseToken, { assetId: "out", sha256: "f".repeat(64), durationMs: 15_000 });
    expect(done).toMatchObject({ state: "SUCCEEDED", outputAssetId: "out", serverAttempts: 0 });
    // Finished jobs are never handed out again.
    now = new Date(now.getTime() + 10 * 60_000);
    expect(await store.claim("pc-3", 60_000)).toBeUndefined();
    expect(await store.claimForServer(job.id, 60_000)).toBeUndefined();
  });

  it("lets the server take a job the PC failed, counts its tries, and never lets the PC take a failed job", async () => {
    const store = new InMemoryPlanRenderJobStore();
    const job = await store.ensure({ videoId: "v1", operationKey: "plan:x", recipe });
    const pc = (await store.claim("pc-1", 60_000))!;
    await store.fail(job.id, "pc-1", pc.leaseToken, "PC_RENDER_FAILED", "no GPU");
    expect(await store.claim("pc-1", 60_000)).toBeUndefined();
    const server = (await store.claimForServer(job.id, 60_000))!;
    expect(server.job).toMatchObject({ workerId: SERVER_RENDER_WORKER_ID, serverAttempts: 1, state: "CLAIMED" });
    expect(server.job.failureMessage).toBeUndefined();
    // Interrupted by a restart: the server takes its own job again straight away.
    const again = (await store.claimForServer(job.id, 60_000))!;
    expect(again.job.serverAttempts).toBe(2);
    const waiting = await store.release(job.id, SERVER_RENDER_WORKER_ID, again.leaseToken, "ffmpeg crashed");
    expect(waiting).toMatchObject({ state: "WAITING", failureMessage: "ffmpeg crashed", serverAttempts: 2 });
    expect(waiting.workerId).toBeUndefined();
    const last = (await store.claimForServer(job.id, 60_000))!;
    await store.fail(job.id, SERVER_RENDER_WORKER_ID, last.leaseToken, "VIDEO_RENDER_FAILED", "broken");
    // A job the server itself failed stays failed.
    expect(await store.claimForServer(job.id, 60_000)).toBeUndefined();
    expect(await store.latestForVideos(["v1"])).toHaveLength(1);
  });
});

describe("PC render worker", () => {
  it("tries the NVIDIA encoder first and falls back to the processor", async () => {
    const calls: string[] = [];
    const runner = vi.fn(async (_path: string, args: readonly string[]) => { calls.push(String(args[args.indexOf("-c:v") + 1])); if (calls.at(-1) !== "libx264") throw new Error("unavailable"); return { stdout: "" }; });
    await expect(detectEncoder("ffmpeg", undefined, runner)).resolves.toBe("libx264");
    expect(calls).toEqual(["h264_nvenc", "libx264"]);
    await expect(detectEncoder("ffmpeg", "h264_nvenc", async () => ({ stdout: "" }))).resolves.toBe("h264_nvenc");
  });

  it("refuses an FFmpeg without drawtext, since captions would be missing", async () => {
    const root = await scratch("font");
    const font = join(root, "font.ttf");
    await writeFile(font, "x");
    await expect(detectTools("ffmpeg", "ffprobe", font, async () => ({ stdout: " ... scale  V->V  Scale the input video\n" }))).rejects.toThrow(/drawtext/);
    await expect(detectTools("ffmpeg", "ffprobe", font, async () => ({ stdout: " T.C drawtext  V->V  Draw text\n" }))).resolves.toBeUndefined();
    await expect(detectTools("ffmpeg", "ffprobe", join(root, "missing.ttf"), async () => ({ stdout: "" }))).rejects.toThrow(/font/);
  });

  it("downloads a job's files with the lease, checks each checksum, and reuses the cache", async () => {
    const root = await scratch("worker-download");
    const bytes = new TextEncoder().encode("photo-bytes");
    let headers: Record<string, string> = {};
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => { headers = init?.headers as Record<string, string>; return new Response(bytes); });
    const client = new RenderWorkerClient(config(root), fetchMock as typeof fetch);
    const item = { sha256: sha(bytes), extension: "jpg", byteSize: bytes.byteLength, downloadPath: `/api/render-worker/v1/plan-jobs/job-1/files/${sha(bytes)}` };
    const path = await client.download(manifest([item]), item);
    await client.download(manifest([item]), item);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await readFile(path))).toEqual(bytes);
    expect(headers).toMatchObject({ authorization: "Bearer worker-secret", "x-render-worker-id": "pc-1", "x-render-lease-token": "lease-token-0123456789" });
    const bad = { ...item, sha256: "0".repeat(64) };
    await expect(client.download(manifest([bad]), bad)).rejects.toThrow(/checksum/);
    await expect(client.download(manifest(), { ...item, sha256: "1".repeat(64), downloadPath: "https://elsewhere.example/x" })).rejects.toThrow(/cross-origin/);
  });

  it("uploads straight to S3 without sending the worker token there, then asks the server to check it", async () => {
    const root = await scratch("worker-upload");
    const output = join(root, "video.mp4");
    const bytes = Buffer.from("rendered video");
    await writeFile(output, bytes);
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input); requests.push(url);
      if (url.endsWith("/output/authorize")) return Response.json({ assetId: "final", url: "https://bucket.s3.amazonaws.com/final?signature=x", headers: { "content-type": "video/mp4" } });
      if (url.includes("bucket.s3")) { expect(init?.headers).not.toHaveProperty("authorization"); return new Response(null, { status: 200 }); }
      if (url.endsWith("/output/complete")) { expect(String(init?.body)).toContain('"assetId":"final"'); return Response.json({ state: "SUCCEEDED" }); }
      throw new Error(`unexpected ${url}`);
    });
    await expect(new RenderWorkerClient(config(root), fetchMock as typeof fetch).upload(manifest(), output)).resolves.toBe(sha(bytes));
    expect(requests.map((url) => new URL(url).pathname)).toEqual(["/api/render-worker/v1/plan-jobs/job-1/output/authorize", "/final", "/api/render-worker/v1/plan-jobs/job-1/output/complete"]);
  });

  it("still queues the old desktop jobs through their own provider", async () => {
    const job = { id: "job-1", projectId: "project", renderId: "render", operationKey: "compose:1", protocolVersion: "render-worker/v1", state: "WAITING" as const, inputSnapshot: {} as never, createdAt: "now", updatedAt: "now" };
    const store = { ensure: vi.fn(async () => job), get: vi.fn(async () => job) };
    const provider = new DesktopCompositionProvider(store as never, {} as never);
    const result = await provider.submit({ snapshot: {} as never, sceneAssets: [], narration: {} as never, captionTimings: [], marketingOverlays: [], cta: "CTA", compositionStyleKey: "style", target: { width: 1080, height: 1920, durationMs: 15000 } }, { projectId: "project", targetId: "render", operationKey: "compose:1" });
    expect(result.providerTaskId).toBe("job-1");
    expect((await provider.getStatus("job-1")).state).toBe("PROCESSING");
  });
});

describe("worker API for plan videos", () => {
  async function api() {
    const root = await scratch("worker-api");
    const storage = new LocalStorageProvider(join(root, "media"));
    const stored = await Promise.all([["photo", "jpg"], ["voice", "mp3"]].map(([name, extension]) => storage.put(`src/${name}.${extension}`, { bytes: new Uint8Array(Buffer.from(`${name}-bytes`)), mimeType: "application/octet-stream", extension: extension!, metadata: {} })));
    const [photo, voice] = stored as [typeof stored[0], typeof stored[0]];
    const { music: _music, ...withoutMusic } = recipe;
    void _music;
    const own: PlanRenderRecipe = { ...withoutMusic, scenes: [{ ...recipe.scenes[0]!, file: { storageKey: photo.storageKey, sha256: photo.sha256, extension: "jpg", byteSize: photo.byteSize } }], voice: { file: { storageKey: voice.storageKey, sha256: voice.sha256, extension: "mp3", byteSize: voice.byteSize }, durationMs: 12_000 } };
    const planRenders = new InMemoryPlanRenderJobStore();
    const identities = new InMemoryRenderWorkerIdentityStore();
    const enrollment = await identities.createEnrollment("HUNGNVPC", "owner");
    const enrolled = await identities.enroll({ setupCode: enrollment.setupCode, workerVersion: "2.0.0", protocolVersion: "render-worker/v1" });
    const job = await planRenders.ensure({ videoId: "video-1", operationKey: "plan:1", recipe: own });
    const inspection = { passed: true, durationMs: 15_000 };
    const renderSettings = new InMemoryRenderSettingsStore();
    await renderSettings.setAdVideos("PC");
    const runtime = {
      renderWorkerToken: "", renderWorkerIdentities: identities, planRenders, renderSettings, renderWorkerLeaseMs: 120_000, renderWorkerMaxOutputBytes: 10_000_000, storage, durableMediaStore: undefined,
      mediaInspector: { inspect: vi.fn(async () => inspection) },
      winnerVideoStore: { getVideo: async () => ({ id: "video-1", batchId: "batch-1" }), getBatch: async () => ({ id: "batch-1", productId: "product-1" }) }
    };
    const app = Fastify();
    // As in the real server: a refused request (DomainError) is a 409.
    app.setErrorHandler((error, _request, reply) => reply.code(error instanceof DomainError ? 409 : 500).send({ error: error instanceof DomainError ? error.code : "INTERNAL_ERROR" }));
    await app.register(multipart, { limits: { files: 1, fileSize: 10_000_000 } });
    registerPlanRenderRoutes(app, runtime as never);
    const auth = { authorization: `Bearer ${enrolled.token}` };
    const identity = { workerId: enrolled.worker.id, protocolVersion: "render-worker/v1", workerVersion: "2.0.0", encoders: ["h264_nvenc"], capabilities: ["plan-video-v1"] };
    return { app, auth, identity, job, planRenders, identities, renderSettings, photo, inspection, runtime, workerId: enrolled.worker.id };
  }

  it("hands a job only to an enrolled worker that can render plan videos, with its files", async () => {
    const setup = await api();
    expect((await setup.app.inject({ method: "POST", url: "/api/render-worker/v1/plan-jobs/claim", payload: setup.identity })).statusCode).toBe(401);
    expect((await setup.app.inject({ method: "POST", url: "/api/render-worker/v1/plan-jobs/claim", headers: { authorization: "Bearer other" }, payload: setup.identity })).statusCode).toBe(401);
    expect((await setup.app.inject({ method: "POST", url: "/api/render-worker/v1/plan-jobs/claim", headers: setup.auth, payload: { ...setup.identity, capabilities: ["standard-render-v1"] } })).statusCode).toBe(204);
    // Ad videos set to render on the server are never given to the PC.
    await setup.renderSettings.setAdVideos("SERVER");
    expect((await setup.app.inject({ method: "POST", url: "/api/render-worker/v1/plan-jobs/claim", headers: setup.auth, payload: setup.identity })).statusCode).toBe(204);
    expect(await setup.planRenders.get(setup.job.id)).toMatchObject({ state: "WAITING" });
    await setup.renderSettings.setAdVideos("PC");
    const claimed = await setup.app.inject({ method: "POST", url: "/api/render-worker/v1/plan-jobs/claim", headers: setup.auth, payload: setup.identity });
    expect(claimed.statusCode).toBe(200);
    const body = claimed.json() as PlanJobManifest;
    expect(body).toMatchObject({ jobId: setup.job.id, expectedDurationMs: 15_000 });
    expect(body.files).toHaveLength(2);
    // The worker shows as online with its encoder.
    expect((await setup.identities.list())[0]).toMatchObject({ runtimeState: "BUSY", encoders: ["h264_nvenc"] });
    const lease = { "x-render-worker-id": setup.workerId, "x-render-lease-token": body.leaseToken };
    const download = await setup.app.inject({ method: "GET", url: body.files[0]!.downloadPath, headers: { ...setup.auth, ...lease } });
    expect(download.statusCode).toBe(200);
    expect(sha(download.rawPayload)).toBe(setup.photo.sha256);
    expect((await setup.app.inject({ method: "GET", url: body.files[0]!.downloadPath, headers: { ...setup.auth, ...lease, "x-render-lease-token": "wrong-lease-token-000000" } })).statusCode).toBe(409);
    expect((await setup.app.inject({ method: "GET", url: `/api/render-worker/v1/plan-jobs/${setup.job.id}/files/${"e".repeat(64)}`, headers: { ...setup.auth, ...lease } })).statusCode).toBe(403);
  });

  it("stores an uploaded video only when its checksum matches and the server check passes", async () => {
    const setup = await api();
    const body = (await setup.app.inject({ method: "POST", url: "/api/render-worker/v1/plan-jobs/claim", headers: setup.auth, payload: setup.identity })).json() as PlanJobManifest;
    const video = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(64, 1)]);
    const send = (checksum: string) => {
      const boundary = "----worker";
      const field = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
      const payload = Buffer.concat([Buffer.from(field("workerId", setup.workerId) + field("leaseToken", body.leaseToken) + field("sha256", checksum) + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="video.mp4"\r\nContent-Type: video/mp4\r\n\r\n`), video, Buffer.from(`\r\n--${boundary}--\r\n`)]);
      return setup.app.inject({ method: "POST", url: `/api/render-worker/v1/plan-jobs/${setup.job.id}/output`, headers: { ...setup.auth, "content-type": `multipart/form-data; boundary=${boundary}` }, payload });
    };
    expect((await send("0".repeat(64))).statusCode).toBe(409);
    const done = await send(sha(video));
    expect(done.statusCode).toBe(200);
    expect(await setup.planRenders.get(setup.job.id)).toMatchObject({ state: "SUCCEEDED", outputSha256: sha(video), outputDurationMs: 15_000 });
    expect(setup.runtime.mediaInspector.inspect).toHaveBeenCalledWith(expect.anything(), { width: 1080, height: 1920, durationMs: 15_000, requireAudio: true });
  });

  it("fails the job when the server check finds a bad video, so the server renders it instead", async () => {
    const setup = await api();
    setup.inspection.passed = false;
    const body = (await setup.app.inject({ method: "POST", url: "/api/render-worker/v1/plan-jobs/claim", headers: setup.auth, payload: setup.identity })).json() as PlanJobManifest;
    const video = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom")]);
    const boundary = "----worker";
    const field = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const payload = Buffer.concat([Buffer.from(field("workerId", setup.workerId) + field("leaseToken", body.leaseToken) + field("sha256", sha(video)) + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="v.mp4"\r\nContent-Type: video/mp4\r\n\r\n`), video, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const response = await setup.app.inject({ method: "POST", url: `/api/render-worker/v1/plan-jobs/${setup.job.id}/output`, headers: { ...setup.auth, "content-type": `multipart/form-data; boundary=${boundary}` }, payload });
    expect(response.statusCode).toBe(409);
    expect(await setup.planRenders.get(setup.job.id)).toMatchObject({ state: "FAILED", failureCode: "PLAN_RENDER_QA_FAILED" });
    expect(await setup.planRenders.claimForServer(setup.job.id, 60_000)).toBeDefined();
  });
});

describe("PC render worker end to end", () => {
  it("claims a job over HTTP, renders it with the shared renderer, uploads it, and the server's check passes", async () => {
    const ffmpeg = captionFfmpegPath();
    const ffprobe = join(process.cwd(), `node_modules/ffprobe-static/bin/${process.platform}/${process.arch === "arm64" ? "arm64" : "x64"}/ffprobe${process.platform === "win32" ? ".exe" : ""}`);
    const root = await scratch("worker-e2e");
    const mediaRoot = join(root, "media");
    const storage = new LocalStorageProvider(mediaRoot);
    execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=1200x1500:d=1", "-frames:v", "1", "-y", join(root, "photo.jpg")]);
    execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-c:a", "libmp3lame", "-y", join(root, "voice.mp3")]);
    const photo = await storage.put("src/photo.jpg", { bytes: new Uint8Array(await readFile(join(root, "photo.jpg"))), mimeType: "image/jpeg", extension: "jpg", metadata: {} });
    const voice = await storage.put("src/voice.mp3", { bytes: new Uint8Array(await readFile(join(root, "voice.mp3"))), mimeType: "audio/mpeg", extension: "mp3", metadata: {} });
    const asFile = (asset: typeof photo, extension: string) => ({ storageKey: asset.storageKey, sha256: asset.sha256, extension, byteSize: asset.byteSize });
    const own: PlanRenderRecipe = { version: 1, title: "E2E", hookText: "Look at this", ctaText: "Shop now", targetDurationMs: 8_000, style: "PHOTO_MOTION",
      scenes: [{ file: asFile(photo, "jpg"), width: 1200, height: 1500, motion: "ZOOM_IN", caption: "First scene", durationMs: 4_000, focusX: 0.3, focusY: 0.4 }, { file: asFile(photo, "jpg"), width: 1200, height: 1500, motion: "PAN_LEFT", caption: "Second scene", durationMs: 4_000, transition: "FLASH" }],
      voice: { file: asFile(voice, "mp3"), durationMs: 5_000 } };
    const planRenders = new InMemoryPlanRenderJobStore();
    const identities = new InMemoryRenderWorkerIdentityStore();
    const enrolled = await identities.enroll({ setupCode: (await identities.createEnrollment("PC", "owner")).setupCode, workerVersion: "2.0.0", protocolVersion: "render-worker/v1" });
    const job = await planRenders.ensure({ videoId: "video-1", operationKey: "plan:e2e", recipe: own });
    const app = Fastify();
    await app.register(multipart, { limits: { files: 1, fileSize: 100_000_000 } });
    const renderSettings = new InMemoryRenderSettingsStore();
    await renderSettings.setAdVideos("PC");
    registerPlanRenderRoutes(app, { renderWorkerToken: "", renderWorkerIdentities: identities, planRenders, renderSettings, renderWorkerLeaseMs: 120_000, renderWorkerMaxOutputBytes: 100_000_000, storage, durableMediaStore: undefined,
      mediaInspector: new FfprobeMediaInspector(mediaRoot, ffprobe), winnerVideoStore: { getVideo: async () => ({ id: "video-1", batchId: "batch-1" }), getBatch: async () => ({ id: "batch-1", productId: "product-1" }) } } as never);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const client = new RenderWorkerClient({ ...config(join(root, "worker")), serverUrl: address, workerId: enrolled.worker.id, token: enrolled.token });
      const manifest = (await client.claim(["libx264"], ["plan-video-v1"]))!;
      expect(manifest.jobId).toBe(job.id);
      await renderJob(client, new PlanVideoRenderer({ ffmpegPath: ffmpeg, ffprobePath: ffprobe, lowPriority: false, threads: 4 }), manifest, "libx264");
      const done = await planRenders.get(job.id);
      expect(done).toMatchObject({ state: "SUCCEEDED", encoder: "libx264" });
      expect(Math.abs(done.outputDurationMs! - 8_000)).toBeLessThanOrEqual(250);
      expect((await storage.getAsset(done.outputAssetId!)).mimeType).toBe("video/mp4");
      expect(await client.claim(["libx264"], ["plan-video-v1"])).toBeUndefined();
    } finally { await app.close(); }
  }, 120_000);
});
