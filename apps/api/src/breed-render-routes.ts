import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { renderWorkerFailureInput, renderWorkerIdentityInput, renderWorkerLeaseInput, renderWorkerOutputAuthorizationInput, renderWorkerOutputCompletionInput } from "@koolezt/contracts";
import { DomainError, breedClipFiles } from "@koolezt/domain";
import type { BreedClip, BreedClipRecipe, GeneratedAsset } from "@koolezt/domain";
import { MP4_SIGNATURE, PROTOCOL_VERSION, leaseHeaders, workerAuth } from "./plan-render-routes.js";
import type { createRuntime } from "./runtime.js";

type Runtime = ReturnType<typeof createRuntime>;
/** What a worker must be able to do to take breed videos: record the papercut page in a local Chrome or Edge. */
export const PAPERCUT_CAPABILITY = "papercut-v1";
const sha = /^[a-f0-9]{64}$/;
const progressInput = renderWorkerLeaseInput.extend({ stage: z.enum(["Downloading", "Preparing", "Rendering", "QA", "Uploading"]), percent: z.number().int().min(0).max(100).optional(), encoder: z.string().trim().min(1).max(40).optional() });
const clipId = (request: FastifyRequest) => z.string().uuid().parse((request.params as { jobId?: unknown }).jobId);

/** One file of the papercut page (scene, kit or three.js), served by checksum. */
export type PapercutKitFile = Readonly<{ name: string; sha256: string; byteSize: number; bytes: Buffer }>;
/** The page the PC records: papercut/ from this repository and three.js next to it, read once. */
export async function loadPapercutKit(root = resolve(process.env.PAPERCUT_ROOT ?? "papercut"), threeRoot = resolve(process.env.PAPERCUT_THREE_ROOT ?? "node_modules/three/build")): Promise<readonly PapercutKitFile[]> {
  const lib = (await readdir(join(root, "lib"))).filter((name) => name.endsWith(".js")).sort().map((name) => [`lib/${name}`, join(root, "lib", name)] as const);
  const files = [["index.html", join(root, "index.html")], ["harness.js", join(root, "harness.js")], ["scene.js", join(root, "scene.js")], ...lib, ["three.module.js", join(threeRoot, "three.module.js")], ["three.core.js", join(threeRoot, "three.core.js")]] as const;
  return Promise.all(files.map(async ([name, path]) => {
    const bytes = await readFile(path);
    return { name, sha256: createHash("sha256").update(bytes).digest("hex"), byteSize: bytes.byteLength, bytes };
  }));
}

