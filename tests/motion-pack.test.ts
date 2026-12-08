import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeEditedPlan } from "@koolezt/application";
import { audioFilterGraph, buildPlanVideoArguments, easeExpression, motionExpressions, parseLoudness, PlanVideoRenderer } from "@koolezt/media";
import { captionReadMs, VIDEO_PLAN_MOTIONS, VIDEO_TRANSITIONS } from "@koolezt/domain";
import { captionFfmpegPath } from "./support/ffmpeg.js";

const ffmpeg = captionFfmpegPath();
const architecture = process.arch === "arm64" ? "arm64" : "x64";
const ffprobe = resolve(`node_modules/ffprobe-static/bin/${process.platform}/${architecture}/ffprobe${process.platform === "win32" ? ".exe" : ""}`);
const scene = (extra: Record<string, unknown> = {}) => ({ photoPath: "a.jpg", photoWidth: 1000, photoHeight: 1000, motion: "ZOOM_IN" as const, caption: "", durationMs: 3000, ...extra });

describe("motion pack: camera moves", () => {
  it("eases every move, but keeps stop motion's even steps", () => {
    const eased = motionExpressions("ZOOM_IN", 90);
    expect(eased.z).toContain(easeExpression("min(on/89,1)"));
    expect(motionExpressions("ZOOM_IN", 90, true).z).not.toContain("3-2*");
    // Pans keep a fixed zoom, so the easing is in their position.
    for (const motion of VIDEO_PLAN_MOTIONS) { const move = motionExpressions(motion, 90); expect(`${move.z} ${move.x} ${move.y}`).toContain("3-2*"); }
  });

  it("zooms toward the focus point, and stays centred without one", () => {
    const centred = motionExpressions("ZOOM_IN", 90);
    expect(centred.x).toBe("max(0,min((0.5)*iw-iw/zoom/2,iw-iw/zoom))");
    const focused = motionExpressions("ZOOM_IN", 90, false, { focusX: 0.8, focusY: 0.25 });
    expect(focused.x).toContain("0.5+0.3*");
    expect(focused.y).toContain("0.5+-0.25*");
    // Zooming out starts on the point and ends centred.
    expect(motionExpressions("ZOOM_OUT", 90, false, { focusX: 0.8, focusY: 0.25 }).x).toContain("0.8+-0.3*");
  });

  it("adds a punch-in after the scene's transition, never in stop motion", () => {
    expect(motionExpressions("PAN_LEFT", 90, false, { punchFrame: 11 }).z).toContain("on-11");
    expect(motionExpressions("PAN_LEFT", 90, true, { punchFrame: 11 }).z).not.toContain("on-11");
    const args = buildPlanVideoArguments({ scenes: [scene(), scene({ transition: "DIP_BLACK", punch: true })], sceneMs: [3000, 3000], totalMs: 6000, voicePath: "v.mp3", outputPath: "o.mp4", fontPath: "f.ttf", textLayers: [], threads: 1 }).join(" ");
    // DIP_BLACK lasts 500 ms = 15 frames, so the punch starts at frame 17 of the second scene.
    expect(args).toContain("on-17");
  });

  it("maps every transition to an FFmpeg xfade", () => {
    const transitions = VIDEO_TRANSITIONS.filter((transition) => transition !== "CUT");
    const scenes = [scene(), ...transitions.map((transition) => scene({ transition }))];
    const args = buildPlanVideoArguments({ scenes, sceneMs: scenes.map(() => 2000), totalMs: scenes.length * 2000, voicePath: "v.mp3", outputPath: "o.mp4", fontPath: "f.ttf", textLayers: [], threads: 1 }).join(" ");
    for (const name of ["fadewhite", "slideup", "smoothleft", "circleopen", "hblur", "fadeblack", "slideleft", "zoomin"]) expect(args).toContain(`xfade=transition=${name}:`);
  });
});

describe("motion pack: sound", () => {
  it("ducks music under the voice and limits peaks without make-up gain", () => {
    const graph = audioFilterGraph({ voiceInput: "1:a", musicInput: "2:a", totalMs: 15_000 }).join(";");
    expect(graph).toContain("[music][vokey]sidechaincompress=");
    expect(graph).toContain("alimiter=limit=0.891:level=disabled[a]");
    expect(graph).not.toContain("loudnorm");
    const corrected = audioFilterGraph({ voiceInput: "1:a", totalMs: 15_000, loudness: { input_i: "-23.5", input_tp: "-6.1", input_lra: "4.2", input_thresh: "-33.9", target_offset: "0.3" } }).join(";");
    expect(corrected).toContain("loudnorm=I=-14:TP=-1.5:LRA=11:linear=true:measured_I=-23.5:measured_TP=-6.1:measured_LRA=4.2:measured_thresh=-33.9:offset=0.3,aresample=48000,alimiter");
  });

  it("reads loudnorm's report and ignores silence or junk", () => {
    const report = `[Parsed_loudnorm_0 @ 0x1] \n{\n\t"input_i" : "-23.54",\n\t"input_tp" : "-6.10",\n\t"input_lra" : "4.20",\n\t"input_thresh" : "-33.90",\n\t"output_i" : "-14.0",\n\t"target_offset" : "0.30"\n}\n`;
    expect(parseLoudness(report)).toEqual({ input_i: "-23.54", input_tp: "-6.1", input_lra: "4.2", input_thresh: "-33.9", target_offset: "0.3" });
    expect(parseLoudness(report.replace("-23.54", "-inf"))).toBeUndefined();
    expect(parseLoudness(report.replace("-23.54", "-70.00"))).toBeUndefined();
    expect(parseLoudness("no report")).toBeUndefined();
  });
});

