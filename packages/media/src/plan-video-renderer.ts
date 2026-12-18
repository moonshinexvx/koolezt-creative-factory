import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DomainError } from "@koolezt/domain";
import type { VideoCaptionStyle, VideoPlanMotion, VideoPlanStyle, VideoTransition } from "@koolezt/domain";

export const PLAN_VIDEO_WIDTH = 1080;
export const PLAN_VIDEO_HEIGHT = 1920;
export const PLAN_VIDEO_FPS = 30;
const TRANSITION_MS = 300;
/** Stop motion: a hard cut (one frame) between scenes, and the picture moves only every STOP_MOTION_STEP frames (about 7.5 a second). */
const CUT_MS = 34;
/** FFmpeg xfade transition and its length for each way a scene can start. */
const TRANSITIONS: Readonly<Record<VideoTransition, Readonly<{ name: string; ms: number }>>> = {
  CUT: { name: "fade", ms: CUT_MS }, FADE: { name: "fade", ms: TRANSITION_MS }, WHIP: { name: "slideleft", ms: 250 }, ZOOM: { name: "zoomin", ms: 300 },
  FLASH: { name: "fadewhite", ms: 240 }, SLIDE_UP: { name: "slideup", ms: 280 }, SMOOTH: { name: "smoothleft", ms: 450 }, CIRCLE: { name: "circleopen", ms: 450 },
  BLUR: { name: "hblur", ms: 350 }, DIP_BLACK: { name: "fadeblack", ms: 500 }
};
/** Music level before ducking; it drops further whenever the voice speaks. */
const MUSIC_VOLUME = 0.15;
/** Loudness target for social feeds: -14 LUFS integrated, true peak under -1 dB (the limiter catches what loudnorm misses). */
const LOUDNESS_TARGET = "I=-14:TP=-1.5:LRA=11";
const PEAK_LIMIT = 0.891;
const SPARE_FRAMES = 3;
const STOP_MOTION_STEP = 4;
const VOICE_LEAD_IN_MS = 300;
const VOICE_TAIL_MS = 700;
/** A voiceover that is too long for the chosen length is sped up by at most this much (pitch kept); beyond that the video gets longer, words are never cut. */
const MAX_VOICE_TEMPO = 1.2;

/** How much to speed up the voice so the video stays at its target length: 1 when it already fits. */
export function voiceTempoFor(voiceDurationMs: number, targetDurationMs: number): number {
  const room = targetDurationMs - VOICE_LEAD_IN_MS - VOICE_TAIL_MS;
  if (voiceDurationMs <= room || room <= 0) return 1;
  return Math.min(MAX_VOICE_TEMPO, Math.ceil((voiceDurationMs / room) * 1000) / 1000);
}
const CTA_MS = 2_500;
const MOTION_ZOOM = 0.12;
/** A zoom aimed at a focus point goes deeper: at 12% the window can only move about 5% of the image, too little to reach a detail. */
const FOCUS_ZOOM = 0.35;
/** Punch-in: the picture jumps in by this much over PUNCH_FRAMES, just after the scene's transition, and stays there. */
const PUNCH_ZOOM = 0.07;
const PUNCH_FRAMES = 5;

/** fullFrame: the image is a finished scene (AI scene image) and fills the whole frame instead of sitting on a blurred background. */
/** clip: photoPath is a video; the scene plays it from startMs (frozen on its last frame if it runs out). */
export type PlanRenderScene = Readonly<{ photoPath: string; photoWidth: number; photoHeight: number; motion: VideoPlanMotion; caption: string; durationMs: number; fullFrame?: boolean; transition?: VideoTransition; clip?: Readonly<{ startMs: number }>;
  /** Where ZOOM_IN/ZOOM_OUT aim, as fractions of the image (0.5, 0.5 = the middle). */
  focusX?: number; focusY?: number; punch?: boolean }>;
