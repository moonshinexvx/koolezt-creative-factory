/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BREED_CLIP_TAIL_MS, BreedPapercutService, breedClipLines, breedClipTimeline, breedPosePrompt, breedPropPrompt } from "@koolezt/application";
import { InMemoryBreedArtStore, InMemoryBreedClipStore } from "@koolezt/infrastructure";
import { breedClipFiles } from "@koolezt/domain";
import type { BreedScript, BreedVideo, GeneratedAsset, StorageProvider } from "@koolezt/domain";
import { papercutMixArgs } from "../apps/render-worker/src/papercut.js";
import { pageRecipe } from "../apps/render-worker/src/breed-job.js";

const script = (approved: boolean, angle = "Where they come from"): BreedScript => ({
  angle, hook: "Think the French Bulldog is French?", ending: "Follow for more!", words: 30, seconds: 12, dropped: [],
  beats: [{ text: "Their ancestors were English.", factIds: ["f1"] }, { text: "Paris loved them in the 1890s.", factIds: ["f2"] }, { text: "Americans kept the bat ears.", factIds: ["f3"] }],
  ...(approved ? { approvedBy: "owner", approvedAt: "2026-12-01T00:00:00.000Z" } : {})
});
const BREED: BreedVideo = {
  id: "11111111-1111-4111-8111-111111111111", species: "DOG", breed: "French Bulldog", status: "APPROVED", position: 1, requestedBy: "owner", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  factSheet: { breed: "French Bulldog", species: "DOG", facts: [], scripts: [script(true), script(false, "Life with one")], skippedScripts: [], sourcesSeen: 4 }
};

class MemoryStorage implements StorageProvider {
  readonly assets = new Map<string, GeneratedAsset>();
  readonly bytes = new Map<string, Uint8Array>();
  async put(key: string, payload: any): Promise<GeneratedAsset> {
    const asset: GeneratedAsset = { id: `asset-${this.assets.size + 1}`, kind: payload.mimeType.startsWith("image/") ? "IMAGE" : "AUDIO", storageKey: key, mimeType: payload.mimeType, byteSize: payload.bytes.byteLength,
      sha256: createHash("sha256").update(payload.bytes).update(key).digest("hex"), metadata: payload.metadata, createdAt: "2026-12-01T00:00:00.000Z" } as GeneratedAsset;
    this.assets.set(asset.id, asset); this.bytes.set(key, payload.bytes);
    return asset;
  }
  async read(key: string) { return this.bytes.get(key)!; }
  async getAsset(id: string) { return this.assets.get(id)!; }
}

function setup(options: { images?: boolean; voice?: boolean } = {}) {
  const art = new InMemoryBreedArtStore();
  const clips = new InMemoryBreedClipStore();
  const storage = new MemoryStorage();
  const generate = vi.fn(async (input: { prompt: string; referenceImages: readonly unknown[] }) => ({ bytes: new Uint8Array([1, 2, 3, input.referenceImages.length]), mimeType: "image/png", extension: "png", model: "gpt-image-2" }));
  const spoken: string[] = [];
  const voice = {
    submit: vi.fn(async (input: { script: string }) => { spoken.push(input.script); return { providerTaskId: `task-${spoken.length}`, requestId: "r", provider: "openai", model: "tts", metadata: {} }; }),
    getStatus: vi.fn(async (id: string) => ({ state: "SUCCEEDED" as const, result: { bytes: new TextEncoder().encode(id), mimeType: "audio/mpeg", extension: "mp3", metadata: {} } }))
  };
  const service = new BreedPapercutService({
    breeds: { get: async () => structuredClone(BREED) } as any, art, clips, storage,
    ...(options.images === false ? {} : { images: { model: "gpt-image-2", generate } }),
    ...(options.voice === false ? {} : { voice: voice as any }),
    probe: async () => ({ durationMs: 2000 }), now: () => new Date("2026-12-12T10:00:00.000Z")
  });
  return { service, art, clips, storage, generate, voice, spoken };
}
async function makeAllArt(s: ReturnType<typeof setup>) {
  await s.service.requestArt(BREED.id);
  while (await s.service.runArtOnce()) { /* every image */ }
}

