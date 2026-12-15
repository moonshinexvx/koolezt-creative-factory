import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { renderWorkerEnrollmentInput, renderWorkerFailureInput, renderWorkerIdentityInput, renderWorkerLeaseInput, renderWorkerOutputAuthorizationInput, renderWorkerOutputCompletionInput } from "@koolezt/contracts";
import { DomainError, planRenderFiles } from "@koolezt/domain";
import type { GeneratedAsset, PlanRenderJob } from "@koolezt/domain";
import { PLAN_VIDEO_HEIGHT, PLAN_VIDEO_WIDTH, planTimeline, voiceTempoFor } from "@koolezt/media";
import type { createRuntime } from "./runtime.js";

type Runtime = ReturnType<typeof createRuntime>;
/** What a worker must be able to do to take plan videos: render with the shared PlanVideoRenderer, captions included. */
export const PLAN_VIDEO_CAPABILITY = "plan-video-v1";
export const PROTOCOL_VERSION = "render-worker/v1";
export const MP4_SIGNATURE = (bytes: Buffer) => bytes.subarray(4, 8).equals(Buffer.from("ftyp"));
const sha = /^[a-f0-9]{64}$/;
const progressInput = renderWorkerLeaseInput.extend({ stage: z.enum(["Downloading", "Preparing", "Rendering", "QA", "Uploading"]), percent: z.number().int().min(0).max(100).optional(), encoder: z.string().trim().min(1).max(40).optional() });

const bearer = (request: FastifyRequest) => { const value = request.headers.authorization; return typeof value === "string" && value.startsWith("Bearer ") ? value.slice(7) : ""; };
export const leaseHeaders = (request: FastifyRequest) => ({ workerId: String(request.headers["x-render-worker-id"] ?? ""), leaseToken: String(request.headers["x-render-lease-token"] ?? "") });
const jobId = (request: FastifyRequest) => z.string().uuid().parse((request.params as { jobId?: unknown }).jobId);

/** The length the finished video must have: the same timeline the renderer builds from the recipe. */
export function expectedPlanVideoMs(job: PlanRenderJob): number {
  const { recipe } = job;
  const tempo = voiceTempoFor(recipe.voice.durationMs, recipe.targetDurationMs);
  return planTimeline(recipe.scenes, recipe.targetDurationMs, Math.ceil(recipe.voice.durationMs / tempo)).totalMs;
}

/** Worker sign-in shared by every job kind: the token check, the heartbeat that keeps the worker listed, and the refusal. */
export function workerAuth(runtime: Runtime) {
  /** The worker named in the request, if its token is valid (the shared RENDER_WORKER_TOKEN, or its own enrolled token). */
  const authorized = async (request: FastifyRequest, workerId: string): Promise<boolean> => {
    const supplied = bearer(request);
    if (!supplied || !workerId) return false;
    if (runtime.renderWorkerToken && timingSafeEqual(createHash("sha256").update(runtime.renderWorkerToken).digest(), createHash("sha256").update(supplied).digest())) return true;
    return Boolean(await runtime.renderWorkerIdentities.authenticate(supplied, workerId));
  };
  const heartbeat = async (request: FastifyRequest, workerId: string, busy: boolean, input?: z.infer<typeof renderWorkerIdentityInput>) => {
    if (!(await runtime.renderWorkerIdentities.authenticate(bearer(request), workerId))) return;
    const previous = input ? undefined : (await runtime.renderWorkerIdentities.list()).find((worker) => worker.id === workerId);
    await runtime.renderWorkerIdentities.heartbeat(workerId, { workerVersion: input?.workerVersion ?? previous?.workerVersion ?? "unknown", protocolVersion: PROTOCOL_VERSION, encoders: input?.encoders ?? previous?.encoders ?? [], capabilities: input?.capabilities ?? previous?.capabilities ?? [], runtimeState: busy ? "BUSY" : "IDLE" });
  };
  const refuse = (reply: { code(status: number): { send(body: unknown): unknown } }) => reply.code(401).send({ error: "WORKER_AUTHENTICATION_FAILED", message: "Render worker is not authorized." });
  return { authorized, heartbeat, refuse };
}

/**
 * The private API a PC render worker uses for plan videos (worker host only, no browser sign-in). Each call carries the
 * worker's own token; everything about a job also needs the job's lease token, so a worker can touch only the job it holds.
 */