export type PlanRenderInput = Readonly<{ scenes: readonly PlanRenderScene[]; hookText: string; ctaText: string; voicePath: string; voiceDurationMs: number; targetDurationMs: number; style?: VideoPlanStyle;
  captionStyle?: VideoCaptionStyle; musicPath?: string; hookPosition?: "TOP" | "MIDDLE" | "BOTTOM"; hookBand?: boolean }>;

/** Greedy word wrap; words longer than a line are kept whole rather than split mid-word. */
export function wrapText(text: string, maxChars: number, maxLines: number): string[] {
  const lines: string[] = [];
  for (const word of text.trim().split(/\s+/).filter(Boolean)) {
    const current = lines.at(-1);
    if (current !== undefined && (current + " " + word).length <= maxChars) lines[lines.length - 1] = `${current} ${word}`;
    else lines.push(word);
  }
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = `${kept[maxLines - 1]!.replace(/[.,;:!?]*$/, "")}…`;
  return kept;
}

/** Scene lengths stretched so the video is the target length, or long enough for the whole voiceover. */
export function planTimeline(scenes: readonly Readonly<{ durationMs: number }>[], targetDurationMs: number, voiceDurationMs: number): Readonly<{ totalMs: number; sceneMs: readonly number[] }> {
  const totalMs = Math.max(targetDurationMs, voiceDurationMs + VOICE_LEAD_IN_MS + VOICE_TAIL_MS);
  const planned = scenes.reduce((sum, scene) => sum + Math.max(1, scene.durationMs), 0);
  const sceneMs = scenes.map((scene) => Math.round((Math.max(1, scene.durationMs) / planned) * totalMs));
  sceneMs[sceneMs.length - 1] = totalMs - sceneMs.slice(0, -1).reduce((sum, value) => sum + value, 0);
  return { totalMs, sceneMs };
}