/** The private API a PC render worker uses for breed videos; the same sign-in and lease rules as plan videos. */
export function registerBreedRenderRoutes(app: FastifyInstance, runtime: Runtime): void {
  const { authorized, heartbeat, refuse } = workerAuth(runtime);
  let kit: Promise<readonly PapercutKitFile[]> | undefined;
  const papercutKit = () => (kit ??= loadPapercutKit().catch((error) => { kit = undefined; throw error; }));
  const recipeOf = (clip: BreedClip): BreedClipRecipe => {
    if (!clip.recipe) throw new DomainError("BREED_CLIP_NOT_READY", "This video has no recipe yet.");
    return clip.recipe;
  };
  /** Checks the stored video on the server (size, length, sound); only then is it READY. */
  const complete = async (clip: BreedClip, workerId: string, leaseToken: string, asset: GeneratedAsset) => {
    const recipe = recipeOf(clip);
    const inspection = await runtime.mediaInspector.inspect(asset, { width: 1080, height: 1920, durationMs: recipe.durationMs, requireAudio: true });
    if (!inspection.passed) {
      await runtime.breedClips.fail(clip.id, workerId, leaseToken, "The PC's video failed the server check (size, length or sound).");
      throw new DomainError("BREED_CLIP_QA_FAILED", "The uploaded video failed the server check (size, length or sound).");
    }
    await runtime.breedClips.succeed(clip.id, workerId, leaseToken, { assetId: asset.id, durationMs: inspection.durationMs });
    return { state: "SUCCEEDED", sha256: asset.sha256, durationMs: inspection.durationMs };
  };
  const base = "/api/render-worker/v1/breed-jobs";

  app.post(`${base}/claim`, async (request, reply) => {
    const input = renderWorkerIdentityInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    if (!input.capabilities.includes(PAPERCUT_CAPABILITY)) return reply.code(204).send();
    const files = await papercutKit();
    const claim = await runtime.breedClips.claimRender(input.workerId, runtime.renderWorkerLeaseMs);
    if (!claim) return reply.code(204).send();
    await heartbeat(request, input.workerId, true, input);
    const { clip, leaseToken } = claim;
    const recipe = recipeOf(clip);
    return {
      protocolVersion: PROTOCOL_VERSION, jobId: clip.id, leaseToken, leaseExpiresAt: clip.leaseExpiresAt, leaseMs: runtime.renderWorkerLeaseMs, recipe, expectedDurationMs: recipe.durationMs,
      files: breedClipFiles(recipe).map((file) => ({ sha256: file.sha256, extension: file.extension, byteSize: file.byteSize, downloadPath: `${base}/${clip.id}/files/${file.sha256}` })),
      kit: files.map((file) => ({ name: file.name, sha256: file.sha256, byteSize: file.byteSize, downloadPath: `${base}/${clip.id}/kit/${file.sha256}` }))
    };
  });
  app.post(`${base}/:jobId/renew`, async (request, reply) => {
    const input = renderWorkerLeaseInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const clip = await runtime.breedClips.renew(clipId(request), input.workerId, input.leaseToken, runtime.renderWorkerLeaseMs);
    await heartbeat(request, input.workerId, true);
    return { state: clip.status, leaseExpiresAt: clip.leaseExpiresAt };
  });
  app.post(`${base}/:jobId/progress`, async (request, reply) => {
    const input = progressInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const clip = await runtime.breedClips.progress(clipId(request), input.workerId, input.leaseToken, input.stage, input.percent);
    return { state: clip.status, stage: clip.progressStage, percent: clip.progressPercent };
  });
  app.post(`${base}/:jobId/fail`, async (request, reply) => {
    const input = renderWorkerFailureInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const clip = await runtime.breedClips.fail(clipId(request), input.workerId, input.leaseToken, input.message);
    return { state: clip.status };
  });
  // Only files of the video this worker holds can be read.
  app.get(`${base}/:jobId/files/:sha256`, async (request, reply) => {
    const { workerId, leaseToken } = leaseHeaders(request);
    if (!(await authorized(request, workerId))) return refuse(reply);
    const clip = await runtime.breedClips.authorize(clipId(request), workerId, leaseToken);
    const wanted = String((request.params as { sha256?: unknown }).sha256 ?? "");
    const file = sha.test(wanted) ? breedClipFiles(recipeOf(clip)).find((item) => item.sha256 === wanted) : undefined;
    if (!file) return reply.code(403).send({ error: "WORKER_FILE_FORBIDDEN", message: "This file is not part of the render job." });
    return reply.type("application/octet-stream").send(Buffer.from(await runtime.storage.read(file.storageKey)));
  });
  app.get(`${base}/:jobId/kit/:sha256`, async (request, reply) => {
    const { workerId, leaseToken } = leaseHeaders(request);
    if (!(await authorized(request, workerId))) return refuse(reply);
    await runtime.breedClips.authorize(clipId(request), workerId, leaseToken);
    const wanted = String((request.params as { sha256?: unknown }).sha256 ?? "");
    const file = (await papercutKit()).find((item) => item.sha256 === wanted);
    if (!file) return reply.code(403).send({ error: "WORKER_FILE_FORBIDDEN", message: "This file is not part of the papercut page." });
    return reply.type("application/octet-stream").send(file.bytes);
  });
  app.post(`${base}/:jobId/output/authorize`, async (request, reply) => {
    const input = renderWorkerOutputAuthorizationInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const store = runtime.durableMediaStore;
    if (!store) return reply.code(404).send({ error: "DIRECT_UPLOAD_UNAVAILABLE", message: "Send the video to /output instead." });
    if (input.byteSize > runtime.renderWorkerMaxOutputBytes) throw new DomainError("BREED_CLIP_OUTPUT_INVALID", "The video is larger than the upload limit.");
    const clip = await runtime.breedClips.authorize(clipId(request), input.workerId, input.leaseToken);
    if (clip.outputUploadAssetId) {
      const same = (asset: GeneratedAsset) => asset.sha256 === input.sha256 && asset.byteSize === input.byteSize;
      const stored = await store.getAsset(clip.outputUploadAssetId).catch(() => undefined);
      if (stored && same(stored)) return { assetId: stored.id, uploaded: true };
      const pending = stored ? undefined : await store.getUploadTarget(clip.outputUploadAssetId).catch(() => undefined);
      if (pending && same(pending.asset)) return { assetId: pending.asset.id, method: pending.method, url: pending.url, headers: pending.headers, expiresAt: pending.expiresAt };
    }
    const target = await store.createUpload({ projectId: clip.breedVideoId, purpose: "BREED_VIDEO", kind: "RENDER", mimeType: "video/mp4", extension: "mp4", byteSize: input.byteSize, sha256: input.sha256, namespace: "final",
      originalFilename: `${recipeOf(clip).title.slice(0, 80)}.mp4`, metadata: { breedClipId: clip.id } });
    await runtime.breedClips.attachOutputUpload(clip.id, input.workerId, input.leaseToken, target.asset.id);
    return { assetId: target.asset.id, method: target.method, url: target.url, headers: target.headers, expiresAt: target.expiresAt };
  });
  app.post(`${base}/:jobId/output/complete`, async (request, reply) => {
    const input = renderWorkerOutputCompletionInput.parse(request.body);
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const store = runtime.durableMediaStore;
    if (!store) return reply.code(404).send({ error: "DIRECT_UPLOAD_UNAVAILABLE", message: "Send the video to /output instead." });
    const clip = await runtime.breedClips.authorize(clipId(request), input.workerId, input.leaseToken);
    if (clip.outputUploadAssetId !== input.assetId) throw new DomainError("BREED_CLIP_OUTPUT_FORBIDDEN", "This upload does not belong to the render job.");
    return complete(clip, input.workerId, input.leaseToken, await store.completeUpload(input.assetId));
  });
  // Local storage (development, or a server without S3): the video comes through the API.
  app.post(`${base}/:jobId/output`, async (request, reply) => {
    const part = await request.file();
    if (!part || part.mimetype.toLowerCase() !== "video/mp4") throw new DomainError("BREED_CLIP_OUTPUT_INVALID", "Send one MP4 file.");
    const fields = part.fields as Record<string, { value?: unknown } | undefined>;
    const input = renderWorkerLeaseInput.extend({ sha256: z.string().regex(sha) }).parse({ workerId: fields.workerId?.value, leaseToken: fields.leaseToken?.value, sha256: fields.sha256?.value });
    if (!(await authorized(request, input.workerId))) return refuse(reply);
    const bytes = await part.toBuffer();
    if (part.file.truncated || !bytes.byteLength || bytes.byteLength > runtime.renderWorkerMaxOutputBytes || !MP4_SIGNATURE(bytes)) throw new DomainError("BREED_CLIP_OUTPUT_INVALID", "The video is empty, too large, or not an MP4 file.");
    if (createHash("sha256").update(bytes).digest("hex") !== input.sha256) throw new DomainError("BREED_CLIP_CHECKSUM_MISMATCH", "The uploaded video does not match its checksum.");
    const clip = await runtime.breedClips.authorize(clipId(request), input.workerId, input.leaseToken);
    const asset = await runtime.storage.put(`breed-videos/${clip.breedVideoId}/${clip.id}/video-${Date.now()}.mp4`, { bytes, mimeType: "video/mp4", extension: "mp4", metadata: { projectId: clip.breedVideoId, purpose: "BREED_VIDEO", originalFilename: `${recipeOf(clip).title.slice(0, 80)}.mp4`, breedClipId: clip.id } });
    return complete(clip, input.workerId, input.leaseToken, asset);
  });
}
