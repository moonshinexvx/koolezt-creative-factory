import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

function hasDrawtext(path: string): boolean {
  try {
    const filters = execFileSync(path, ["-hide_banner", "-filters"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return filters.split("\n").some((line) => line.trim().split(/\s+/)[1] === "drawtext");
  } catch {
    return false;
  }
}

/**
 * FFmpeg for tests that render captions. The ffmpeg-static build has no drawtext filter,
 * while production renders with the system FFmpeg (/usr/bin/ffmpeg on the VPS), which has it.
 * Order: FFMPEG_PATH, then a system FFmpeg with drawtext, then ffmpeg-static.
 */
export function captionFfmpegPath(): string {
  const configured = process.env.FFMPEG_PATH;
  if (configured) return configured;
  const system = ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg"].find((path) => existsSync(path) && hasDrawtext(path));
  return system ?? resolve(`node_modules/ffmpeg-static/ffmpeg${process.platform === "win32" ? ".exe" : ""}`);
}