export function registerPlanRenderRoutes(app: FastifyInstance, runtime: Runtime): void {
  const { authorized, heartbeat, refuse } = workerAuth(runtime);
  /** Finishes a job whose output is stored: checks it with ffprobe on the server, then marks it done. The video becomes READY on the next check. */
  const complete = async (job: PlanRenderJob, workerId: string, leaseToken: string, asset: GeneratedAsset) => {
    const expected = expectedPlanVideoMs(job);
    const inspection = await runtime.mediaInspector.inspect(asset, { width: PLAN_VIDEO_WIDTH, height: PLAN_VIDEO_HEIGHT, durationMs: expected, requireAudio: true });
    if (!inspection.passed) {
      await runtime.planRenders.fail(job.id, workerId, leaseToken, "PLAN_RENDER_QA_FAILED", "The PC's video failed the server check (size, length or sound).");
      throw new DomainError("PLAN_RENDER_QA_FAILED", "The uploaded video failed the server check (size, length or sound).");
    }
    await runtime.planRenders.succeed(job.id, workerId, leaseToken, { assetId: asset.id, sha256: asset.sha256, durationMs: inspection.durationMs });
    return { state: "SUCCEEDED", sha256: asset.sha256, durationMs: inspection.durationMs };
  };

  app.post("/api/render-worker/v1/enroll", async (request) => {
    const input = renderWorkerEnrollmentInput.parse(request.body);
    const enrolled = await runtime.renderWorkerIdentities.enroll({ setupCode: input.setupCode, workerVersion: input.workerVersion, protocolVersion: input.protocolVersion, ...(input.machineName ? { machineName: input.machineName } : {}) });
    return { protocolVersion: PROTOCOL_VERSION, workerId: enrolled.worker.id, token: enrolled.token };
  });
  app.post("/api/render-worker/v1/register", async (request, reply) => {
    const input = renderWorkerIdentityInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    await heartbeat(request, input.workerId, false, input);
    return { protocolVersion: PROTOCOL_VERSION, accepted: true, leaseMs: runtime.renderWorkerLeaseMs };
  });
  app.post("/api/render-worker/v1/plan-jobs/claim", async (request, reply) => {
    const input = renderWorkerIdentityInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    await heartbeat(request, input.workerId, false, input);
    if (!input.capabilities.includes(PLAN_VIDEO_CAPABILITY)) return reply.code(204).send();
    // ad videos set to render on the server are never given to a PC
    if ((await runtime.renderSettings.adVideos()) === "SERVER") return reply.code(204).send();
    const claim = await runtime.planRenders.claim(input.workerId, runtime.renderWorkerLeaseMs);
    if (!claim) return reply.code(204).send();
    await heartbeat(request, input.workerId, true, input);
    const { job, leaseToken } = claim;
    return {
      protocolVersion: PROTOCOL_VERSION, jobId: job.id, videoId: job.videoId, leaseToken, leaseExpiresAt: job.leaseExpiresAt, leaseMs: runtime.renderWorkerLeaseMs,
      recipe: job.recipe, expectedDurationMs: expectedPlanVideoMs(job),
      files: planRenderFiles(job.recipe).map((file) => ({ sha256: file.sha256, extension: file.extension, byteSize: file.byteSize, downloadPath: `/api/render-worker/v1/plan-jobs/${job.id}/files/${file.sha256}` }))
    };
  });
  app.post("/api/render-worker/v1/plan-jobs/:jobId/renew", async (request, reply) => {
    const input = renderWorkerLeaseInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const job = await runtime.planRenders.renew(jobId(request), input.workerId, input.leaseToken, runtime.renderWorkerLeaseMs);
    await heartbeat(request, input.workerId, true);
    return { state: job.state, leaseExpiresAt: job.leaseExpiresAt };
  });
  app.post("/api/render-worker/v1/plan-jobs/:jobId/progress", async (request, reply) => {
    const input = progressInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const job = await runtime.planRenders.progress(jobId(request), input.workerId, input.leaseToken, input.stage, input.percent, input.encoder);
    return { state: job.state, stage: job.progressStage, percent: job.progressPercent };
  });
  app.post("/api/render-worker/v1/plan-jobs/:jobId/fail", async (request, reply) => {
    const input = renderWorkerFailureInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const job = await runtime.planRenders.fail(jobId(request), input.workerId, input.leaseToken, input.code, input.message);
    return { state: job.state };
  });
  // Only files of the job this worker holds can be read.
  app.get("/api/render-worker/v1/plan-jobs/:jobId/files/:sha256", async (request, reply) => {
    const { workerId, leaseToken } = leaseHeaders(request);
    if (!(await authorized(request, workerId))) return refuse(reply);
    const job = await runtime.planRenders.authorize(jobId(request), workerId, leaseToken);
    const wanted = String((request.params as { sha256?: unknown }).sha256 ?? "");
    const file = sha.test(wanted) ? planRenderFiles(job.recipe).find((item) => item.sha256 === wanted) : undefined;
    if (!file) return reply.code(403).send({ error: "WORKER_FILE_FORBIDDEN", message: "This file is not part of the render job." });
    return reply.type("application/octet-stream").send(Buffer.from(await runtime.storage.read(file.storageKey)));
  });
  // S3: the worker uploads straight to the bucket with a short-lived signed URL (Cloudflare's 100 MB request limit never applies).
  app.post("/api/render-worker/v1/plan-jobs/:jobId/output/authorize", async (request, reply) => {
    const input = renderWorkerOutputAuthorizationInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const store = runtime.durableMediaStore;
    if (!store) return reply.code(404).send({ error: "DIRECT_UPLOAD_UNAVAILABLE", message: "Send the video to /output instead." });
    if (input.byteSize > runtime.renderWorkerMaxOutputBytes) throw new DomainError("PLAN_RENDER_OUTPUT_INVALID", "The video is larger than the upload limit.");
    let job = await runtime.planRenders.authorize(jobId(request), input.workerId, input.leaseToken);
    // A retry of the same file reuses its upload; a different file gets a new one.
    if (job.outputUploadAssetId) {
      const same = (asset: GeneratedAsset) => asset.sha256 === input.sha256 && asset.byteSize === input.byteSize;
      const stored = await store.getAsset(job.outputUploadAssetId).catch(() => undefined);
      if (stored && same(stored)) return { assetId: stored.id, uploaded: true };
      const pending = stored ? undefined : await store.getUploadTarget(job.outputUploadAssetId).catch(() => undefined);
      if (pending && same(pending.asset)) return { assetId: pending.asset.id, method: pending.method, url: pending.url, headers: pending.headers, expiresAt: pending.expiresAt };
    }
    const video = await runtime.winnerVideoStore.getVideo(job.videoId);
    const batch = await runtime.winnerVideoStore.getBatch(video.batchId);
    const target = await store.createUpload({ projectId: batch.productId, purpose: "WINNER_VIDEO", kind: "RENDER", mimeType: "video/mp4", extension: "mp4", byteSize: input.byteSize, sha256: input.sha256, namespace: "final",
      originalFilename: `${job.recipe.title.slice(0, 80)}.mp4`, metadata: { planRenderJobId: job.id, videoId: job.videoId } });
    job = await runtime.planRenders.attachOutputUpload(job.id, input.workerId, input.leaseToken, target.asset.id);
    return { assetId: target.asset.id, method: target.method, url: target.url, headers: target.headers, expiresAt: target.expiresAt };
  });
  app.post("/api/render-worker/v1/plan-jobs/:jobId/output/complete", async (request, reply) => {
    const input = renderWorkerOutputCompletionInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const store = runtime.durableMediaStore;
    if (!store) return reply.code(404).send({ error: "DIRECT_UPLOAD_UNAVAILABLE", message: "Send the video to /output instead." });
    const job = await runtime.planRenders.authorize(jobId(request), input.workerId, input.leaseToken);
    if (job.outputUploadAssetId !== input.assetId) throw new DomainError("PLAN_RENDER_OUTPUT_FORBIDDEN", "This upload does not belong to the render job.");
    // completeUpload checks the stored object's size and checksum against what was authorized.
    return complete(job, input.workerId, input.leaseToken, await store.completeUpload(input.assetId));
  });
  // Local storage (development, or a server without S3): the video comes through the API.
  app.post("/api/render-worker/v1/plan-jobs/:jobId/output", async (request, reply) => {
    const part = await request.file();
    if (!part || part.mimetype.toLowerCase() !== "video/mp4") throw new DomainError("PLAN_RENDER_OUTPUT_INVALID", "Send one MP4 file.");
    const fields = part.fields as Record<string, { value?: unknown } | undefined>;
    const input = renderWorkerLeaseInput.extend({ sha256: z.string().regex(sha) }).parse({ workerId: fields.workerId?.value, leaseToken: fields.leaseToken?.value, sha256: fields.sha256?.value });
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const bytes = await part.toBuffer();
    if (part.file.truncated || !bytes.byteLength || bytes.byteLength > runtime.renderWorkerMaxOutputBytes || !MP4_SIGNATURE(bytes)) throw new DomainError("PLAN_RENDER_OUTPUT_INVALID", "The video is empty, too large, or not an MP4 file.");
    if (createHash("sha256").update(bytes).digest("hex") !== input.sha256) throw new DomainError("PLAN_RENDER_CHECKSUM_MISMATCH", "The uploaded video does not match its checksum.");
    const job = await runtime.planRenders.authorize(jobId(request), input.workerId, input.leaseToken);
    const video = await runtime.winnerVideoStore.getVideo(job.videoId);
    const batch = await runtime.winnerVideoStore.getBatch(video.batchId);
    const asset = await runtime.storage.put(`winner-videos/${batch.id}/${video.id}-pc-${job.id.slice(0, 8)}.mp4`, { bytes, mimeType: "video/mp4", extension: "mp4", metadata: { projectId: batch.productId, purpose: "WINNER_VIDEO", originalFilename: `${job.recipe.title.slice(0, 80)}.mp4`, planRenderJobId: job.id } });
    return complete(job, input.workerId, input.leaseToken, asset);
  });
}
