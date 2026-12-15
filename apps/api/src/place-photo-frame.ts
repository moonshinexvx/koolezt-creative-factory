import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The FFmpeg filter that puts a photo in a cream paper mat with a thin ink line, its caption and its two credit lines. */
export function placeFrameFilter(input: Readonly<{ fontDir: string; captionFile: string; creditFile: string; licenceFile: string; captionLength: number }>): string {
  const font = (name: string) => join(input.fontDir, name).replace(/\\/g, "/").replace(/:/g, "\\:");
  const size = input.captionLength > 34 ? 38 : 48;
  return [
    "scale=1000:-2", "format=rgb24",
    // 46 px mat round the photo, a 200 px foot for the caption and the credit
    "pad=iw+92:ih+246:46:46:color=0xf6eedd",
    "drawbox=x=42:y=42:w=1008:h=ih-238:color=0x3b2616:t=4",
    `drawtext=fontfile='${font("DejaVuSerif-Bold.ttf")}':textfile='${input.captionFile}':fontsize=${size}:fontcolor=0x2c1d12:x=(w-text_w)/2:y=h-166`,
    `drawtext=fontfile='${font("DejaVuSans.ttf")}':textfile='${input.creditFile}':fontsize=24:fontcolor=0x5a3d24:x=(w-text_w)/2:y=h-90`,
    `drawtext=fontfile='${font("DejaVuSans.ttf")}':textfile='${input.licenceFile}':fontsize=24:fontcolor=0x5a3d24:x=(w-text_w)/2:y=h-56`
  ].join(",");
}

const fit = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trim()}…` : text);

/**
 * Frames one place photo for the papercut page as a PNG: the photo, its caption (place and year) and its credit (author,
 * licence, Wikimedia Commons), so the credit is part of the picture the video shows.
 */
export function placePhotoFramer(config: Readonly<{ ffmpegPath: string; fontDir?: string }>) {
  return async (photo: Uint8Array, text: Readonly<{ caption: string; author: string; licence: string }>): Promise<Uint8Array> => {
    const root = await mkdtemp(join(tmpdir(), "koolezt-place-photo-"));
    try {
      const files = { input: join(root, "photo"), output: join(root, "framed.png"), captionFile: join(root, "caption.txt"), creditFile: join(root, "credit.txt"), licenceFile: join(root, "licence.txt") };
      const caption = fit(text.caption.replace(/\s+/g, " ").trim(), 50);
      await Promise.all([
        writeFile(files.input, photo), writeFile(files.captionFile, caption),
        writeFile(files.creditFile, fit(`Photo: ${text.author.replace(/\s+/g, " ").trim()}`, 70)), writeFile(files.licenceFile, fit(`${text.licence} · Wikimedia Commons`, 70))
      ]);
      const filter = placeFrameFilter({ fontDir: config.fontDir ?? "/usr/share/fonts/truetype/dejavu", ...files, captionLength: caption.length });
      await new Promise<void>((resolveRun, rejectRun) => {
        const child = spawn(config.ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-i", files.input, "-vf", filter, "-frames:v", "1", files.output], { stdio: ["ignore", "ignore", "pipe"] });
        let error = "";
        child.stderr.on("data", (chunk: Buffer) => { error = (error + chunk.toString()).slice(-300); });
        child.on("error", () => rejectRun(new Error("FFmpeg could not start.")));
        child.on("close", (code) => (code === 0 ? resolveRun() : rejectRun(new Error(`The photo could not be framed (FFmpeg ${code}): ${error.trim()}`))));
      });
      return new Uint8Array(await readFile(files.output));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
}
