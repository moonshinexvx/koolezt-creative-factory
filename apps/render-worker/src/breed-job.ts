import { execFile } from "node:child_process";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { RenderWorkerClient } from "./client.js";
import { papercutMixArgs, recordPapercut, runFfmpeg } from "./papercut.js";
import type { BreedJobManifest } from "./types.js";

const run = promisify(execFile);
/** Failure messages worth showing the owner as they are; anything else is reported generically. */
const MESSAGE_PATTERN = /checksum|HTTP \d{3}|protocol|encoder|browser|papercut page|Video rendering failed/i;
/** The page's composed music under the voice (it averages about -23 dB, the voice about -15 dB). */
export const PAGE_MUSIC_VOLUME = 0.35;
const safeName = (key: string) => key.replace(/[^a-z0-9-]/gi, "-");

/** The page's own recipe: the lines, and each image by its file name in the page folder. */
export function pageRecipe(job: BreedJobManifest) {
  const { recipe } = job;
  return {
    breed: recipe.breed, species: recipe.species, seed: recipe.seed, fps: recipe.fps, durationMs: recipe.durationMs,
    // no music file on the server: the page composes its own music
    pageMusic: !recipe.music,
    lines: recipe.lines.map(({ text, startMs, durationMs, pose, prop }) => ({ text, startMs, durationMs, pose, ...(prop ? { prop } : {}) })),
    images: Object.fromEntries(Object.entries(recipe.images).map(([key, file]) => [key, `art-${safeName(key)}.${file.extension}`]))
  };
}

/** Downloads, records the papercut page, mixes the sound, uploads; on any failure the video is handed back as failed. */
export async function renderBreedJob(client: RenderWorkerClient, job: BreedJobManifest, config: Readonly<{ browserPath: string; ffmpegPath: string; ffprobePath: string; encoder: string }>): Promise<void> {
  const label = job.recipe.title.slice(0, 60);
  const workspace = client.jobPath(job.jobId);
  const leaseTimer = setInterval(() => void client.renew(job).catch(() => undefined), Math.max(15_000, Math.floor(job.leaseMs / 3)));
  leaseTimer.unref();
  const started = Date.now();
  try {
    console.log(`Breed video "${label}" | Downloading`);
    await client.progress(job, "Downloading", 2, config.encoder);
    const byChecksum = new Map(job.files.map((file) => [file.sha256, file]));
    const fetchFile = (file: Readonly<{ sha256: string }>) => {
      const listed = byChecksum.get(file.sha256);
      if (!listed) throw new Error("Worker manifest is missing a file of the recipe.");
      return client.download(job, listed);
    };
    const page = join(workspace, "page");
    await mkdir(join(page, "lib"), { recursive: true });
    // The page itself comes from the server each time, so a new scene needs no new worker.
    for (const file of job.kit) {
      if (!/^(lib\/)?[a-z0-9._-]+$/i.test(file.name)) throw new Error("Worker manifest named an unsafe page file.");
      const target = join(page, file.name);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(await client.download(job, file), target);
    }
    for (const [key, file] of Object.entries(job.recipe.images)) await copyFile(await fetchFile(file), join(page, `art-${safeName(key)}.${file.extension}`));
    await writeFile(join(page, "recipe.json"), JSON.stringify(pageRecipe(job)));
    const voices: { path: string; startMs: number }[] = [];
    for (const [index, line] of job.recipe.lines.entries()) {
      const path = join(workspace, `voice-${index}.${line.voice.extension}`);
      await copyFile(await fetchFile(line.voice), path);
      voices.push({ path, startMs: line.startMs });
    }
    const musicPath = job.recipe.music ? join(workspace, `music.${job.recipe.music.extension}`) : undefined;
    if (job.recipe.music && musicPath) await copyFile(await fetchFile(job.recipe.music), musicPath);

    await client.progress(job, "Rendering", 5, config.encoder);
    console.log(`Breed video "${label}" | Recording the paper page`);
    let lastReport = 0;
    const recorded = await recordPapercut({ browserPath: config.browserPath, ffmpegPath: config.ffmpegPath, encoder: config.encoder, workspace, recipe: job.recipe,
      onProgress: (percent) => { if (Date.now() - lastReport > 10_000) { lastReport = Date.now(); void client.progress(job, "Rendering", 5 + Math.round(percent * 0.8), config.encoder).catch(() => undefined); } } });
    const outputPath = join(workspace, "video.mp4");
    await runFfmpeg(config.ffmpegPath, papercutMixArgs({ videoPath: recorded.videoPath, voices, ...(recorded.paperPath ? { paperPath: recorded.paperPath } : {}), // a music file from the server plays at 0.15; the page's own felt-piano score is quieter in itself, so 0.35 puts it the same ~16 dB under the voice
      ...(musicPath ? { musicPath } : recorded.pageMusicPath ? { musicPath: recorded.pageMusicPath, musicVolume: PAGE_MUSIC_VOLUME } : {}), durationMs: job.recipe.durationMs, outputPath }));

    await client.progress(job, "QA", 90, config.encoder);
    const probed = await run(config.ffprobePath, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", outputPath], { timeout: 30_000 });
    const durationMs = Math.round(Number(String(probed.stdout).trim()) * 1000);
    if (!Number.isFinite(durationMs) || Math.abs(durationMs - job.expectedDurationMs) > 1_000) throw new Error(`Video rendering failed: length ${durationMs} ms, expected ${job.expectedDurationMs} ms.`);
    await client.progress(job, "Uploading", 94, config.encoder);
    console.log(`Breed video "${label}" | Uploading`);
    await client.upload(job, outputPath);
    console.log(`Breed video "${label}" | Done in ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (error) {
    const diagnostic = error instanceof Error ? error.message : "Unknown worker failure.";
    const message = MESSAGE_PATTERN.test(diagnostic) ? diagnostic : "Recording the breed video on the PC failed.";
    console.error(`Breed video "${label}" failed: ${diagnostic}`);
    await client.fail(job, "PC_RENDER_FAILED", message).catch(() => undefined);
  } finally {
    clearInterval(leaseTimer);
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
    await client.pruneCache().catch(() => undefined);
  }
}
