import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recipeToRenderInput } from "@koolezt/domain";
import type { PlanVideoRenderer } from "../../../packages/media/src/plan-video-renderer.js";
import type { RenderWorkerClient } from "./client.js";
import type { PlanJobManifest } from "./types.js";

/** Failure messages worth showing the owner as they are; anything else is reported generically. */
const MESSAGE_PATTERN = /checksum|HTTP \d{3}|protocol|encoder|drawtext|font|wrong size|Video rendering failed/i;

/** Downloads, renders, uploads; on any failure the job is handed back as failed and the server renders it instead. */
export async function renderJob(client: RenderWorkerClient, renderer: PlanVideoRenderer, job: PlanJobManifest, encoder: string): Promise<void> {
  const label = job.recipe.title.slice(0, 60);
  const workspace = client.jobPath(job.jobId);
  // Renew well inside the lease so a slow upload never loses the job.
  const leaseTimer = setInterval(() => void client.renew(job).catch(() => undefined), Math.max(15_000, Math.floor(job.leaseMs / 3)));
  leaseTimer.unref();
  const started = Date.now();
  try {
    console.log(`Video "${label}" | Downloading`);
    await client.progress(job, "Downloading", 5, encoder);
    await mkdir(workspace, { recursive: true });
    const paths: Record<string, string> = {};
    for (const file of job.files) {
      // FFmpeg picks the image reader by file extension, so each cached file gets its own name in the job folder.
      const local = join(workspace, `${file.sha256}.${file.extension.replace(/[^a-z0-9]/gi, "") || "bin"}`);
      await copyFile(await client.download(job, file), local);
      paths[file.sha256] = local;
    }
    await client.progress(job, "Rendering", 20, encoder);
    console.log(`Video "${label}" | Rendering with ${encoder}`);
    const rendered = await renderer.render(recipeToRenderInput(job.recipe, paths));
    await client.progress(job, "QA", 85, encoder);
    if (Math.abs(rendered.durationMs - job.expectedDurationMs) > 1_000) throw new Error(`Video rendering failed: length ${rendered.durationMs} ms, expected ${job.expectedDurationMs} ms.`);
    const outputPath = join(workspace, "video.mp4");
    await writeFile(outputPath, rendered.bytes);
    await client.progress(job, "Uploading", 92, encoder);
    console.log(`Video "${label}" | Uploading`);
    await client.upload(job, outputPath);
    console.log(`Video "${label}" | Done in ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (error) {
    const diagnostic = error instanceof Error ? error.message : "Unknown worker failure.";
    const message = MESSAGE_PATTERN.test(diagnostic) ? diagnostic : "Rendering on the PC failed.";
    console.error(`Video "${label}" failed: ${diagnostic}`);
    await client.fail(job, "PC_RENDER_FAILED", message).catch(() => undefined);
  } finally {
    clearInterval(leaseTimer);
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
    await client.pruneCache().catch(() => undefined);
  }
}