/** Foreground box that keeps the photo's aspect ratio inside the upper part of the frame (even pixel sizes). */
export function foregroundBox(width: number, height: number): Readonly<{ width: number; height: number }> {
  const maxW = 1000;
  const maxH = 1240;
  const scale = Math.min(maxW / width, maxH / height);
  const even = (value: number) => Math.max(2, Math.round((value * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

/** Smooth start and stop (smoothstep) for an FFmpeg expression that runs from 0 to 1. */
export const easeExpression = (progress: string) => `(${progress})*(${progress})*(3-2*(${progress}))`;
const round3 = (value: number) => Math.round(value * 1000) / 1000;

/** Zoom and visible-window position for zoompan. Every move is eased; stop motion keeps its even steps. */
export function motionExpressions(motion: VideoPlanMotion, frames: number, stepped = false, options: Readonly<{ focusX?: number; focusY?: number; punchFrame?: number }> = {}): Readonly<{ z: string; x: string; y: string }> {
  const frame = stepped ? `floor(on/${STOP_MOTION_STEP})*${STOP_MOTION_STEP}` : "on";
  const progress = `min(${frame}/${Math.max(1, frames - 1)},1)`;
  const e = stepped ? progress : easeExpression(progress);
  const punch = options.punchFrame !== undefined && !stepped ? `*(1+${PUNCH_ZOOM}*${easeExpression(`min(max(on-${options.punchFrame},0)/${PUNCH_FRAMES},1)`)})` : "";
  // The visible window is centred on (cx, cy), kept inside the image.
  const window = (cx: string, cy: string) => ({ x: `max(0,min((${cx})*iw-iw/zoom/2,iw-iw/zoom))`, y: `max(0,min((${cy})*ih-ih/zoom/2,ih-ih/zoom))` });
  const fx = round3(options.focusX ?? 0.5);
  const fy = round3(options.focusY ?? 0.5);
  const toward = (from: number, to: number, amount: string) => from === to ? String(from) : `${from}+${round3(to - from)}*${amount}`;
  const depth = fx !== 0.5 || fy !== 0.5 ? FOCUS_ZOOM : MOTION_ZOOM;
  if (motion === "ZOOM_OUT") return { z: `(${1 + depth}-${depth}*${e})${punch}`, ...window(toward(fx, 0.5, e), toward(fy, 0.5, e)) };
  if (motion === "PAN_LEFT") return { z: `(${1 + MOTION_ZOOM})${punch}`, x: `(iw-iw/zoom)*(1-${e})`, y: "ih/2-(ih/zoom/2)" };
  if (motion === "PAN_RIGHT") return { z: `(${1 + MOTION_ZOOM})${punch}`, x: `(iw-iw/zoom)*${e}`, y: "ih/2-(ih/zoom/2)" };
  if (motion === "PAN_UP") return { z: `(${1 + MOTION_ZOOM})${punch}`, x: "iw/2-(iw/zoom/2)", y: `(ih-ih/zoom)*(1-${e})` };
  if (motion === "PAN_DOWN") return { z: `(${1 + MOTION_ZOOM})${punch}`, x: "iw/2-(iw/zoom/2)", y: `(ih-ih/zoom)*${e}` };
  if (motion === "DRIFT") return { z: `(${1 + MOTION_ZOOM / 2}+${MOTION_ZOOM / 2}*${e})${punch}`, x: `(iw-iw/zoom)*(0.25+0.5*${e})`, y: `(ih-ih/zoom)*(0.65-0.3*${e})` };
  return { z: `(1+${depth}*${e})${punch}`, ...window(toward(0.5, fx, e), toward(0.5, fy, e)) };
}

/** Escapes a path for use inside an FFmpeg filter argument (Windows drive colons and backslashes included). */
export function filterPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

/** What loudnorm measured on the mixed audio in its first pass; the second pass corrects with these. */
export type LoudnessMeasurement = Readonly<{ input_i: string; input_tp: string; input_lra: string; input_thresh: string; target_offset: string }>;

/**
 * Voice (delayed, sped up when needed, faded out) plus optional music that ducks under the voice, then loudness and a
 * peak limiter. level=disabled stops alimiter adding its own make-up gain. loudnorm works at 192 kHz, so the audio
 * is resampled back to 48 kHz after it.
 */
export function audioFilterGraph(input: Readonly<{ voiceInput: string; musicInput?: string; totalMs: number; voiceTempo?: number; loudness?: LoudnessMeasurement | "measure" }>): string[] {
  const totalSec = (input.totalMs / 1000).toFixed(3);
  const voice = `[${input.voiceInput}]${input.voiceTempo && input.voiceTempo > 1 ? `atempo=${input.voiceTempo.toFixed(3)},` : ""}adelay=${VOICE_LEAD_IN_MS}|${VOICE_LEAD_IN_MS},apad,atrim=0:${totalSec},afade=t=out:st=${Math.max(0, input.totalMs / 1000 - 0.4).toFixed(3)}:d=0.4`;
  const filters = input.musicInput
    ? [`${voice},asplit=2[vo][vokey]`,
      `[${input.musicInput}]volume=${MUSIC_VOLUME},atrim=0:${totalSec},afade=t=in:st=0:d=0.6,afade=t=out:st=${Math.max(0, input.totalMs / 1000 - 1.2).toFixed(3)}:d=1.2[music]`,
      // The music dips while the voice speaks and comes back up in the pauses.
      "[music][vokey]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=400[ducked]",
      "[vo][ducked]amix=inputs=2:duration=first:normalize=0[mix]"]
    : [`${voice}[mix]`];
  const measured = input.loudness && input.loudness !== "measure" ? input.loudness : undefined;
  if (input.loudness === "measure") filters.push(`[mix]loudnorm=${LOUDNESS_TARGET}:print_format=json[a]`);
  else if (measured) filters.push(`[mix]loudnorm=${LOUDNESS_TARGET}:linear=true:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset},aresample=48000,alimiter=limit=${PEAK_LIMIT}:level=disabled[a]`);
  else filters.push(`[mix]alimiter=limit=${PEAK_LIMIT}:level=disabled[a]`);
  return filters;
}

/** First loudnorm pass: audio only, so it takes about a second. */
export function buildLoudnessMeasureArguments(input: Readonly<{ voicePath: string; musicPath?: string; totalMs: number; voiceTempo?: number }>): string[] {
  const graph = audioFilterGraph({ voiceInput: "0:a", ...(input.musicPath ? { musicInput: "1:a" } : {}), totalMs: input.totalMs, ...(input.voiceTempo ? { voiceTempo: input.voiceTempo } : {}), loudness: "measure" });
  return ["-hide_banner", "-nostats", "-i", input.voicePath, ...(input.musicPath ? ["-stream_loop", "-1", "-i", input.musicPath] : []), "-filter_complex", graph.join(";"), "-map", "[a]", "-f", "null", "-"];
}

/** Reads loudnorm's JSON report; undefined for silence or anything unusable, so the render falls back to the limiter alone. */
export function parseLoudness(stderr: string): LoudnessMeasurement | undefined {
  const start = stderr.lastIndexOf("{");
  const end = stderr.lastIndexOf("}");
  if (start < 0 || end < start) return undefined;
  try {
    const report = JSON.parse(stderr.slice(start, end + 1)) as Record<string, string>;
    const fields = ["input_i", "input_tp", "input_lra", "input_thresh", "target_offset"] as const;
    if (fields.some((field) => !Number.isFinite(Number(report[field])))) return undefined;
    if (Number(report.input_i) < -50) return undefined;
    return Object.fromEntries(fields.map((field) => [field, String(Number(report[field]))])) as LoudnessMeasurement;
  } catch {
    return undefined;
  }
}

export const PLAN_VIDEO_ENCODERS = ["libx264", "h264_nvenc"] as const;
export type PlanVideoEncoder = typeof PLAN_VIDEO_ENCODERS[number];

type TextLayer = Readonly<{ file: string; fontSize: number; y: number; startMs: number; endMs: number; box?: string; border?: number; color?: string }>;

/** Builds the FFmpeg argument list for one plan video. Pure: the caller writes the text files it references. */
export function buildPlanVideoArguments(input: Readonly<{
  scenes: readonly PlanRenderScene[]; sceneMs: readonly number[]; totalMs: number; voicePath: string; outputPath: string;
  fontPath: string; textLayers: readonly TextLayer[]; threads: number; style?: VideoPlanStyle; musicPath?: string; voiceTempo?: number; loudness?: LoudnessMeasurement;
  /** h264_nvenc encodes on an NVIDIA graphics card (the PC render worker); libx264 (the default) on the processor. */
  videoEncoder?: PlanVideoEncoder;
}>): string[] {
  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  const last = input.scenes.length - 1;
  const stop = input.style === "STOP_MOTION";
  // How scene i starts; stop motion always uses hard cuts. Each clip runs on by the length of the next transition.
  // Everything is counted in whole frames: with fractional scene lengths FFmpeg 6.1's xfade can run out of
  // frames and end the picture early while the voice continues. Each clip also runs a few spare frames past
  // its outgoing transition (xfade drops them), so the transition always has frames to work with.
  const toFrames = (ms: number) => Math.max(1, Math.round((ms / 1000) * PLAN_VIDEO_FPS));
  const seconds = (frames: number) => (frames / PLAN_VIDEO_FPS).toFixed(4);
  const into = (index: number) => { const transition = TRANSITIONS[stop ? "CUT" : input.scenes[index]?.transition ?? "FADE"]; return { name: transition.name, frames: toFrames(transition.ms) }; };
  const sceneFrames = input.sceneMs.map(toFrames);
  const clipFrames = (index: number) => sceneFrames[index]! + (index < last ? into(index + 1).frames + SPARE_FRAMES : 0);
  input.scenes.forEach((scene, index) => {
    if (scene.clip) args.push("-ss", (scene.clip.startMs / 1000).toFixed(3), "-t", seconds(clipFrames(index) + SPARE_FRAMES), "-i", scene.photoPath);
    else args.push("-loop", "1", "-framerate", String(PLAN_VIDEO_FPS), "-t", seconds(clipFrames(index)), "-i", scene.photoPath);
  });
  args.push("-i", input.voicePath);
  if (input.musicPath) args.push("-stream_loop", "-1", "-i", input.musicPath);
  const filters: string[] = [];
  input.scenes.forEach((scene, index) => {
    const frames = clipFrames(index);
    if (scene.clip) {
      // A finished clip fills the frame as it is: no zoom or pan, its own sound is not used.
      const handmadeClip = stop ? `,eq=brightness='0.025*sin(floor(n/${STOP_MOTION_STEP})*3.7)':eval=frame,noise=alls=7:allf=t` : "";
      filters.push(`[${index}:v]scale=${PLAN_VIDEO_WIDTH}:${PLAN_VIDEO_HEIGHT}:force_original_aspect_ratio=increase,crop=${PLAN_VIDEO_WIDTH}:${PLAN_VIDEO_HEIGHT},setsar=1,fps=${PLAN_VIDEO_FPS},tpad=stop_mode=clone:stop_duration=${seconds(frames)},trim=duration=${seconds(frames)},setpts=PTS-STARTPTS${handmadeClip},format=yuv420p[s${index}]`);
      return;
    }
    const full = scene.fullFrame === true;
    const box = full ? { width: PLAN_VIDEO_WIDTH, height: PLAN_VIDEO_HEIGHT } : foregroundBox(scene.photoWidth, scene.photoHeight);
    // Full-frame scenes are cropped to 9:16 and upscaled 1.5x (not 2x) to keep the zoom smooth without a 4K intermediate.
    const zoomSource = full ? `scale=${box.width * 1.5}:${box.height * 1.5}:force_original_aspect_ratio=increase,crop=${box.width * 1.5}:${box.height * 1.5}` : `scale=${box.width * 2}:${box.height * 2}`;
    const lift = full ? 0 : 140;
    // A punch-in lands just after the scene's own transition has finished.
    const motion = motionExpressions(scene.motion, frames, stop, { ...(scene.focusX !== undefined && scene.focusY !== undefined ? { focusX: scene.focusX, focusY: scene.focusY } : {}), ...(scene.punch ? { punchFrame: (index === 0 ? 0 : into(index).frames) + 2 } : {}) });
    // Stop motion: the photo tilts and shifts a little on every step, and the light flickers, like frames shot by hand.
    const step = `floor(n/${STOP_MOTION_STEP})`;
    const tilt = stop ? `,format=rgba,rotate=a='0.018*sin(${step}*7.13+${index})':c=none` : "";
    const position = stop ? `x='(W-w)/2+9*sin(${step}*12.99+${index})':y='(H-h)/2-${lift}+9*cos(${step}*7.77+${index})':eval=frame` : `(W-w)/2:(H-h)/2-${lift}`;
    const handmade = stop ? `,eq=brightness='0.025*sin(${step}*3.7)':eval=frame,noise=alls=7:allf=t` : "";
    // Upscaling before zoompan keeps slow zooms smooth instead of stepping a pixel at a time.
    filters.push(
      `[${index}:v]split[bgsrc${index}][fgsrc${index}]`,
      `[bgsrc${index}]scale=${PLAN_VIDEO_WIDTH}:${PLAN_VIDEO_HEIGHT}:force_original_aspect_ratio=increase,crop=${PLAN_VIDEO_WIDTH}:${PLAN_VIDEO_HEIGHT},gblur=sigma=30,eq=brightness=-0.06[bg${index}]`,
      `[fgsrc${index}]${zoomSource},zoompan=z='${motion.z}':x='${motion.x}':y='${motion.y}':d=1:s=${box.width}x${box.height}:fps=${PLAN_VIDEO_FPS}${tilt}[fg${index}]`,
      `[bg${index}][fg${index}]overlay=${position}:shortest=1${handmade},trim=duration=${seconds(frames)},setpts=PTS-STARTPTS,format=yuv420p[s${index}]`
    );
  });
  let stream = "s0";
  let offsetFrames = 0;
  for (let index = 1; index <= last; index++) {
    offsetFrames += sceneFrames[index - 1]!;
    const transition = into(index);
    filters.push(`[${stream}][s${index}]xfade=transition=${transition.name}:duration=${seconds(transition.frames)}:offset=${seconds(offsetFrames)}[x${index}]`);
    stream = `x${index}`;
  }
  const font = filterPath(input.fontPath);
  const text = input.textLayers.map((layer) => `drawtext=fontfile='${font}':textfile='${filterPath(layer.file)}':fontcolor=${layer.color ?? "white"}:fontsize=${layer.fontSize}:x=(w-text_w)/2:y=${layer.y}${layer.border ? `:borderw=${layer.border}:bordercolor=black` : ""}${layer.box ? `:box=1:boxcolor=${layer.box}:boxborderw=22` : ""}:enable='between(t,${(layer.startMs / 1000).toFixed(3)},${(layer.endMs / 1000).toFixed(3)})'`);
  filters.push(`[${stream}]${text.length ? text.join(",") : "null"},trim=duration=${(input.totalMs / 1000).toFixed(3)}[v]`);
  const totalSec = (input.totalMs / 1000).toFixed(3);
  // Music is looped or cut to the video length, fades in and out, and ducks under the voice.
  filters.push(...audioFilterGraph({ voiceInput: `${input.scenes.length}:a`, ...(input.musicPath ? { musicInput: `${input.scenes.length + 1}:a` } : {}), totalMs: input.totalMs,
    ...(input.voiceTempo ? { voiceTempo: input.voiceTempo } : {}), ...(input.loudness ? { loudness: input.loudness } : {}) }));
  args.push("-filter_complex", filters.join(";"), "-filter_complex_threads", String(input.threads), "-map", "[v]", "-map", "[a]",
    ...(input.videoEncoder === "h264_nvenc" ? ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "21", "-b:v", "0", "-profile:v", "high"] : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21"]),
    "-threads", String(input.threads), "-pix_fmt", "yuv420p", "-r", String(PLAN_VIDEO_FPS),
    "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "-t", totalSec, input.outputPath);
  return args;
}

export function defaultRenderFontPath(): string {
  if (process.platform === "win32") return "C:\\Windows\\Fonts\\arialbd.ttf";
  // macOS has no DejaVu; Arial Bold ships with every install. Lets render tests run on a Mac.
  if (process.platform === "darwin") return "/System/Library/Fonts/Supplemental/Arial Bold.ttf";
  return "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
}

function runProcess(command: string, args: readonly string[], timeoutMs: number, output: "stdout" | "stderr" = "stdout"): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => out.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => err.push(Buffer.from(chunk)));
    child.on("error", () => { clearTimeout(timer); reject(new DomainError("VIDEO_RENDER_TOOL_UNAVAILABLE", "FFmpeg is unavailable on this server.")); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(output === "stderr" ? err : out).toString("utf8"));
      else reject(new DomainError("VIDEO_RENDER_FAILED", `Video rendering failed: ${Buffer.concat(err).toString("utf8").slice(-400) || `exit ${code}`}`));
    });
  });
}

