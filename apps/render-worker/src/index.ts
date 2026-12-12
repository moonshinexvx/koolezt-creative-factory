import { constants, setPriority } from "node:os";
import { mkdir } from "node:fs/promises";
import { PlanVideoRenderer } from "../../../packages/media/src/plan-video-renderer.js";
import { RenderWorkerClient } from "./client.js";
import { configureWorker, enrollWorker, loadWorkerConfig } from "./config.js";
import { detectEncoder, detectTools } from "./renderer.js";
import { renderJob } from "./job.js";
import { renderBreedJob } from "./breed-job.js";
import { findBrowser } from "./papercut.js";
import type { BreedJobManifest, PlanJobManifest } from "./types.js";
import { PAPERCUT_CAPABILITY, PROTOCOL_VERSION, WORKER_CAPABILITIES } from "./types.js";

const sleep = (ms: number) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

async function main(): Promise<void> {
  if (process.argv[2] === "enroll") {
    const serverIndex = process.argv.indexOf("--server");
    await enrollWorker(serverIndex >= 0 ? process.argv[serverIndex + 1] : undefined);
    return;
  }
  if (process.argv[2] === "configure") {
    const serverIndex = process.argv.indexOf("--server");
    if (serverIndex < 0 || !process.argv[serverIndex + 1]) throw new Error("Usage: CreativeFactoryRenderWorker.exe configure --server <private-url>");
    await configureWorker(process.argv[serverIndex + 1]!, process.env.RENDER_WORKER_ENCODER);
    return;
  }
  const config = await loadWorkerConfig();
  // Below normal: FFmpeg (started by this process) inherits it, so the PC stays responsive while a video renders.
  try { setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here; render at normal priority */ }
  await mkdir(config.dataRoot, { recursive: true });
  const fontPath = config.fontPath!;
  await detectTools(config.ffmpegPath, config.ffprobePath, fontPath);
  const encoder = await detectEncoder(config.ffmpegPath, config.preferredEncoder);
  const client = new RenderWorkerClient(config);
  const renderer = new PlanVideoRenderer({ ffmpegPath: config.ffmpegPath, ffprobePath: config.ffprobePath, fontPath, threads: config.threads, videoEncoder: encoder, lowPriority: false });
  console.log(`Koolezt Creative Factory Render Worker ${config.workerVersion}`);
  // Breed videos are recorded from a web page, so they are taken only when Chrome or Edge is installed.
  const browserPath = findBrowser();
  const capabilities = browserPath ? [...WORKER_CAPABILITIES, PAPERCUT_CAPABILITY] : [...WORKER_CAPABILITIES];
  console.log(`Protocol ${PROTOCOL_VERSION} | Encoder ${encoder} | ${config.threads} threads`);
  console.log(browserPath ? `Breed videos: recorded with ${browserPath}` : "Breed videos: off (install Chrome or Edge, or set RENDER_WORKER_BROWSER)");
  let paused = false; let stopping = false;
  process.once("SIGINT", () => { stopping = true; }); process.once("SIGTERM", () => { stopping = true; });
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding("utf8");
    process.stdin.on("data", (key: string) => { if (key.toLowerCase() === "p") { paused = true; console.log("Paused; the current video will finish first."); } else if (key.toLowerCase() === "r") { paused = false; console.log("Resumed."); } else if (key.toLowerCase() === "q" || key === "\u0003") stopping = true; });
    console.log("Controls: P pause | R resume | Q exit");
  }
  let registered = false;
  while (!stopping) {
    if (paused) { await sleep(1_000); continue; }
    let job: PlanJobManifest | undefined;
    let breedJob: BreedJobManifest | undefined;
    try {
      if (!registered) { await client.register([encoder], capabilities); registered = true; console.log("Connected; waiting for videos."); }
      job = await client.claim([encoder], capabilities);
      if (!job && browserPath) breedJob = await client.claimBreed([encoder], capabilities);
    } catch (error) {
      console.error(`Connection unavailable: ${error instanceof Error ? error.message : "request failed."} Retrying in 10 seconds.`);
      registered = false;
      await sleep(10_000);
      continue;
    }
    if (breedJob && browserPath) { await renderBreedJob(client, breedJob, { browserPath, ffmpegPath: config.ffmpegPath, ffprobePath: config.ffprobePath, encoder }); continue; }
    if (!job) { await sleep(5_000); continue; }
    await renderJob(client, renderer, job, encoder);
  }
}

void main().catch((error) => { console.error(error instanceof Error ? error.message : "Render worker stopped."); process.exitCode = 1; });