describe("breed papercut prompts and timing", () => {
  it("draws the sitting pose from words and redraws the others from it, props without animals or text", () => {
    expect(breedPosePrompt("DOG", "French Bulldog", "sit")).toMatch(/unmistakable French Bulldog.*red collar.*sitting upright/);
    expect(breedPosePrompt("CAT", "Maine Coon", "sit")).toContain("papercraft Maine Coon cat");
    expect(breedPosePrompt("DOG", "French Bulldog", "wave")).toMatch(/^The same French Bulldog as in the attached image.*waving/);
    expect(breedPropPrompt("French Bulldog", "Paris loved them.")).toMatch(/"Paris loved them\.".*without any animal or person.*no see-through holes.*no text/);
    for (const prompt of [breedPosePrompt("DOG", "Pug", "side"), breedPropPrompt("Pug", "x")]) expect(prompt).toContain("#F3EAD6");
  });

  it("places each line after the one before with a pause and ends a little after the last", () => {
    expect(breedClipTimeline([2000, 1500, 1000])).toEqual({ starts: [400, 2700, 4500], durationMs: 5500 + BREED_CLIP_TAIL_MS });
  });

  it("speaks the hook, the facts and the ending, with a pose each and a prop where one was made", () => {
    const lines = breedClipLines(script(true), 0, new Set(["prop:0:0"]));
    expect(lines.map((line) => line.pose)).toEqual(["sit", "side", "happy", "sit", "wave"]);
    expect(lines.map((line) => line.prop)).toEqual([undefined, "prop:0:0", undefined, undefined, undefined]);
    expect(lines[0]!.text).toBe("Think the French Bulldog is French?");
  });
});

describe("breed paper art", () => {
  it("asks for four poses and two props per approved script only, and refuses without approved scripts or OpenAI", async () => {
    const s = setup();
    const art = await s.service.requestArt(BREED.id);
    expect(art.map((item) => item.key).sort()).toEqual(["pose:happy", "pose:side", "pose:sit", "pose:wave", "prop:0:0", "prop:0:1"]);
    expect(art.every((item) => item.status === "PENDING")).toBe(true);
    // asking again keeps what exists
    expect((await s.service.requestArt(BREED.id)).map((item) => item.id).sort()).toEqual(art.map((item) => item.id).sort());
    await expect(setup({ images: false }).service.requestArt(BREED.id)).rejects.toMatchObject({ code: "BREED_ART_NOT_CONFIGURED" });
  });

  it("makes the sitting pose first, then the other poses from it; props never get a reference", async () => {
    const s = setup();
    await makeAllArt(s);
    const calls = s.generate.mock.calls.map(([input]) => input);
    expect(calls).toHaveLength(6);
    expect(calls[0]!.prompt).toContain("sitting upright");
    expect(calls[0]!.referenceImages).toHaveLength(0);
    for (const call of calls.filter((input) => input.prompt.startsWith("The same"))) expect(call.referenceImages).toHaveLength(1);
    for (const call of calls.filter((input) => input.prompt.startsWith("A single papercraft prop"))) expect(call.referenceImages).toHaveLength(0);
    const art = await s.art.list([BREED.id]);
    expect(art.every((item) => item.status === "READY" && item.assetId)).toBe(true);
    expect([...s.storage.assets.values()].every((asset) => asset.metadata.purpose === "BREED_ART" && asset.metadata.projectId === BREED.id)).toBe(true);
  });

  it("fails an image without trying again, waits for the sitting pose, and makes it again only on Redo", async () => {
    const s = setup();
    s.generate.mockRejectedValueOnce(new Error("network"));
    await s.service.requestArt(BREED.id);
    await s.service.runArtOnce();
    const sit = (await s.art.list([BREED.id])).find((item) => item.key === "pose:sit")!;
    expect(sit).toMatchObject({ status: "FAILED", error: "The image could not be made." });
    while (await s.service.runArtOnce()) { /* props only: the poses wait for the sitting one */ }
    expect(s.generate).toHaveBeenCalledTimes(3);
    expect((await s.art.list([BREED.id])).filter((item) => item.status === "PENDING").map((item) => item.key).sort()).toEqual(["pose:happy", "pose:side", "pose:wave"]);
    await s.service.redoArt(sit.id);
    while (await s.service.runArtOnce()) { /* the rest */ }
    expect((await s.art.list([BREED.id])).every((item) => item.status === "READY")).toBe(true);
    // while an image is being made it cannot be redone
    await s.service.redoArt(sit.id);
    expect(await s.art.claimNext("2026-12-12T10:00:00.000Z")).toMatchObject({ key: "pose:sit", status: "RUNNING" });
    await expect(s.service.redoArt(sit.id)).rejects.toMatchObject({ code: "BREED_ART_BUSY" });
  });

  it("fails images cut off by a restart instead of paying for them again", async () => {
    const s = setup();
    await s.service.requestArt(BREED.id);
    await s.art.claimNext("2026-12-12T10:00:00.000Z");
    expect(await s.service.failInterrupted()).toEqual({ art: 1, clips: 0 });
    expect((await s.art.list([BREED.id])).find((item) => item.key === "pose:sit")).toMatchObject({ status: "FAILED" });
  });
});