export class PlanVideoRenderer {
  constructor(private readonly options: Readonly<{ ffmpegPath?: string; ffprobePath?: string; fontPath?: string; threads?: number; lowPriority?: boolean; timeoutMs?: number; videoEncoder?: PlanVideoEncoder }> = {}) {}

  private get ffmpeg() { return this.options.ffmpegPath ?? "ffmpeg"; }
  private get ffprobe() { return this.options.ffprobePath ?? "ffprobe"; }

  async probe(path: string): Promise<Readonly<{ width?: number; height?: number; durationMs?: number }>> {
    const out = JSON.parse(await runProcess(this.ffprobe, ["-v", "error", "-show_entries", "stream=width,height:format=duration", "-of", "json", path], 30_000)) as { streams?: { width?: number; height?: number }[]; format?: { duration?: string } };
    const stream = out.streams?.find((item) => item.width && item.height);
    const duration = Number(out.format?.duration);
    return { ...(stream ? { width: Number(stream.width), height: Number(stream.height) } : {}), ...(Number.isFinite(duration) ? { durationMs: Math.round(duration * 1000) } : {}) };
  }

  /** Joins voice clips into one mono WAV with a short pause between them. */
  async joinAudio(paths: readonly string[], outputPath: string): Promise<string> {
    const inputs = paths.flatMap((path) => ["-i", path]);
    const parts = paths.map((_, index) => `[${index}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono[a${index}]`);
    const gaps = paths.slice(1).map((_, index) => `anullsrc=r=48000:cl=mono,atrim=0:0.25,aformat=sample_fmts=fltp[g${index}]`);
    const order = paths.map((_, index) => index === 0 ? "[a0]" : `[g${index - 1}][a${index}]`).join("");
    await runProcess(this.ffmpeg, ["-hide_banner", "-loglevel", "error", ...inputs, "-filter_complex", `${[...parts, ...gaps].join(";")};${order}concat=n=${paths.length * 2 - 1}:v=0:a=1[out]`, "-map", "[out]", "-y", outputPath], 60_000);
    return outputPath;
  }

