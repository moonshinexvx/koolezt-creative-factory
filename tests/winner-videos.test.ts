import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { canonicalizeVideoPlan, CreativeDnaService, missingVoiceEnding, spreadScenePhotos, CreativeFactoryService, WinnerJobRunner, WinnerVideoService } from "@koolezt/application";
import type { VideoRenderer } from "@koolezt/application";
import { InMemoryCreativeDnaStore, InMemoryCreativeStrategyStore, InMemoryFactoryRepository, InMemoryPlanRenderJobStore, InMemoryRenderSettingsStore, InMemoryWinnerJobStore, InMemoryWinnerVideoStore } from "@koolezt/infrastructure";
import { FakeExternalMediaDeliveryProvider, InlineCompositionOutputIngestor, LocalReadyPublisher, LocalStorageProvider, MetadataMediaInspector, PlanVideoRenderer, buildPlanVideoArguments, planTimeline, voiceTempoFor, wrapText } from "@koolezt/media";
import { FakeCompositionProvider, FakeCreativeProvider, FakeSceneImageProvider, FakeVideoGenerationProvider, FakeVoiceProvider } from "@koolezt/providers";
import { sceneImagePrompt, SERVER_RENDER_WORKER_ID } from "@koolezt/domain";
import type { CreativeBrief, CreativeDnaPreprocessor } from "@koolezt/domain";
import { captionFfmpegPath } from "./support/ffmpeg.js";
import { CREATIVE_BRIEF_INSTRUCTIONS, VIDEO_SCRIPT_INSTRUCTIONS, winnerSourceOf } from "../packages/providers/src/creative-contract.js";

const architecture = process.arch === "arm64" ? "arm64" : "x64";
const ffmpeg = captionFfmpegPath();
const ffprobe = resolve(`node_modules/ffprobe-static/bin/${process.platform}/${architecture}/ffprobe${process.platform === "win32" ? ".exe" : ""}`);
const preprocessor: CreativeDnaPreprocessor = { async preprocess() { return { mediaMetadata: { durationMs: 15_000, width: 720, height: 1280, hasAudio: true, mimeType: "video/mp4" }, frames: [{ timestampMs: 0, mimeType: "image/jpeg", bytesBase64: "a", sha256: "f" }] }; } };

describe("video plan clean-up", () => {
  it("maps photo numbers to product photos, uses the main photo for unknown ones, and stretches scenes to the target length", () => {
    const plan = canonicalizeVideoPlan({
      title: "  Night porch  ", keepsFromWinner: "Product first", changes: "New hook", hookText: "one two three four five six seven eight nine ten", voiceover: "Hello there.", ctaText: "Shop now please today friends forever",
      scenes: [{ photo: 1, motion: "ZOOM_IN", caption: "First", seconds: 2 }, { photo: 9, motion: "PAN_LEFT", caption: "Missing photo", seconds: 5 }, { photo: 2, motion: "SPIN", caption: "Second", seconds: 2 }]
    }, ["photo-a", "photo-b"], 15_000)!;
    expect(plan.title).toBe("Night porch");
    // The unknown photo falls back to the main photo, then the photos are spread so no scene repeats the one before.
    expect(plan.scenes.map((scene) => [scene.photoAssetId, scene.motion])).toEqual([["photo-a", "ZOOM_IN"], ["photo-b", "PAN_LEFT"], ["photo-a", "ZOOM_IN"]]);
    expect(plan.scenes.reduce((sum, scene) => sum + scene.durationMs, 0)).toBe(15_000);
    expect(plan.hookText.split(" ")).toHaveLength(8);
    expect(plan.ctaText.split(" ")).toHaveLength(6);
    expect(canonicalizeVideoPlan({ voiceover: "x", scenes: [{ photo: 1 }] }, ["photo-a"], 15_000)).toBeUndefined();
  });

  it("spreads scenes over the product's mockups instead of reusing one design", () => {
    // Claude picked photo 1 for four of five scenes while six mockups exist.
    expect(spreadScenePhotos(["p1", "p1", "p1", "p1", "p4"], ["p1", "p2", "p3", "p4", "p5", "p6"])).toEqual(["p1", "p2", "p3", "p5", "p4"]);
    // A good choice is kept as it is.
    expect(spreadScenePhotos(["p3", "p1", "p2"], ["p1", "p2", "p3"])).toEqual(["p3", "p1", "p2"]);
    // Fewer photos than scenes: each is used about equally and never twice in a row.
    const few = spreadScenePhotos(["a", "a", "a", "a", "a"], ["a", "b"]);
    expect(few).toEqual(["a", "b", "a", "b", "a"]);
    expect(spreadScenePhotos(["a", "a"], ["a"])).toEqual(["a", "a"]);
  });

  it("times every clip and transition in whole frames with spare frames, so the picture never ends early", () => {
    // These scene lengths once made FFmpeg 6.1 stop the picture at 4.3s while the voice ran to 15s.
    const scenes = ([[1286, "WHIP"], [1286, "WHIP"], [1714, "ZOOM"], [3750, "CUT"], [3214, "CUT"], [3750, "CUT"]] as const).map(([durationMs, transition]) => ({ photoPath: "p.jpg", photoWidth: 1024, photoHeight: 1536, motion: "ZOOM_IN" as const, caption: "", durationMs, fullFrame: true, transition }));
    const { sceneMs, totalMs } = planTimeline(scenes, 15_000, 14_000);
    const args = buildPlanVideoArguments({ scenes, sceneMs, totalMs, voicePath: "v.mp3", outputPath: "o.mp4", fontPath: "f.ttf", textLayers: [], threads: 2 });
    const onFrame = (value: number) => Math.abs(value * 30 - Math.round(value * 30)) < 0.01;
    const clipSeconds = args.flatMap((arg, at) => arg === "-t" && args[at + 2] === "-i" && args[at + 3] === "p.jpg" ? [Number(args[at + 1])] : []);
    const graph = args[args.indexOf("-filter_complex") + 1]!;
    const fades = [...graph.matchAll(/xfade=transition=\w+:duration=([\d.]+):offset=([\d.]+)/g)].map((match) => ({ duration: Number(match[1]), offset: Number(match[2]) }));
    expect(clipSeconds).toHaveLength(6);
    expect([...clipSeconds, ...fades.flatMap((fade) => [fade.duration, fade.offset])].every(onFrame)).toBe(true);
    // Each clip outlasts the transition that leaves it by at least two frames.
    fades.forEach((fade, at) => {
      const clipStart = at === 0 ? 0 : fades[at - 1]!.offset;
      expect(clipStart + clipSeconds[at]!).toBeGreaterThanOrEqual(fade.offset + fade.duration + 2 / 30 - 0.001);
    });
  });

  it("wraps captions on word boundaries and lengthens the video when the voiceover is long", () => {
    expect(wrapText("Laser-cut steel built for the outdoors", 18, 3)).toEqual(["Laser-cut steel", "built for the", "outdoors"]);
    expect(wrapText("one two three four five six", 7, 2)).toEqual(["one two", "three…"]);
    expect(planTimeline([{ durationMs: 5_000 }, { durationMs: 5_000 }, { durationMs: 5_000 }], 15_000, 9_000)).toEqual({ totalMs: 15_000, sceneMs: [5_000, 5_000, 5_000] });
    expect(planTimeline([{ durationMs: 5_000 }, { durationMs: 10_000 }], 15_000, 17_000).totalMs).toBe(18_000);
  });
});

