import { spawn } from "node:child_process";
import { existsSync, createReadStream } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, relative, sep } from "node:path";
import type { BreedClipRecipe } from "@koolezt/domain";

/** Chrome or Edge on this PC (RENDER_WORKER_BROWSER first); without one the worker does not take breed videos. */
export function findBrowser(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const local = env.LOCALAPPDATA ?? "";
  const candidates = [
    env.RENDER_WORKER_BROWSER,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    local ? join(local, "Google", "Chrome", "Application", "chrome.exe") : undefined,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome", "/usr/bin/chromium"
  ];
  return candidates.find((path): path is string => Boolean(path) && existsSync(path!));
}

const TYPES: Readonly<Record<string, string>> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
/** Serves one folder on 127.0.0.1 only, read-only; nothing outside the folder can be reached. */
async function serveFolder(root: string) {
  const server = createServer((request, response) => {
    let name: string;
    try { name = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname).replace(/^\/+/, "") || "index.html"; } catch { response.writeHead(400).end(); return; }
    const path = normalize(join(root, name));
    const inside = relative(root, path);
    if (request.method !== "GET" || inside.startsWith("..") || inside.includes(`..${sep}`) || !TYPES[extname(path).toLowerCase()]) { response.writeHead(404).end(); return; }
    stat(path).then((info) => {
      if (!info.isFile()) throw new Error("not a file");
      response.writeHead(200, { "content-type": TYPES[extname(path).toLowerCase()]!, "cache-control": "no-store" });
      createReadStream(path).pipe(response);
    }).catch(() => response.writeHead(404).end());
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { port: (server.address() as AddressInfo).port, close: () => new Promise<void>((done) => server.close(() => done())) };
}

/** A small Chrome DevTools Protocol client over Node's WebSocket: one browser connection, one page session. */
class DevTools {
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      const pending = message.id ? this.waiting.get(message.id) : undefined;
      if (!pending) return;
      this.waiting.delete(message.id!);
      if (message.error) pending.reject(new Error(`Browser: ${message.error.message ?? "request failed"}`)); else pending.resolve(message.result);
    });
    socket.addEventListener("close", () => { for (const pending of this.waiting.values()) pending.reject(new Error("Browser connection closed.")); this.waiting.clear(); });
  }
  static async connect(url: string): Promise<DevTools> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolveOpen, rejectOpen) => { socket.addEventListener("open", () => resolveOpen()); socket.addEventListener("error", () => rejectOpen(new Error("Could not connect to the browser."))); });
    return new DevTools(socket);
  }
  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 60_000): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolveSend, rejectSend) => {
      const timer = setTimeout(() => { this.waiting.delete(id); rejectSend(new Error(`Browser did not answer ${method}.`)); }, timeoutMs);
      this.waiting.set(id, { resolve: (value) => { clearTimeout(timer); resolveSend(value as T); }, reject: (error) => { clearTimeout(timer); rejectSend(error); } });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  close() { this.socket.close(); }
}

const sleep = (ms: number) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

/** Starts the browser headless with its own throwaway profile and returns its DevTools address. */
async function launchBrowser(browserPath: string, profile: string) {
  await mkdir(profile, { recursive: true });
  const args = [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions",
    "--disable-background-networking", "--disable-sync", "--mute-audio", "--hide-scrollbars", "--force-device-scale-factor=1", "--window-size=1080,1920",
    "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader", ...(process.platform === "darwin" ? ["--use-angle=gl"] : []), "about:blank"
  ];
  const child = spawn(browserPath, args, { stdio: "ignore", windowsHide: true });
  const portFile = join(profile, "DevToolsActivePort");
  for (let waited = 0; waited < 30_000; waited += 200) {
    if (child.exitCode !== null) throw new Error("The browser closed at start.");
    const text = await readFile(portFile, "utf8").catch(() => "");
    const [port, path] = text.split(/\r?\n/);
    if (port && path) return { child, url: `ws://127.0.0.1:${port}${path}` };
    await sleep(200);
  }
  child.kill();
  throw new Error("The browser did not start in 30 seconds.");
}