describe("breed videos", () => {
  it("needs an approved script and the four poses", async () => {
    const s = setup();
    await expect(s.service.requestClip(BREED.id, 1, "owner")).rejects.toMatchObject({ code: "BREED_SCRIPT_NOT_APPROVED" });
    await expect(s.service.requestClip(BREED.id, 0, "owner")).rejects.toMatchObject({ code: "BREED_ART_NOT_READY" });
    await expect(setup({ voice: false }).service.requestClip(BREED.id, 0, "owner")).rejects.toMatchObject({ code: "BREED_VOICE_NOT_CONFIGURED" });
  });

  it("voices every line, times them, and hands a complete recipe to the PC", async () => {
    const s = setup();
    await makeAllArt(s);
    const clip = await s.service.requestClip(BREED.id, 0, "owner");
    await expect(s.service.requestClip(BREED.id, 0, "owner")).rejects.toMatchObject({ code: "BREED_CLIP_BUSY" });
    expect(await s.service.prepareClipOnce()).toBe(true);
    expect(s.spoken).toEqual(["Think the French Bulldog is French?", "Their ancestors were English.", "Paris loved them in the 1890s.", "Americans kept the bat ears.", "Follow for more!"]);
    const ready = await s.clips.get(clip.id);
    expect(ready.status).toBe("WAITING");
    const recipe = ready.recipe!;
    expect(recipe.lines.map((line) => line.startMs)).toEqual([400, 2700, 5000, 7300, 9600]);
    expect(recipe.durationMs).toBe(9600 + 2000 + BREED_CLIP_TAIL_MS);
    expect(Object.keys(recipe.images).sort()).toEqual(["happy", "prop:0:0", "prop:0:1", "side", "sit", "wave"]);
    expect(recipe.lines.map((line) => line.prop)).toEqual([undefined, "prop:0:0", "prop:0:1", undefined, undefined]);
    expect(breedClipFiles(recipe)).toHaveLength(5 + 6);
    // the PC's page gets the lines and the image file names, never storage keys
    const page = pageRecipe({ recipe } as any);
    expect(page.images).toMatchObject({ sit: "art-sit.png", "prop:0:0": "art-prop-0-0.png" });
    expect(JSON.stringify(page)).not.toContain("breed-art/");
    // a video waiting for the PC cannot be asked for again
    await expect(s.service.requestClip(BREED.id, 0, "owner")).rejects.toMatchObject({ code: "BREED_CLIP_BUSY" });
  });

  it("fails a voice that could not be made and lets the owner ask again", async () => {
    const s = setup();
    await makeAllArt(s);
    s.voice.submit.mockRejectedValueOnce(new Error("network"));
    const clip = await s.service.requestClip(BREED.id, 0, "owner");
    await s.service.prepareClipOnce();
    expect(await s.clips.get(clip.id)).toMatchObject({ status: "FAILED", error: "The voice could not be made." });
    expect(s.voice.submit).toHaveBeenCalledTimes(1);
    expect(await s.service.requestClip(BREED.id, 0, "owner")).toMatchObject({ id: clip.id, status: "QUEUED" });
  });

  it("sends a video the PC failed straight back to the PC with the same recipe, without a new voice", async () => {
    const clips = new InMemoryBreedClipStore();
    const clip = await clips.request(BREED.id, 0, "owner", "t1");
    await clips.claimPrepare("t1");
    await clips.prepared(clip.id, { version: 1, durationMs: 10_000 } as any, "t1");
    const claim = (await clips.claimRender("pc-1", 60_000))!;
    await clips.fail(clip.id, "pc-1", claim.leaseToken, "Browser closed");
    expect(await clips.request(BREED.id, 0, "owner", "t2")).toMatchObject({ status: "WAITING", recipe: { durationMs: 10_000 } });
    expect(await clips.claimPrepare("t2")).toBeUndefined();
  });

  it("leases a waiting video to one PC at a time and accepts its result only with the lease", async () => {
    let now = new Date("2026-12-12T10:00:00.000Z");
    const clips = new InMemoryBreedClipStore(() => now);
    const clip = await clips.request(BREED.id, 0, "owner", now.toISOString());
    await clips.claimPrepare(now.toISOString());
    await clips.prepared(clip.id, { version: 1, durationMs: 10_000 } as any, now.toISOString());
    const claim = (await clips.claimRender("pc-1", 60_000))!;
    expect(claim.clip).toMatchObject({ status: "RENDERING", workerId: "pc-1" });
    expect(await clips.claimRender("pc-2", 60_000)).toBeUndefined();
    await expect(clips.succeed(clip.id, "pc-2", claim.leaseToken, { assetId: "a", durationMs: 1 })).rejects.toMatchObject({ code: "BREED_CLIP_LEASE_INVALID" });
    await expect(clips.progress(clip.id, "pc-1", "wrong-token-wrong-token", "Rendering", 10)).rejects.toMatchObject({ code: "BREED_CLIP_LEASE_INVALID" });
    now = new Date(now.getTime() + 120_000);
    const again = (await clips.claimRender("pc-2", 60_000))!;
    await expect(clips.renew(clip.id, "pc-1", claim.leaseToken, 60_000)).rejects.toMatchObject({ code: "BREED_CLIP_LEASE_INVALID" });
    expect(await clips.succeed(clip.id, "pc-2", again.leaseToken, { assetId: "video", durationMs: 9_980 })).toMatchObject({ status: "READY", outputAssetId: "video", outputDurationMs: 9_980 });
  });
});

