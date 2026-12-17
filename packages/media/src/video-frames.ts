import { spawn } from "node:child_process";
import { DomainError } from "@koolezt/domain";

/** When to take stills from a finished ad: the hook (0 s, 0.7 s, 1.5 s), then evenly to just before the end. */
export function reviewFrameTimes(durationMs: number, count = 8): readonly number[] {
  const end = Math.max(0, durationMs - 400);
  const hook = [0, 700, 1500].filter((ms) => ms <= end);
  const rest = Math.max(0, count - hook.length);
  const from = Math.min(end, 2500);
  const spread = Array.from({ length: rest }, (_, index) => Math.round(from + ((end - from) * (index + 1)) / rest));
  return [...new Set([...hook, ...spread])].sort((a, b) => a - b);
}

/** One JPEG still (at most 540 px wide) from a video file, read from FFmpeg's output; nothing is written to disk. */
export function videoFrame(ffmpegPath: string, videoPath: string, atMs: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-ss", (atMs / 1000).toFixed(3), "-i", videoPath, "-frames:v", "1", "-vf", "scale='min(540,iw)':-2", "-q:v", "4", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk) => out.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => err.push(Buffer.from(chunk)));
    child.on("error", () => reject(new DomainError("VIDEO_FRAMES_UNAVAILABLE", "FFmpeg is not available on this server.")));
    child.on("close", (code) => {
      const bytes = Buffer.concat(out);
      if (code === 0 && bytes.byteLength > 200) resolve(new Uint8Array(bytes));
      else reject(new DomainError("VIDEO_FRAMES_FAILED", Buffer.concat(err).toString("utf8").slice(0, 300) || "Could not take a still from the video."));
    });
  });
}
