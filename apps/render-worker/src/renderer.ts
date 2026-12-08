import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import type { PlanVideoEncoder } from "../../../packages/media/src/plan-video-renderer.js";

const run = promisify(execFile);
type Runner = (file: string, args: readonly string[], options: Readonly<{ timeout: number }>) => Promise<{ stdout: string | Buffer }>;
/** NVIDIA's encoder first (the GPU does the encoding), then the processor. */
export const ENCODERS: readonly PlanVideoEncoder[] = ["h264_nvenc", "libx264"];

/** The first encoder that really encodes a test frame on this machine. */
export async function detectEncoder(ffmpegPath: string, preferred?: string, runner: Runner = run): Promise<PlanVideoEncoder> {
  const wanted = ENCODERS.find((item) => item === preferred);
  const candidates = wanted ? [wanted, ...ENCODERS.filter((item) => item !== wanted)] : [...ENCODERS];
  for (const encoder of candidates) {
    // NVENC refuses frames smaller than about 145x49, so the test frame is 256x256.
    try { await runner(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=size=256x256:rate=30:duration=0.2", "-c:v", encoder, "-f", "null", "-"], { timeout: 20_000 }); return encoder; } catch { /* not available here */ }
  }
  throw new Error("No H.264 encoder works with this FFmpeg.");
}

/** Plan videos draw their captions with drawtext; many small FFmpeg builds (ffmpeg-static among them) leave it out. */
export async function detectTools(ffmpegPath: string, ffprobePath: string, fontPath: string, runner: Runner = run): Promise<void> {
  if (!existsSync(fontPath)) throw new Error(`The caption font is missing: ${fontPath}`);
  const filters = String((await runner(ffmpegPath, ["-hide_banner", "-filters"], { timeout: 15_000 })).stdout);
  if (!/\sdrawtext\s/.test(filters)) throw new Error("This FFmpeg has no drawtext filter, so captions cannot be drawn. Use a full build (for example the gyan.dev \"full\" or \"essentials\" build) and set FFMPEG_PATH.");
  await runner(ffprobePath, ["-version"], { timeout: 10_000 });
}