  /** Renders to MP4 bytes. On Linux FFmpeg runs at the lowest CPU and disk priority so other services always come first. */
  async render(input: PlanRenderInput): Promise<Readonly<{ bytes: Uint8Array; durationMs: number }>> {
    if (!input.scenes.length) throw new DomainError("VIDEO_PLAN_INVALID", "A video needs at least one scene.");
    const fontPath = this.options.fontPath ?? defaultRenderFontPath();
    if (!existsSync(fontPath)) throw new DomainError("VIDEO_RENDER_FONT_MISSING", `The caption font is missing: ${fontPath}`);
    const root = await mkdtemp(join(tmpdir(), "koolezt-plan-video-"));
    try {
      const voiceTempo = voiceTempoFor(input.voiceDurationMs, input.targetDurationMs);
      const { totalMs, sceneMs } = planTimeline(input.scenes, input.targetDurationMs, Math.ceil(input.voiceDurationMs / voiceTempo));
      const layers: TextLayer[] = [];
      const addText = async (name: string, value: string, maxChars: number, maxLines: number, base: Omit<TextLayer, "file" | "y"> & { y: number; lineHeight: number }) => {
        const lines = wrapText(value, maxChars, maxLines);
        for (const [index, line] of lines.entries()) {
          const file = join(root, `${name}-${index}.txt`);
          await writeFile(file, line, "utf8");
          const { lineHeight: _l, ...layer } = base;
          void _l;
          layers.push({ ...layer, file, y: base.y + index * base.lineHeight });
        }
      };
      const captionStyle = input.captionStyle ?? "CLASSIC";
      const addCaption = async (name: string, value: string, startMs: number, endMs: number) => {
        if (captionStyle === "BOLD_POP") {
          // Big words pop in two at a time across the scene.
          const chunks = value.trim().split(/\s+/).reduce<string[]>((list, word, at) => { if (at % 2 === 0) list.push(word); else list[list.length - 1] += ` ${word}`; return list; }, []);
          const slice = (endMs - startMs) / chunks.length;
          for (const [at, chunk] of chunks.entries()) await addText(`${name}-${at}`, chunk.toUpperCase(), 13, 2, { fontSize: 104, border: 9, startMs: Math.round(startMs + at * slice), endMs: Math.round(startMs + (at + 1) * slice), y: Math.round(PLAN_VIDEO_HEIGHT * 0.64), lineHeight: 118 });
        } else if (captionStyle === "REVIEW") {
          await addText(name, value, 26, 3, { fontSize: 50, box: "white@0.95", color: "0x152746", startMs, endMs, y: Math.round(PLAN_VIDEO_HEIGHT * 0.7), lineHeight: 76 });
        } else if (captionStyle === "TITLE_CARD") {
          await addText(name, value.toUpperCase(), 20, 2, { fontSize: 64, box: "0xE95B28@0.95", startMs, endMs, y: Math.round(PLAN_VIDEO_HEIGHT * 0.72), lineHeight: 96 });
        } else {
          await addText(name, value, 24, 2, { fontSize: 58, box: "black@0.5", startMs, endMs, y: Math.round(PLAN_VIDEO_HEIGHT * 0.73), lineHeight: 84 });
        }
      };
      const hookEnd = Math.min(sceneMs[0]!, 3_200);
      // The hook sits at the top unless the plan moves it; a band puts a dark box behind it instead of an outline.
      const hookY = Math.round(PLAN_VIDEO_HEIGHT * (input.hookPosition === "MIDDLE" ? 0.42 : input.hookPosition === "BOTTOM" ? 0.64 : 0.1));
      const hookLook = input.hookBand ? { box: "black@0.68" } : { border: 7 };
      if (input.hookText.trim()) await addText("hook", input.hookText, 18, 3, { fontSize: 78, ...hookLook, startMs: 150, endMs: hookEnd, y: hookY, lineHeight: 96 });
      let start = 0;
      for (const [index, scene] of input.scenes.entries()) {
        const end = start + sceneMs[index]!;
        const captionStart = index === 0 ? hookEnd : start + 150;
        const captionEnd = index === input.scenes.length - 1 ? Math.min(end, totalMs - CTA_MS) : end;
        if (scene.caption.trim() && captionEnd - captionStart > 600) await addCaption(`caption${index}`, scene.caption, captionStart, captionEnd);
        start = end;
      }
      if (input.ctaText.trim()) await addText("cta", input.ctaText, 20, 2, { fontSize: 68, box: "0xE95B28@0.92", startMs: totalMs - CTA_MS, endMs: totalMs, y: Math.round(PLAN_VIDEO_HEIGHT * 0.78), lineHeight: 100 });
      const lowPriority = (this.options.lowPriority ?? true) && process.platform === "linux";
      // nice 19 + ionice idle: the kernel serves every other process first.
      const run = (args: readonly string[], timeoutMs: number, output: "stdout" | "stderr" = "stdout") => lowPriority ? runProcess("nice", ["-n", "19", "ionice", "-c", "3", this.ffmpeg, ...args], timeoutMs, output) : runProcess(this.ffmpeg, args, timeoutMs, output);
      // Loudness is measured on the audio alone first; if that fails the video still renders, with the limiter only.
      const loudness = parseLoudness(await run(buildLoudnessMeasureArguments({ voicePath: input.voicePath, ...(input.musicPath ? { musicPath: input.musicPath } : {}), totalMs, voiceTempo }), 60_000, "stderr").catch(() => ""));
      const outputPath = join(root, "video.mp4");
      const args = buildPlanVideoArguments({ scenes: input.scenes, sceneMs, totalMs, voicePath: input.voicePath, outputPath, fontPath, textLayers: layers, threads: this.options.threads ?? 2, voiceTempo, ...(input.style ? { style: input.style } : {}), ...(input.musicPath ? { musicPath: input.musicPath } : {}), ...(loudness ? { loudness } : {}), ...(this.options.videoEncoder ? { videoEncoder: this.options.videoEncoder } : {}) });
      await run(args, this.options.timeoutMs ?? 600_000);
      const probed = await this.probe(outputPath);
      if (probed.width !== PLAN_VIDEO_WIDTH || probed.height !== PLAN_VIDEO_HEIGHT) throw new DomainError("VIDEO_RENDER_FAILED", "The rendered video has the wrong size.");
      return { bytes: new Uint8Array(await readFile(outputPath)), durationMs: probed.durationMs ?? totalMs };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}