async function harness(options: Readonly<{ renderer?: VideoRenderer; loadAverage?: () => number; extra?: Partial<ConstructorParameters<typeof WinnerVideoService>[0]> }> = {}) {
  const root = await mkdtemp(join(tmpdir(), "winner-videos-"));
  const repository = new InMemoryFactoryRepository();
  const dna = new InMemoryCreativeDnaStore();
  const jobs = new InMemoryWinnerJobStore();
  const videos = new InMemoryWinnerVideoStore();
  const storage = new LocalStorageProvider(join(root, "media"));
  const provider = new FakeCreativeProvider();
  const factory = new CreativeFactoryService({ repository, strategyRepository: new InMemoryCreativeStrategyStore(repository), creativeDnaRepository: dna, creativeProvider: provider, videoProvider: new FakeVideoGenerationProvider(), voiceProvider: new FakeVoiceProvider(), compositionProvider: new FakeCompositionProvider(), externalMediaDelivery: new FakeExternalMediaDeliveryProvider(), compositionOutputIngestor: new InlineCompositionOutputIngestor(), storage, mediaInspector: new MetadataMediaInspector(), readyPublisher: new LocalReadyPublisher(join(root, "ready"), storage) });
  const project = await factory.createProjectFromBrief({ requestId: crypto.randomUUID(), name: "Dog address sign", creativeTopic: "Winners", productDetails: "A personalized address sign.", verifiedClaims: ["Laser-cut steel"], targetDurationSeconds: 15, actor: "owner" });
  const product = await repository.getProduct(project.productId);
  // A real JPEG product photo so the real-render test can use it.
  execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=1200x1500:d=1", "-frames:v", "1", "-y", join(root, "photo.jpg")]);
  const photo = await storage.put(`products/${product.id}/photo.jpg`, { bytes: new Uint8Array(await readFile(join(root, "photo.jpg"))), mimeType: "image/jpeg", extension: "jpg", metadata: {} });
  await repository.saveProduct({ ...product, assets: [{ id: photo.id, kind: "IMAGE", label: "Front", storageKey: photo.storageKey, mimeType: "image/jpeg" }] });
  const dnaService = new CreativeDnaService({ repository, dna, jobs, provider, storage, preprocessor });
  const source = await storage.put("history/winner.mp4", { bytes: new Uint8Array([0, 0, 0, 24, ...Buffer.from("ftypisom")]), mimeType: "video/mp4", extension: "mp4", metadata: {} });
  const reference = await dnaService.register({ productId: product.id, assetId: source.id, displayName: "Ad1", operatorStatus: "WINNER", actor: "owner" });
  const renderer: VideoRenderer = options.renderer ?? { probe: vi.fn(async () => ({ width: 1200, height: 1500, durationMs: 4_000 })), render: vi.fn(async () => ({ bytes: new Uint8Array([0, 0, 0, 24, ...Buffer.from("ftypisom")]), durationMs: 15_000 })) };
  const sceneImages = new FakeSceneImageProvider({ bytes: new Uint8Array(await readFile(join(root, "photo.jpg"))), mimeType: "image/jpeg", extension: "jpg" });
  const service = new WinnerVideoService({ repository, dna, videos, jobs, provider, voice: new FakeVoiceProvider(resolve("tests/fixtures/vertical-1080x1920.mp4")), storage, renderer, sceneImages, loadAverage: options.loadAverage ?? (() => 0), ...options.extra });
  const runner = new WinnerJobRunner({ jobs, handlers: { ANALYZE_WINNER: (job) => dnaService.runJob(job), WRITE_CREATIVE_BRIEF: (job) => service.writeBrief(job), WRITE_VIDEO_PLANS: (job) => service.writePlans(job), RENDER_VIDEO: (job) => service.renderVideo(job), GENERATE_SCENE_IMAGES: (job) => service.generateSceneImages(job) } });
  // Runs every due job; briefs waiting for the owner are approved with all their angles so plan tests can go end to end.
  const drain = async () => {
    let count = 0;
    for (;;) {
      while (await runner.runOnce()) count++;
      const waiting = (await videos.listBatches()).filter((batch) => batch.status === "BRIEF_READY");
      if (!waiting.length) return count;
      for (const batch of waiting) await service.approveBrief(batch.id, (batch.providerMetadata.brief as CreativeBrief).angles.map((angle) => angle.id));
    }
  };
  return { root, repository, dna, jobs, videos, storage, provider, sceneImages, product, photo, reference, dnaService, service, runner, renderer, drain, dispose: () => rm(root, { recursive: true, force: true }) };
}