describe("papercut sound mix", () => {
  it("lays each voice on its start time over the paper sounds and soft music, cut to the video's length", () => {
    const args = papercutMixArgs({ videoPath: "v.mp4", voices: [{ path: "a.mp3", startMs: 400 }, { path: "b.mp3", startMs: 2700 }], paperPath: "p.wav", musicPath: "m.mp3", durationMs: 12_500, outputPath: "out.mp4" });
    const filter = args[args.indexOf("-filter_complex") + 1]!;
    expect(filter).toContain("[2:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay=400|400[v0]");
    expect(filter).toContain("adelay=2700|2700[v1]");
    expect(filter).toContain("[4:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=0.6[paper]");
    expect(filter).toMatch(/\[5:a\].*volume=0\.15.*afade=t=out:st=11\.300/);
    expect(filter).toContain("[bed][v0][v1][paper][music]amix=inputs=5:normalize=0:duration=first");
    expect(args.slice(6, 12)).toEqual(["-f", "lavfi", "-t", "12.500", "-i", "anullsrc=r=48000:cl=stereo"]);
    expect(args).toEqual(expect.arrayContaining(["-c:v", "copy", "-t", "12.500", "out.mp4"]));
    expect(args.slice(args.indexOf("m.mp3") - 3, args.indexOf("m.mp3"))).toEqual(["-stream_loop", "-1", "-i"]);
  });
});