describe("motion pack: plans", () => {
  it("keeps a valid focus point and punch through an owner's edit, and drops bad ones", () => {
    const base = { photoAssetId: "p1", motion: "PAN_UP", caption: "Hi", durationMs: 3000 };
    const plan = normalizeEditedPlan({ title: "T", voiceover: "Hello", scenes: [{ ...base, focusX: 0.8123, focusY: "0.2", punch: true, transition: "FLASH" }, { ...base, focusX: 1.4, focusY: 0.2, punch: "yes" }, { ...base, focusX: 0.5, focusY: 0.5 }] });
    expect(plan.scenes[0]).toMatchObject({ motion: "PAN_UP", focusX: 0.812, focusY: 0.2, punch: true, transition: "FLASH" });
    expect(plan.scenes[1]).not.toHaveProperty("focusX");
    expect(plan.scenes[1]).not.toHaveProperty("punch");
    expect(plan.scenes[2]).not.toHaveProperty("focusX");
  });

  it("knows how long a caption needs to be read", () => {
    expect(captionReadMs("")).toBe(0);
    expect(captionReadMs("Shop now")).toBe(1200);
    expect(captionReadMs("A quiet place in the garden just for them")).toBe(9 * 350 + 300);
  });
});

describe("motion pack: real render", () => {
  it("renders every new move and transition with ducked music at about -14 LUFS", async () => {
    const root = await mkdtemp(join(tmpdir(), "koolezt-motion-pack-"));
    try {
      const photo = join(root, "photo.png");
      const voice = join(root, "voice.wav");
      const music = join(root, "music.wav");
      const make = (args: string[]) => execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args]);
      make(["-f", "lavfi", "-i", "testsrc2=s=1200x1200", "-frames:v", "1", photo]);
      // A quiet "voice" that pauses (so ducking has something to do) and a louder music bed.
      make(["-f", "lavfi", "-i", "sine=frequency=220:duration=11", "-af", "volume='0.08*gt(sin(2*PI*t/2),0)':eval=frame", voice]);
      make(["-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-af", "volume=0.5", music]);
      const motions = ["PAN_UP", "PAN_DOWN", "DRIFT", "ZOOM_IN", "ZOOM_OUT", "PAN_LEFT", "PAN_RIGHT"] as const;
      const transitions = [undefined, "FLASH", "SLIDE_UP", "SMOOTH", "CIRCLE", "BLUR", "DIP_BLACK"] as const;
      const scenes = motions.map((motion, index) => ({ photoPath: photo, photoWidth: 1200, photoHeight: 1200, motion, caption: index === 1 ? "Made from their photo" : "", durationMs: 2000,
        ...(transitions[index] ? { transition: transitions[index] } : {}), ...(motion === "ZOOM_IN" ? { focusX: 0.8, focusY: 0.2, punch: true } : {}), ...(index === 6 ? { fullFrame: true } : {}) }));
      const renderer = new PlanVideoRenderer({ ffmpegPath: ffmpeg, ffprobePath: ffprobe, lowPriority: false });
      const result = await renderer.render({ scenes, hookText: "A quiet place", ctaText: "Shop now", voicePath: voice, voiceDurationMs: 11_000, targetDurationMs: 14_000, musicPath: music });
      const out = join(root, "out.mp4");
      await (await import("node:fs/promises")).writeFile(out, result.bytes);
      expect(result.durationMs).toBeGreaterThanOrEqual(13_500);
      const probe = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_type,width,height,sample_rate", "-of", "json", out]).toString()) as { streams: { codec_type: string; width?: number; height?: number; sample_rate?: string }[] };
      expect(probe.streams.find((stream) => stream.codec_type === "video")).toMatchObject({ width: 1080, height: 1920 });
      expect(probe.streams.find((stream) => stream.codec_type === "audio")?.sample_rate).toBe("48000");
      // ebur128 writes its summary to stderr.
      const summary = spawnSync(ffmpeg, ["-hide_banner", "-nostats", "-i", out, "-af", "ebur128=peak=true", "-f", "null", "-"], { encoding: "utf8" }).stderr;
      const integrated = Number(/I:\s+(-?[\d.]+) LUFS/.exec(summary.slice(summary.lastIndexOf("Summary")))?.[1]);
      const peak = Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(summary.slice(summary.lastIndexOf("Summary")))?.[1]);
      expect(integrated).toBeGreaterThan(-15.5);
      expect(integrated).toBeLessThan(-12.5);
      expect(peak).toBeLessThanOrEqual(-0.5);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);
});