describe("winner to videos", () => {
  it("analyzes a winner, writes plans from it, and makes only the chosen videos", async () => {
    const setup = await harness();
    try {
      await expect(setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" })).rejects.toMatchObject({ code: "WINNER_REPORT_REQUIRED" });
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      expect(await setup.drain()).toBe(1);
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await expect(setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" })).rejects.toMatchObject({ code: "VIDEO_PLANS_IN_PROGRESS" });
      await setup.drain();
      const [{ batch: written, videos }] = await setup.service.list(setup.reference.id) as unknown as [{ batch: { status: string }; videos: { id: string; status: string; plan: { scenes: { photoAssetId: string }[] } }[] }];
      expect(written.status).toBe("READY");
      expect(videos).toHaveLength(3);
      expect(videos.every((video) => video.status === "PLANNED" && video.plan.scenes.every((scene) => scene.photoAssetId === setup.photo.id))).toBe(true);
      await setup.service.makeVideos(batch.id, [videos[0]!.id, videos[2]!.id]);
      await setup.drain();
      const made = await setup.videos.listVideos(batch.id);
      expect(made.map((video) => video.status)).toEqual(["READY", "PLANNED", "READY"]);
      expect(made[0]!.outputAssetId).toBeDefined();
      expect(setup.renderer.render).toHaveBeenCalledTimes(2);
      await expect(setup.service.makeVideos(batch.id, [videos[0]!.id])).rejects.toMatchObject({ code: "NO_VIDEOS_SELECTED" });
    } finally { await setup.dispose(); }
  });

  it("waits instead of rendering while the server is busy", async () => {
    let load = 5;
    const setup = await harness({ loadAverage: () => load });
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [first] = await setup.videos.listVideos(batch.id);
      await setup.service.makeVideos(batch.id, [first!.id]);
      await setup.drain();
      expect(setup.renderer.render).not.toHaveBeenCalled();
      expect((await setup.jobs.list(first!.id))[0]).toMatchObject({ status: "PENDING", lastError: expect.stringContaining("Server busy") });
      expect((await setup.videos.getVideo(first!.id)).status).toBe("QUEUED");
      load = 0.3;
      const due = (await setup.jobs.list(first!.id))[0]!;
      await setup.jobs.finish(due.id, { status: "PENDING" }, new Date().toISOString());
      await setup.drain();
      expect((await setup.videos.getVideo(first!.id)).status).toBe("READY");
    } finally { await setup.dispose(); }
  });

  it("never retries a failed plan request and records why a video failed", async () => {
    const setup = await harness({ renderer: { probe: async () => ({ width: 100, height: 100, durationMs: 1000 }), render: async () => { throw Object.assign(new Error("boom"), { name: "DomainError" }); } } });
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      vi.spyOn(setup.provider, "planWinnerVideos").mockRejectedValueOnce(new Error("socket hang up"));
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      expect(await setup.videos.getBatch(batch.id)).toMatchObject({ status: "FAILED", failureMessage: "socket hang up" });
      expect(setup.provider.planWinnerVideos).toHaveBeenCalledTimes(1);
      const second = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [video] = await setup.videos.listVideos(second.id);
      await setup.service.makeVideos(second.id, [video!.id]);
      for (let i = 0; i < 6; i++) { await setup.drain(); const job = (await setup.jobs.list(video!.id))[0]!; if (job.status === "PENDING") await setup.jobs.finish(job.id, { status: "PENDING" }, new Date().toISOString()); }
      expect(await setup.videos.getVideo(video!.id)).toMatchObject({ status: "FAILED", failureMessage: "boom" });
    } finally { await setup.dispose(); }
  });

  it("renders a real vertical MP4 with FFmpeg from a product photo and voiceover", async () => {
    const setup = await harness({ renderer: new PlanVideoRenderer({ ffmpegPath: ffmpeg, ffprobePath: ffprobe, lowPriority: false }) });
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [video] = await setup.videos.listVideos(batch.id);
      await setup.service.makeVideos(batch.id, [video!.id]);
      await setup.drain();
      const made = await setup.videos.getVideo(video!.id);
      expect(made.status).toBe("READY");
      const asset = await setup.storage.getAsset(made.outputAssetId!);
      const bytes = await setup.storage.read(asset.storageKey);
      const out = join(setup.root, "made.mp4");
      await (await import("node:fs/promises")).writeFile(out, bytes);
      const probe = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", out]).toString()) as { streams: { codec_type: string; width?: number; height?: number }[]; format: { duration: string } };
      expect(probe.streams.find((stream) => stream.codec_type === "video")).toMatchObject({ width: 1080, height: 1920 });
      expect(probe.streams.some((stream) => stream.codec_type === "audio")).toBe(true);
      expect(Number(probe.format.duration)).toBeGreaterThanOrEqual(14.5);
    } finally { await setup.dispose(); }
  }, 120_000);

  it("lets the owner change a plan's photos and scenes, and keeps edits off videos being made", async () => {
    const setup = await harness();
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [first] = await setup.videos.listVideos();
      const scenes = [{ photoAssetId: setup.photo.id, motion: "PAN_LEFT" as const, caption: "My own caption", durationMs: 4000 }, { photoAssetId: setup.photo.id, motion: "ZOOM_OUT" as const, caption: "", durationMs: 2000 }];
      const edited = await setup.service.editPlan(first!.id, { ...first!.plan, title: "Edited", scenes });
      expect((await setup.videos.getVideo(first!.id)).plan).toMatchObject({ title: "Edited", scenes });
      expect(edited.status).toBe("PLANNED");
      await expect(setup.service.editPlan(first!.id, { ...first!.plan, scenes: [{ ...scenes[0]!, photoAssetId: crypto.randomUUID() }, scenes[1]!] })).rejects.toMatchObject({ code: "VIDEO_PHOTO_MISSING" });
      // A photo the plan already uses may stay even after it is removed from the product.
      const stored = await setup.videos.getVideo(first!.id);
      const kept = crypto.randomUUID();
      await setup.videos.updateVideo({ ...stored, plan: { ...stored.plan, scenes: stored.plan.scenes.map((sc, index) => index === 0 ? { ...sc, photoAssetId: kept } : sc) } });
      const keptPlan = (await setup.videos.getVideo(first!.id)).plan;
      expect((await setup.service.editPlan(first!.id, { ...keptPlan, title: "Kept photo" })).plan.scenes[0]!.photoAssetId).toBe(kept);
      await setup.service.makeVideos(first!.batchId, [first!.id]);
      await expect(setup.service.editPlan(first!.id, edited.plan)).rejects.toMatchObject({ code: "VIDEO_BUSY" });
    } finally { await setup.dispose(); }
  });

  it("writes stop-motion plans with image and video prompts per scene and renders them for real", async () => {
    const setup = await harness({ renderer: new PlanVideoRenderer({ ffmpegPath: ffmpeg, ffprobePath: ffprobe, lowPriority: false }) });
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const plansSpy = vi.spyOn(setup.provider, "planWinnerVideos");
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, style: "STOP_MOTION", actor: "owner" });
      await setup.drain();
      expect(plansSpy.mock.calls[0]![0]).toMatchObject({ style: "STOP_MOTION" });
      const [video] = await setup.videos.listVideos(batch.id);
      expect(video!.plan.style).toBe("STOP_MOTION");
      expect(video!.plan.scenes[0]).toMatchObject({ imagePrompt: expect.stringContaining("wooden table"), videoPrompt: expect.stringContaining("Slow push-in") });
      await setup.service.makeVideos(batch.id, [video!.id]);
      await setup.drain();
      const made = await setup.videos.getVideo(video!.id);
      expect(made).toMatchObject({ status: "READY" });
      expect(made.durationMs).toBeGreaterThanOrEqual(14_500);
    } finally { await setup.dispose(); }
  }, 120_000);

  it("makes AI scene images from each scene's prompt and the main photo, then renders them full frame", async () => {
    const setup = await harness({ renderer: new PlanVideoRenderer({ ffmpegPath: ffmpeg, ffprobePath: ffprobe, lowPriority: false }) });
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [video] = await setup.videos.listVideos(batch.id);
      const started = await setup.service.requestSceneImages(video!.id);
      expect(started.plan.scenes.every((scene) => scene.imageStatus === "GENERATING")).toBe(true);
      await expect(setup.service.makeVideos(batch.id, [video!.id])).rejects.toMatchObject({ code: "SCENE_IMAGES_IN_PROGRESS" });
      await expect(setup.service.editPlan(video!.id, video!.plan)).rejects.toMatchObject({ code: "SCENE_IMAGES_IN_PROGRESS" });
      await setup.drain();
      const withImages = await setup.videos.getVideo(video!.id);
      expect(withImages.plan.scenes.every((scene) => scene.imageStatus === "READY" && scene.sceneImageAssetId)).toBe(true);
      // The product rules go in front of each scene's own description.
      expect(setup.sceneImages.prompts).toEqual(video!.plan.scenes.map((scene) => sceneImagePrompt(scene.imagePrompt!)));
      expect(setup.sceneImages.prompts[0]).toMatch(/^Use the attached product photo as the exact product\.[\s\S]*Scene: Fake scene 1/);
      expect((await setup.storage.getAsset(withImages.plan.scenes[0]!.sceneImageAssetId!)).kind).toBe("IMAGE");
      // Reordering keeps each scene's image; an unknown image id falls back to the product photo.
      const [a, b, c] = withImages.plan.scenes;
      const reordered = await setup.service.editPlan(video!.id, { ...withImages.plan, scenes: [b!, a!, { ...c!, sceneImageAssetId: crypto.randomUUID() }] });
      expect(reordered.plan.scenes.map((scene) => scene.sceneImageAssetId)).toEqual([b!.sceneImageAssetId, a!.sceneImageAssetId, undefined]);
      await setup.service.makeVideos(batch.id, [video!.id]);
      await setup.drain();
      expect(await setup.videos.getVideo(video!.id)).toMatchObject({ status: "READY" });
    } finally { await setup.dispose(); }
  }, 120_000);

  it("writes a creative brief first, then scripts only from the angles the owner kept, reviewed by a critic", async () => {
    const setup = await harness();
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const scriptsSpy = vi.spyOn(setup.provider, "planWinnerVideos");
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      expect(batch.status).toBe("WRITING_BRIEF");
      while (await setup.runner.runOnce()) { /* brief only */ }
      const briefed = await setup.videos.getBatch(batch.id);
      expect(briefed.status).toBe("BRIEF_READY");
      const brief = briefed.providerMetadata.brief as CreativeBrief;
      expect(brief.angles.map((angle) => angle.id)).toEqual(["a1", "a2", "a3"]);
      expect(scriptsSpy).not.toHaveBeenCalled();
      await expect(setup.service.approveBrief(batch.id, ["nope"])).rejects.toMatchObject({ code: "CREATIVE_BRIEF_ANGLES_REQUIRED" });
      await setup.service.approveBrief(batch.id, ["a2", "a3"]);
      await setup.drain();
      expect(scriptsSpy.mock.calls[0]![0].brief!.angles.map((angle) => angle.id)).toEqual(["a2", "a3"]);
      const videos = await setup.videos.listVideos(batch.id);
      expect(videos).toHaveLength(3);
      expect(videos[0]!.plan).toMatchObject({ angle: "Perfect gift", format: "CUSTOMER_REVIEW", captionStyle: "BOLD_POP", musicMood: "UPBEAT", voice: "nova", review: { checks: { hook: "STRONG", claims: "VERIFIED" }, watchOut: "The middle scene may feel slow." } });
      expect(videos[0]!.plan.scenes[1]).toMatchObject({ shotType: "close-up", voiceLine: "Line 2.", transition: "WHIP" });
      expect((await setup.videos.getBatch(batch.id)).providerMetadata).toMatchObject({ reviewModel: "fake-review-v1" });
      // Owner edits keep the creative fields.
      const edited = await setup.service.editPlan(videos[0]!.id, { ...videos[0]!.plan, captionStyle: "REVIEW", title: "Mine" });
      expect(edited.plan).toMatchObject({ title: "Mine", captionStyle: "REVIEW", format: "CUSTOMER_REVIEW" });
      expect(edited.plan.scenes[1]).toMatchObject({ shotType: "close-up", transition: "WHIP" });
    } finally { await setup.dispose(); }
  });

  it("gives the brief and scripts this product's past results, and the scripts the Marketing Manager's notes on the kept angles", async () => {
    const pastResults = { videos: [{ title: "Old", onScreenHook: "Old hook", firstSpokenWords: "Hi", results: { spend: 50, purchases: 2 } }], note: "n" };
    const learnings = vi.fn(async () => pastResults);
    const setup = await harness({ extra: { learnings } });
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const briefSpy = vi.spyOn(setup.provider, "writeCreativeBrief");
      const scriptsSpy = vi.spyOn(setup.provider, "planWinnerVideos");
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      while (await setup.runner.runOnce()) { /* brief only */ }
      expect(briefSpy.mock.calls[0]![0]).toMatchObject({ pastResults });
      expect(briefSpy.mock.calls[0]![0].managerBriefNotes).toBeUndefined();
      const briefed = await setup.videos.getBatch(batch.id);
      const briefReview = { status: "READY", summary: "Keep a2", angles: [{ angleId: "a1", verdict: "DROP", reason: "Spent, no sales" }, { angleId: "a2", verdict: "KEEP", reason: "Sold", betterHook: "Her dog." }], requestedBy: "owner", requestedAt: "x", updatedAt: "x" };
      await setup.videos.updateBatch({ ...briefed, providerMetadata: { ...briefed.providerMetadata, briefReview } });
      await setup.service.approveBrief(batch.id, ["a2", "a3"]);
      await setup.drain();
      expect(scriptsSpy.mock.calls[0]![0]).toMatchObject({ pastResults, managerBriefNotes: { summary: "Keep a2", angles: [{ angleId: "a2", betterHook: "Her dog." }] } });
      expect(scriptsSpy.mock.calls[0]![0].managerBriefNotes!.angles).toHaveLength(1);
      expect(learnings).toHaveBeenCalledWith(briefed.productId);
    } finally { await setup.dispose(); }
  });

  it("keeps the drafts when the critic fails and lets the owner discard a brief", async () => {
    const setup = await harness();
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      vi.spyOn(setup.provider, "reviewVideoPlans").mockRejectedValueOnce(new Error("review timed out"));
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      expect(await setup.videos.getBatch(batch.id)).toMatchObject({ status: "READY", providerMetadata: { reviewError: "review timed out" } });
      expect((await setup.videos.listVideos(batch.id))[0]!.plan.review).toBeUndefined();
      const second = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      while (await setup.runner.runOnce()) { /* brief only */ }
      expect(await setup.service.discardBrief(second.id)).toMatchObject({ status: "FAILED", failureMessage: "Discarded by the owner." });
    } finally { await setup.dispose(); }
  });

  it("makes each AI scene image from the product photo that scene uses, not only the main photo", async () => {
    const setup = await harness();
    try {
      const second = await setup.storage.put(`products/${setup.product.id}/second.png`, { bytes: new Uint8Array([9, 9, 9]), mimeType: "image/png", extension: "png", metadata: {} });
      const product = await setup.repository.getProduct(setup.product.id);
      await setup.repository.saveProduct({ ...product, assets: [...product.assets, { id: second.id, kind: "IMAGE", label: "Mockup 2", storageKey: second.storageKey, mimeType: "image/png" }] });
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [video] = await setup.videos.listVideos(batch.id);
      // The fake scripts use photos 1, 2, 1 for their three scenes.
      expect(video!.plan.scenes.map((scene) => scene.photoAssetId)).toEqual([setup.photo.id, second.id, setup.photo.id]);
      await setup.service.requestSceneImages(video!.id);
      await setup.drain();
      expect(setup.sceneImages.references.map(([bytes]) => Array.from(bytes!).slice(0, 3))).toContainEqual([9, 9, 9]);
      expect(new Set(setup.sceneImages.references.map(([bytes]) => bytes!.length)).size).toBe(2);
    } finally { await setup.dispose(); }
  });

  it("uses an uploaded Kling clip for a scene, cut to the scene length from the chosen second", async () => {
    const setup = await harness({ renderer: new PlanVideoRenderer({ ffmpegPath: ffmpeg, ffprobePath: ffprobe, lowPriority: false }) });
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [video] = await setup.videos.listVideos(batch.id);
      execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=720x1280:d=5:r=24", "-pix_fmt", "yuv420p", "-y", join(setup.root, "kling.mp4")]);
      const clip = await setup.service.uploadSceneClip(video!.id, { bytes: new Uint8Array(await readFile(join(setup.root, "kling.mp4"))), mimeType: "video/mp4", extension: "mp4", filename: "kling.mp4" });
      expect(clip.durationMs).toBeGreaterThanOrEqual(4_900);
      await expect(setup.service.uploadSceneClip(video!.id, { bytes: new Uint8Array([1, 2, 3]), mimeType: "video/mp4", extension: "mp4", filename: "bad.mp4" })).rejects.toMatchObject({ code: "SCENE_CLIP_INVALID" });
      const current = await setup.videos.getVideo(video!.id);
      const scenes = current.plan.scenes.map((scene, index) => index === 1 ? { ...scene, sceneVideoAssetId: clip.assetId, videoStartMs: 1_000, videoDurationMs: clip.durationMs } : index === 2 ? { ...scene, sceneVideoAssetId: crypto.randomUUID() } : scene);
      const edited = await setup.service.editPlan(video!.id, { ...current.plan, scenes });
      expect(edited.plan.scenes[1]).toMatchObject({ sceneVideoAssetId: clip.assetId, videoStartMs: 1_000 });
      // A clip that was never uploaded for this plan is ignored.
      expect(edited.plan.scenes[2]!.sceneVideoAssetId).toBeUndefined();
      expect(edited.plan.uploadedClipIds).toEqual([clip.assetId]);
      await setup.service.makeVideos(batch.id, [video!.id]);
      await setup.drain();
      const made = await setup.videos.getVideo(video!.id);
      expect(made.status).toBe("READY");
      const out = join(setup.root, "with-clip.mp4");
      await (await import("node:fs/promises")).writeFile(out, await setup.storage.read((await setup.storage.getAsset(made.outputAssetId!)).storageKey));
      const probe = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", out]).toString()) as { streams: { codec_type: string; duration: string }[] };
      const picture = Number(probe.streams.find((stream) => stream.codec_type === "video")!.duration);
      const sound = Number(probe.streams.find((stream) => stream.codec_type === "audio")!.duration);
      expect(Math.abs(picture - sound)).toBeLessThan(0.2);
    } finally { await setup.dispose(); }
  }, 120_000);

  it("writes one Meta ad copy with each script, rewrites it on demand without remaking the video, and saves edits", async () => {
    const setup = await harness();
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [video] = await setup.videos.listVideos(batch.id);
      expect(video!.plan.adCopy).toEqual({ primaryTexts: ["Short text 1\nStory line one.\n🐶 Benefit one"], headlines: ["Headline one"], description: "Made for your door", callToAction: "SHOP_NOW" });
      await setup.service.makeVideos(batch.id, [video!.id]);
      await setup.drain();
      const rewritten = await setup.service.writeAdCopy(video!.id);
      expect(rewritten.status).toBe("READY");
      expect(rewritten.plan.adCopy).toMatchObject({ primaryTexts: [`Fresh copy for ${video!.plan.title}\nA story in two lines.\n✅ One`], headlines: ["New headline"], callToAction: "CUSTOMIZE" });
      // Only one text and one headline are kept: the ad post Publisher makes carries exactly one of each.
      const saved = await setup.service.saveAdCopy(video!.id, { primaryTexts: ["Mine", "Second version"], headlines: ["A headline that is far too long for a Meta ad headline field", "Other"], description: "Short", callToAction: "NOT_A_BUTTON" });
      expect(saved.plan.adCopy).toEqual({ primaryTexts: ["Mine"], headlines: ["A headline that is far too long for a Me"], description: "Short", callToAction: "SHOP_NOW" });
      expect(saved.status).toBe("READY");
      await expect(setup.service.saveAdCopy(video!.id, { primaryTexts: [], headlines: [] })).rejects.toMatchObject({ code: "AD_COPY_INVALID" });
    } finally { await setup.dispose(); }
  });

  it("deletes one plan or a whole set with the media they created, but never while something is being made", async () => {
    const setup = await harness();
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [first, second] = await setup.videos.listVideos(batch.id);
      await setup.service.makeVideos(batch.id, [first!.id]);
      await expect(setup.service.deleteVideo(first!.id)).rejects.toMatchObject({ code: "VIDEO_BUSY" });
      await expect(setup.service.deleteBatch(batch.id)).rejects.toMatchObject({ code: "VIDEO_BUSY" });
      await setup.drain();
      const made = await setup.videos.getVideo(first!.id);
      await setup.service.deleteVideo(first!.id);
      expect((await setup.videos.listVideos(batch.id)).map((video) => video.id)).not.toContain(first!.id);
      expect(setup.videos.discardedMedia).toContain(made.outputAssetId);
      await setup.service.deleteBatch(batch.id);
      await expect(setup.videos.getBatch(batch.id)).rejects.toMatchObject({ code: "VIDEO_BATCH_NOT_FOUND" });
      await expect(setup.videos.getVideo(second!.id)).rejects.toMatchObject({ code: "VIDEO_NOT_FOUND" });
      // Product photos are never touched.
      expect(setup.videos.discardedMedia).not.toContain(setup.photo.id);
      expect((await setup.repository.getProduct(setup.product.id)).assets.map((asset) => asset.id)).toContain(setup.photo.id);
    } finally { await setup.dispose(); }
  });

  it("borrows a winner's style for another product, and makes videos from a product with no winner", async () => {
    const setup = await harness();
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const otherPhoto = await setup.storage.put("products/other/photo.jpg", { bytes: new Uint8Array(await readFile(join(setup.root, "photo.jpg"))), mimeType: "image/jpeg", extension: "jpg", metadata: {} });
      const other = { ...setup.product, id: crypto.randomUUID(), slug: "colorful-dog-sign", name: "Colorful Dog Address Sign", creativeNotes: "The LED backlight and the white back plate", assets: [{ id: otherPhoto.id, kind: "IMAGE" as const, label: "Colorful", storageKey: otherPhoto.storageKey, mimeType: "image/jpeg" }] };
      await setup.repository.saveProduct(other);
      const briefSpy = vi.spyOn(setup.provider, "writeCreativeBrief");

      // A winner of the first product, used as the style for the second one.
      const borrowed = await setup.service.requestPlans({ referenceId: setup.reference.id, productId: other.id, count: 3, durationSeconds: 15, actor: "owner" });
      expect(borrowed).toMatchObject({ creativeReferenceId: setup.reference.id, productId: other.id });
      await setup.drain();
      expect(briefSpy.mock.calls[0]![0]).toMatchObject({ product: { name: "Colorful Dog Address Sign", focus: "The LED backlight and the white back plate" }, winner: { name: "Ad1", madeForOtherProduct: setup.product.name } });
      const borrowedVideos = await setup.videos.listVideos(borrowed.id);
      expect(borrowedVideos.every((video) => video.plan.scenes.every((scene) => scene.photoAssetId === otherPhoto.id))).toBe(true);

      // The same product as the winner: no "other product" note.
      await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      expect(briefSpy.mock.calls[1]![0].winner).not.toHaveProperty("madeForOtherProduct");

      // No winner at all: the brief gets only the product.
      const alone = await setup.service.requestPlans({ productId: other.id, count: 3, durationSeconds: 15, actor: "owner" });
      expect(alone.creativeReferenceId).toBeUndefined();
      await expect(setup.service.requestPlans({ productId: other.id, count: 3, durationSeconds: 15, actor: "owner" })).rejects.toMatchObject({ code: "VIDEO_PLANS_IN_PROGRESS" });
      await setup.drain();
      expect(briefSpy.mock.calls[2]![0]).not.toHaveProperty("winner");
      expect((await setup.videos.getBatch(alone.id)).status).toBe("READY");
      expect((await setup.videos.listVideos(alone.id))).toHaveLength(3);
      // The product page lists only its own winner-free sets; the winner page lists both sets that used the winner.
      expect((await setup.service.list(undefined, other.id)).map((entry) => entry.batch.id)).toEqual([alone.id]);
      expect((await setup.service.list(setup.reference.id)).map((entry) => entry.batch.id)).toContain(borrowed.id);
      expect((await setup.service.list(setup.reference.id)).map((entry) => entry.batch.id)).not.toContain(alone.id);
      await expect(setup.service.requestPlans({ count: 3, durationSeconds: 15, actor: "owner" })).rejects.toMatchObject({ code: "CREATIVE_REFERENCE_PRODUCT_REQUIRED" });
    } finally { await setup.dispose(); }
  });

  it("tells Claude whether the winner is for this product, another product, or missing", () => {
    expect(winnerSourceOf()).toBe("NONE");
    expect(winnerSourceOf({ madeForOtherProduct: "Sign" })).toBe("OTHER_PRODUCT");
    expect(winnerSourceOf({})).toBe("SAME_PRODUCT");
    expect(CREATIVE_BRIEF_INSTRUCTIONS(3, "PHOTO_MOTION", "OTHER_PRODUCT")).toContain("Borrow only how it sells");
    const none = CREATIVE_BRIEF_INSTRUCTIONS(3, "PHOTO_MOTION", "NONE");
    expect(none).toContain("There is no winning ad for this product yet");
    expect(none).not.toContain("what made the winner work");
    expect(VIDEO_SCRIPT_INSTRUCTIONS(3, 15, "PHOTO_MOTION", "NONE")).toContain("keepsFromWinner names the proven ad pattern");
    expect(CREATIVE_BRIEF_INSTRUCTIONS(3, "PHOTO_MOTION")).not.toContain("Borrow only");
  });

  it("starts a render cut off by a worker restart again at once, but never re-runs paid AI jobs", async () => {
    const jobs = new InMemoryWinnerJobStore();
    const now = new Date().toISOString();
    for (const [id, kind] of [["r", "RENDER_VIDEO"], ["b", "WRITE_CREATIVE_BRIEF"]] as const) {
      await jobs.enqueue({ id, kind, targetId: crypto.randomUUID(), operationKey: id, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now });
    }
    await jobs.claimNext(now, 60_000);
    await jobs.claimNext(now, 60_000);
    const seen: string[] = [];
    const runner = new WinnerJobRunner({ jobs, handlers: { RENDER_VIDEO: async (job: { kind: string }) => { seen.push(job.kind); return { status: "COMPLETED" }; }, WRITE_CREATIVE_BRIEF: async (job: { kind: string }) => { seen.push(job.kind); return { status: "COMPLETED" }; } } as never });
    expect(await runner.resumeInterruptedRenders()).toBe(1);
    while (await runner.runOnce()) { /* drain */ }
    expect(seen).toEqual(["RENDER_VIDEO"]);
    expect((await jobs.list()).find((job) => job.id === "b")!.status).toBe("RUNNING");
  });

  it("finds the sentences the voice model skipped at the end of the script", () => {
    const script = "One dog? Easy. Two? Still easy. Three? We've got room. Pick from over 100 breeds, plus your number and street. Up to four dogs. Nobody left off. Customize yours today.";
    // What the voice actually said in the Zero Favorites video: everything but the call to action.
    expect(missingVoiceEnding(script, "One dog? Easy. Two? Still easy. Three? We've got room. Pick from over 100 breeds plus your number and street. Up to 4 dogs. Nobody left off.")).toBe("Customize yours today.");
    expect(missingVoiceEnding(script, "One dog, easy. Two, still easy. Three, we've got room. Pick from over a hundred breeds plus your number and street. Up to four dogs. Nobody left off. Customize yours today!")).toBeUndefined();
    expect(missingVoiceEnding(script, "One dog? Easy. Two? Still easy. Three? We've got room. Pick from over 100 breeds, plus your number and street.")).toBe("Up to four dogs. Nobody left off. Customize yours today.");
    expect(missingVoiceEnding("Just one line.", "")).toBeUndefined();
  });

  it("adds a skipped call to action back to the voiceover and joins the audio for real", async () => {
    const renderer = new PlanVideoRenderer({ ffmpegPath: ffmpeg, ffprobePath: ffprobe });
    const setup = await harness({ renderer });
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [video] = await setup.videos.listVideos(batch.id);
      const voiceover = "Your dog greets everyone. Now your door does too. Customize yours today.";
      await setup.service.editPlan(video!.id, { ...video!.plan, voiceover });
      const transcribe = vi.fn(async () => ({ provider: "openai", model: "whisper-1", text: "Your dog greets everyone. Now your door does too.", segments: [] }));
      (setup.service as unknown as { d: Record<string, unknown> }).d.transcriber = { transcribe };
      const submit = vi.spyOn((setup.service as unknown as { d: { voice: { submit: (...args: unknown[]) => unknown } } }).d.voice, "submit");
      const joinAudio = vi.spyOn(renderer, "joinAudio");
      await setup.service.makeVideos(batch.id, [video!.id]);
      await setup.drain();
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls.map(([input]) => (input as { script: string }).script)).toEqual([voiceover, "Customize yours today."]);
      expect(joinAudio).toHaveBeenCalledTimes(1);
      expect((await setup.videos.getVideo(video!.id)).status).toBe("READY");
    } finally { await setup.dispose(); }
  }, 120_000);

  it("speeds a slightly long voiceover up to keep the chosen length, and never cuts words", () => {
    expect(voiceTempoFor(12_000, 15_000)).toBe(1);
    expect(voiceTempoFor(15_400, 15_000)).toBe(1.1);
    // A 19-second voice for a 15-second video is sped up at most 1.2x; the video then runs a little long instead.
    expect(voiceTempoFor(19_000, 15_000)).toBe(1.2);
    const args = buildPlanVideoArguments({ scenes: [{ photoPath: "a.jpg", photoWidth: 100, photoHeight: 100, motion: "ZOOM_IN", caption: "", durationMs: 15_000 }], sceneMs: [15_000], totalMs: 15_000, voicePath: "v.mp3", outputPath: "o.mp4", fontPath: "f.ttf", textLayers: [], threads: 1, voiceTempo: 1.1 });
    expect(args.join(" ")).toContain("atempo=1.100,adelay=");
  });

  it("attaches a clip the browser uploaded straight to storage, and refuses one from another product", async () => {
    const setup = await harness({ renderer: new PlanVideoRenderer({ ffmpegPath: ffmpeg, ffprobePath: ffprobe }) });
    try {
      await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID());
      await setup.drain();
      const batch = await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
      await setup.drain();
      const [video] = await setup.videos.listVideos(batch.id);
      const clipBytes = new Uint8Array(await readFile(resolve("tests/fixtures/vertical-1080x1920.mp4")));
      const mine = await setup.storage.put("clip.mp4", { bytes: clipBytes, mimeType: "video/mp4", extension: "mp4", metadata: { projectId: setup.product.id, purpose: "SCENE_VIDEO" } });
      expect(await setup.service.sceneClipTarget(video!.id)).toEqual({ productId: setup.product.id });
      const attached = await setup.service.attachSceneClip(video!.id, mine.id);
      expect(attached.assetId).toBe(mine.id);
      expect(attached.durationMs).toBeGreaterThan(500);
      expect((await setup.videos.getVideo(video!.id)).plan.uploadedClipIds).toContain(mine.id);
      const other = await setup.storage.put("other.mp4", { bytes: clipBytes, mimeType: "video/mp4", extension: "mp4", metadata: { projectId: crypto.randomUUID(), purpose: "SCENE_VIDEO" } });
      await expect(setup.service.attachSceneClip(video!.id, other.id)).rejects.toMatchObject({ code: "SCENE_CLIP_INVALID" });
    } finally { await setup.dispose(); }
  }, 60_000);
});