type Evaluated<T> = { result: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };

/**
 * Records the papercut page frame by frame: the page's own clock is stepped one frame at a time (never real time), so
 * a slow PC makes the same video as a fast one. Frames go straight into FFmpeg; the paper sounds come from the page.
 */
export async function recordPapercut(input: Readonly<{
  browserPath: string; ffmpegPath: string; encoder: string; workspace: string; recipe: BreedClipRecipe; onProgress?: (percent: number) => void;
}>): Promise<Readonly<{ videoPath: string; paperPath?: string; pageMusicPath?: string }>> {
  const { recipe, workspace } = input;
  const frames = Math.round((recipe.durationMs / 1000) * recipe.fps);
  const server = await serveFolder(join(workspace, "page"));
  const browser = await launchBrowser(input.browserPath, join(workspace, "profile"));
  let tools: DevTools | undefined;
  try {
    tools = await DevTools.connect(browser.url);
    const { targetId } = await tools.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await tools.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const page = tools;
    const run = async <T>(expression: string, timeoutMs = 60_000): Promise<T | undefined> => {
      const answer = await page.send<Evaluated<T>>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId, timeoutMs);
      if (answer.exceptionDetails) throw new Error(`Papercut page: ${(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text ?? "script error").slice(0, 200)}`);
      return answer.result.value;
    };
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 1920, deviceScaleFactor: 1, mobile: false }, sessionId);
    await page.send("Page.enable", {}, sessionId);
    await page.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/index.html?size=1080x1920&capture` }, sessionId);
    for (let waited = 0; ; waited += 250) {
      const state = await run<{ ready: boolean; error?: string }>("({ ready: Boolean(window.__papercraft && window.__papercraft.ready), error: window.__papercutError })").catch(() => undefined);
      if (state?.error) throw new Error(`Papercut page: ${state.error.slice(0, 200)}`);
      if (state?.ready) break;
      if (waited > 180_000) throw new Error("The papercut page did not load in 3 minutes.");
      await sleep(250);
    }

    const videoPath = join(workspace, "frames.mp4");
    const encode = input.encoder === "h264_nvenc"
      ? ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "21", "-b:v", "0", "-profile:v", "high"]
      : ["-c:v", "libx264", "-preset", "medium", "-crf", "20", "-profile:v", "high"];
    const ffmpeg = spawn(input.ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "image2pipe", "-framerate", String(recipe.fps), "-c:v", "mjpeg", "-i", "-",
      "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
      ...encode, "-g", String(recipe.fps), "-r", String(recipe.fps), "-an", videoPath], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    let ffmpegError = "";
    ffmpeg.stdin.on("error", () => undefined);   // FFmpeg stopping early is reported by its exit code below
    ffmpeg.stderr.on("data", (chunk: Buffer) => { ffmpegError = (ffmpegError + chunk.toString()).slice(-400); });
    const finished = new Promise<void>((resolveEncode, rejectEncode) => {
      ffmpeg.on("error", () => rejectEncode(new Error("FFmpeg could not start.")));
      ffmpeg.on("close", (code) => (code === 0 ? resolveEncode() : rejectEncode(new Error(`Video rendering failed (FFmpeg ${code}): ${ffmpegError.trim()}`))));
    });
    finished.catch(() => undefined);   // awaited below; this only keeps an early failure from crashing the worker
    const write = (bytes: Buffer) => new Promise<void>((resolveWrite, rejectWrite) => { ffmpeg.stdin.write(bytes, (error) => (error ? rejectWrite(error) : resolveWrite())); });
    try {
      // The same start as the papercraft capture: restart, one tiny step, then one step (two sub-steps) per frame.
      await run("(__papercraft.restart(), __papercraft.step(1 / 600, 600), true)");
      for (let frame = 0; frame < frames; frame++) {
        if (frame) await run(`(__papercraft.step(${1 / recipe.fps}, ${recipe.fps * 2}), true)`);
        const shot = await page.send<{ data: string }>("Page.captureScreenshot", { format: "jpeg", quality: 92, fromSurface: true, captureBeyondViewport: false }, sessionId);
        await write(Buffer.from(shot.data, "base64"));
        if (frame % 30 === 0) input.onProgress?.(Math.round((frame / frames) * 100));
      }
    } catch (error) {
      ffmpeg.stdin.end();
      await finished.catch(() => undefined);
      throw error;
    }
    ffmpeg.stdin.end();
    await finished;
    const audio = await run<{ paperWavB64?: string; musicWavB64?: string }>(`__papercraft.renderAudio(${recipe.durationMs / 1000}).then((a) => ({ paperWavB64: a && a.paperWavB64, musicWavB64: a && a.musicWavB64 }))`, 180_000).catch(() => undefined);
    let paperPath: string | undefined;
    let pageMusicPath: string | undefined;
    if (audio?.paperWavB64) { paperPath = join(workspace, "paper.wav"); await writeFile(paperPath, Buffer.from(audio.paperWavB64, "base64")); }
    if (audio?.musicWavB64) { pageMusicPath = join(workspace, "page-music.wav"); await writeFile(pageMusicPath, Buffer.from(audio.musicWavB64, "base64")); }
    return { videoPath, ...(paperPath ? { paperPath } : {}), ...(pageMusicPath ? { pageMusicPath } : {}) };
  } finally {
    await tools?.send("Browser.close", {}, undefined, 5_000).catch(() => undefined);
    tools?.close();
    await sleep(500);
    if (browser.child.exitCode === null) browser.child.kill();
    await server.close();
    await sleep(300);
    await rm(join(workspace, "profile"), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The FFmpeg arguments that lay the voice lines on their start times over the paper sounds and soft music. */
export function papercutMixArgs(input: Readonly<{ videoPath: string; voices: readonly Readonly<{ path: string; startMs: number }>[]; paperPath?: string; musicPath?: string; musicVolume?: number; durationMs: number; outputPath: string }>): string[] {
  const seconds = (input.durationMs / 1000).toFixed(3);
  // Input 1 is silence exactly as long as the video: the mix ends with it, so a looped music track can never keep FFmpeg running.
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-i", input.videoPath, "-f", "lavfi", "-t", seconds, "-i", "anullsrc=r=48000:cl=stereo"];
  const filters: string[] = ["[1:a]anull[bed]"];
  const mix: string[] = ["[bed]"];
  input.voices.forEach((voice, index) => {
    args.push("-i", voice.path);
    filters.push(`[${index + 2}:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay=${Math.round(voice.startMs)}|${Math.round(voice.startMs)}[v${index}]`);
    mix.push(`[v${index}]`);
  });
  let next = input.voices.length + 2;
  if (input.paperPath) { args.push("-i", input.paperPath); filters.push(`[${next}:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=0.6[paper]`); mix.push("[paper]"); next++; }
  if (input.musicPath) {
    args.push("-stream_loop", "-1", "-i", input.musicPath);
    const fadeOut = Math.max(0, input.durationMs / 1000 - 1.2).toFixed(3);
    filters.push(`[${next}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=0:${seconds},volume=${input.musicVolume ?? 0.15},afade=t=in:d=0.6,afade=t=out:st=${fadeOut}:d=1.2[music]`);
    mix.push("[music]");
  }
  filters.push(`${mix.join("")}amix=inputs=${mix.length}:normalize=0:duration=first,alimiter=limit=0.9[a]`);
  args.push("-filter_complex", filters.join(";"), "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-t", seconds, "-movflags", "+faststart", input.outputPath);
  return args;
}

/** Runs FFmpeg once and waits; the last lines of its error output explain a failure. */
export function runFfmpeg(ffmpegPath: string, args: readonly string[]): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let error = "";
    child.stderr.on("data", (chunk: Buffer) => { error = (error + chunk.toString()).slice(-400); });
    child.on("error", () => rejectRun(new Error("FFmpeg could not start.")));
    child.on("close", (code) => (code === 0 ? resolveRun() : rejectRun(new Error(`Video rendering failed (FFmpeg ${code}): ${error.trim()}`))));
  });
}