describe("rendering on the PC", () => {
  /** A set of plans with one video queued to be made. */
  async function queued(setup: Awaited<ReturnType<typeof harness>>) {
    if (!(await setup.videos.listBatches()).length) { await setup.dnaService.requestAnalysis(setup.reference.id, crypto.randomUUID()); await setup.drain(); }
    const batch = (await setup.videos.listBatches())[0] ?? await setup.service.requestPlans({ referenceId: setup.reference.id, count: 3, durationSeconds: 15, actor: "owner" });
    await setup.drain();
    const video = (await setup.videos.listVideos(batch.id)).find((item) => item.status === "PLANNED")!;
    await setup.service.makeVideos(batch.id, [video.id]);
    await setup.drain();
    const job = (await setup.jobs.list(video.id)).find((item) => item.kind === "RENDER_VIDEO")!;
    return { batch, video, job };
  }

  it("waits for the PC, makes the voiceover once, and finishes with the PC's video", async () => {
    const planRenders = new InMemoryPlanRenderJobStore();
    const setup = await harness({ extra: { planRenders, desktopWorkerOnline: async () => true } });
    try {
      const { video, job } = await queued(setup);
      expect((await setup.videos.getVideo(video.id)).status).toBe("RENDERING");
      expect(setup.renderer.render).not.toHaveBeenCalled();
      expect(job).toMatchObject({ status: "PENDING", lastError: "Waiting for the PC to render." });
      const [planJob] = await planRenders.latestForVideos([video.id]);
      expect(planJob).toMatchObject({ state: "WAITING", operationKey: `plan:${job.operationKey}` });
      // The recipe's files are stored, so the PC can download them.
      expect((await setup.storage.read(planJob!.recipe.voice.file.storageKey)).byteLength).toBe(planJob!.recipe.voice.file.byteSize);
      expect(planJob!.recipe.scenes[0]!.file.storageKey).toBe(setup.photo.storageKey);
      // Checking again neither makes a second voiceover nor a second job.
      await setup.service.renderVideo(job);
      expect(await planRenders.latestForVideos([video.id])).toEqual([expect.objectContaining({ id: planJob!.id })]);
      const claim = (await planRenders.claim("pc-1", 120_000))!;
      expect(await setup.service.renderVideo(job)).toMatchObject({ status: "PENDING", lastError: "Rendering on the PC." });
      const output = await setup.storage.put("winner-videos/pc.mp4", { bytes: new Uint8Array([0, 0, 0, 24, ...Buffer.from("ftypisom")]), mimeType: "video/mp4", extension: "mp4", metadata: {} });
      await planRenders.succeed(claim.job.id, "pc-1", claim.leaseToken, { assetId: output.id, sha256: output.sha256, durationMs: 15_200 });
      expect(await setup.service.renderVideo(job)).toEqual({ status: "COMPLETED" });
      expect(await setup.videos.getVideo(video.id)).toMatchObject({ status: "READY", outputAssetId: output.id, durationMs: 15_200 });
      expect(setup.renderer.render).not.toHaveBeenCalled();
    } finally { await setup.dispose(); }
  });

  it("renders on the server at once when the owner chose the server, even with the PC online", async () => {
    const planRenders = new InMemoryPlanRenderJobStore();
    const settings = new InMemoryRenderSettingsStore();
    const setup = await harness({ extra: { planRenders, desktopWorkerOnline: async () => true, adRenderPlace: () => settings.adVideos() } });
    try {
      expect(await settings.adVideos()).toBe("SERVER");
      const { video } = await queued(setup);
      expect((await setup.videos.getVideo(video.id)).status).toBe("READY");
      expect(setup.renderer.render).toHaveBeenCalledTimes(1);
      expect((await planRenders.latestForVideos([video.id]))[0]).toMatchObject({ state: "SUCCEEDED", workerId: SERVER_RENDER_WORKER_ID });
    } finally { await setup.dispose(); }
  });

  it("waits for the PC when the owner chose the PC", async () => {
    const planRenders = new InMemoryPlanRenderJobStore();
    const settings = new InMemoryRenderSettingsStore();
    await settings.setAdVideos("PC");
    const setup = await harness({ extra: { planRenders, desktopWorkerOnline: async () => true, adRenderPlace: () => settings.adVideos() } });
    try {
      const { job } = await queued(setup);
      expect(job).toMatchObject({ status: "PENDING", lastError: "Waiting for the PC to render." });
      expect(setup.renderer.render).not.toHaveBeenCalled();
    } finally { await setup.dispose(); }
  });

  it("renders on the server when no PC is online", async () => {
    const planRenders = new InMemoryPlanRenderJobStore();
    const setup = await harness({ extra: { planRenders, desktopWorkerOnline: async () => false } });
    try {
      const { video } = await queued(setup);
      expect((await setup.videos.getVideo(video.id)).status).toBe("READY");
      expect(setup.renderer.render).toHaveBeenCalledTimes(1);
      expect((await planRenders.latestForVideos([video.id]))[0]).toMatchObject({ state: "SUCCEEDED", workerId: SERVER_RENDER_WORKER_ID, serverAttempts: 1 });
    } finally { await setup.dispose(); }
  });

  it("takes over on the server when the PC fails a video or keeps it waiting too long", async () => {
    const planRenders = new InMemoryPlanRenderJobStore();
    let aheadMs = 0;
    const setup = await harness({ extra: { planRenders, desktopWorkerOnline: async () => true, now: () => new Date(Date.now() + aheadMs) } });
    try {
      const { video, job } = await queued(setup);
      const claim = (await planRenders.claim("pc-1", 120_000))!;
      await planRenders.fail(claim.job.id, "pc-1", claim.leaseToken, "PC_RENDER_FAILED", "Rendering on the PC failed.");
      expect(await setup.service.renderVideo(job)).toEqual({ status: "COMPLETED" });
      expect((await setup.videos.getVideo(video.id)).status).toBe("READY");
      expect(setup.renderer.render).toHaveBeenCalledTimes(1);

      const second = await queued(setup);
      expect((await setup.videos.getVideo(second.video.id)).status).toBe("RENDERING");
      // Ten minutes later the PC still has not taken it.
      aheadMs = 10 * 60_000 + 1;
      expect(await setup.service.renderVideo(second.job)).toEqual({ status: "COMPLETED" });
      expect(setup.renderer.render).toHaveBeenCalledTimes(2);
    } finally { await setup.dispose(); }
  });

  it("stops after the server's own tries fail and shows why", async () => {
    const planRenders = new InMemoryPlanRenderJobStore();
    const render = vi.fn(async () => { throw new Error("ffmpeg crashed"); });
    const setup = await harness({ renderer: { probe: async () => ({ width: 1200, height: 1500, durationMs: 4_000 }), render }, extra: { planRenders, desktopWorkerOnline: async () => false } });
    try {
      const { video, job } = await queued(setup);
      expect((await setup.videos.getVideo(video.id)).status).toBe("QUEUED");
      expect(await setup.service.renderVideo(job)).toMatchObject({ status: "PENDING" });
      expect(await setup.service.renderVideo(job)).toMatchObject({ status: "FAILED", lastError: "ffmpeg crashed" });
      expect(await setup.videos.getVideo(video.id)).toMatchObject({ status: "FAILED", failureMessage: "ffmpeg crashed" });
      expect(render).toHaveBeenCalledTimes(3);
      expect((await planRenders.latestForVideos([video.id]))[0]).toMatchObject({ state: "FAILED", serverAttempts: 3 });
    } finally { await setup.dispose(); }
  });
});
