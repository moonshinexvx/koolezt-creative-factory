/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BreedAutopilotService, BreedPapercutService, BreedVideoService, breedName, buildBreedFactSheet, placeArtPrompt, placeClipLines } from "@koolezt/application";
import { InMemoryBreedArtStore, InMemoryBreedAutopilotStore, InMemoryBreedClipStore, InMemoryBreedVideoStore } from "@koolezt/infrastructure";
import { CommonsPhotoFinder, commonsSearchTerms, creditAuthor, freeLicence } from "@koolezt/providers";
import type { BreedResearchDraft, BreedScript, BreedVideo, GeneratedAsset, PlacePhoto, StorageProvider } from "@koolezt/domain";
import { pageRecipe } from "../apps/render-worker/src/breed-job.js";
import { placePhotoFramer } from "../apps/api/src/place-photo-frame.js";

const photo = (id: string, extra: Partial<PlacePhoto> = {}): PlacePhoto => ({
  id, title: `File:${id}.jpg`, pageUrl: `https://commons.wikimedia.org/wiki/File:${id}.jpg`, imageUrl: `https://upload.wikimedia.org/thumb/${id}.jpg`,
  licence: "Public domain", author: "U.S. Navy", date: "1967-04-27", description: "Haiphong port from the air", credit: "U.S. Navy · Public domain · Wikimedia Commons", ...extra
});
const sources = [{ url: "https://a.example.com/x", title: "A" }, { url: "https://b.example.org/y", title: "B" }];

describe("place video photos from Wikimedia Commons", () => {
  it("keeps only public domain, CC0, CC BY and CC BY-SA", () => {
    for (const ok of ["Public domain", "CC0", "CC BY 2.0", "CC BY-SA 3.0", "CC BY-SA 4.0", "PD-USGov"]) expect(freeLicence(ok), ok).toBe(true);
    for (const no of ["CC BY-NC 2.0", "CC BY-ND 4.0", "CC BY-NC-SA 3.0", "Fair use", "All rights reserved", "GFDL", ""]) expect(freeLicence(no), no).toBe(false);
  });

  it("credits the author without markup or e-mail addresses, and reads the agent's search terms", () => {
    expect(creditAuthor('<a href="x">Martin Lewison</a> from Forest Hills')).toBe("Martin Lewison from Forest Hills");
    expect(creditAuthor("duymanh.do89@gmail.com")).toBe("");
    expect(commonsSearchTerms("notes...\nCOMMONS SEARCH: Haiphong 1967 | \"Haiphong harbor\" | Operation End Sweep | x")).toEqual(["Haiphong 1967", "Haiphong harbor", "Operation End Sweep"]);
    expect(commonsSearchTerms("no line here")).toEqual([]);
  });

  it("searches bitmaps, checks each licence on Commons and drops small or non-free files", async () => {
    const urls: string[] = [];
    const fetch = vi.fn(async (url: string) => {
      urls.push(url);
      const params = new URL(url).searchParams;
      if (params.get("list") === "search") return Response.json({ query: { search: [{ title: "File:A.jpg" }, { title: "File:B.jpg" }, { title: "File:C.jpg" }, { title: "File:D.jpg" }] } });
      const page = (title: string, licence: string, width = 1200, artist = "U.S. Navy") => ({ title, imageinfo: [{ thumburl: `https://upload.wikimedia.org/${title}`, descriptionurl: `https://commons.wikimedia.org/wiki/${title}`, mime: "image/jpeg", width, height: 800,
        extmetadata: { LicenseShortName: { value: licence }, Artist: { value: artist }, DateTimeOriginal: { value: "1967-04-27" }, ImageDescription: { value: "<p>Haiphong port</p>" } } }] });
      return Response.json({ query: { pages: [page("File:A.jpg", "Public domain"), page("File:B.jpg", "CC BY-NC 2.0"), page("File:C.jpg", "CC BY-SA 3.0", 400), page("File:D.jpg", "CC BY 2.0", 1600, "Martin Lewison")] } });
    });
    const photos = await new CommonsPhotoFinder({ fetch: fetch as any, pauseMs: 0 }).find(["Haiphong 1967"]);
    expect(photos.map((item) => [item.title, item.licence, item.credit])).toEqual([
      ["File:A.jpg", "Public domain", "U.S. Navy · Public domain · Wikimedia Commons"], ["File:D.jpg", "CC BY 2.0", "Martin Lewison · CC BY 2.0 · Wikimedia Commons"]
    ]);
    expect(photos[0]!.description).toBe("Haiphong port");
    expect(new URL(urls[0]!).searchParams.get("srsearch")).toBe("Haiphong 1967 filetype:bitmap");
    await expect(new CommonsPhotoFinder({ fetch: fetch as any }).download({ imageUrl: "https://example.com/x.jpg" })).rejects.toThrow(/Only Wikimedia Commons/);
  });
});

describe("place fact sheet", () => {
  const draft = (beats: BreedResearchDraft["scripts"][number]["beats"]): BreedResearchDraft => ({
    facts: ["f1", "f2", "f3"].map((id) => ({ id, topic: "HISTORY", fact: `Fact ${id}.`, sourceUrls: sources.map((source) => source.url), agreement: "AGREE" as const })),
    scripts: [{ angle: "The war years", hook: "June 1966 in Hải Phòng?", beats, ending: "Comment below." }],
    photos: [photo("p1"), photo("p2")]
  });

  it("keeps a line's photo only when the server found it and no earlier line uses it; the sheet lists the used photos", () => {
    const sheet = buildBreedFactSheet({ species: "PLACE", breed: "Sở Dầu, Hải Phòng", sources, productIds: [], draft: draft([
      { text: "Line one.", factIds: ["f1"], photo: "p1", photoCaption: "Hải Phòng port, 1967" },
      { text: "Line two.", factIds: ["f2"], photo: "p1", photoCaption: "Again" },
      { text: "Line three.", factIds: ["f3"], photo: "p9", photoCaption: "Unknown" }
    ]) });
    expect(sheet.scripts[0]!.beats.map((beat) => beat.photo ?? null)).toEqual(["p1", null, null]);
    expect(sheet.scripts[0]!.beats[0]!.photoCaption).toBe("Hải Phòng port, 1967");
    expect(sheet.photos!.map((item) => item.id)).toEqual(["p1"]);
  });

  it("accepts place names with accents and commas; places are added one at a time and never planned weekly", async () => {
    expect(breedName("Sở  Dầu, Hải Phòng ", true)).toBe("Sở Dầu, Hải Phòng");
    expect(() => breedName("Sở Dầu, Hải Phòng")).toThrow();
    const store = new InMemoryBreedVideoStore();
    const service = new BreedVideoService({ store, products: async () => [], researcher: { model: "m", research: vi.fn() } as any });
    await expect(service.addList("PLACE", "Sở Dầu", "owner")).rejects.toMatchObject({ code: "PLACE_LIST_NOT_SUPPORTED" });
    await store.add([{ species: "PLACE", breed: "Hội An", requestedBy: "owner" }, { species: "DOG", breed: "Beagle", requestedBy: "owner" }], "QUEUED", "2026-12-15T00:00:00.000Z");
    expect(await store.startWeekly("2026-W51", 2, "2026-12-15T00:00:00.000Z")).toBe(1);
    expect((await store.list()).find((item) => item.species === "PLACE")!.status).toBe("QUEUED");
  });
});

const SCRIPT: BreedScript = {
  angle: "The war years", hook: "June 29, 1966: smoke over Hải Phòng.", ending: "Comment below.", words: 30, seconds: 14, dropped: [], approvedBy: "owner", approvedAt: "2026-12-15T00:00:00.000Z",
  beats: [{ text: "US aircraft struck the fuel depots.", factIds: ["f1"], photo: "p1", photoCaption: "Hải Phòng port, 1967" }, { text: "Workers plugged the holes.", factIds: ["f2"] }]
};
const PLACE: BreedVideo = {
  id: "22222222-2222-4222-8222-222222222222", species: "PLACE", breed: "Sở Dầu, Hải Phòng", status: "APPROVED", position: 1, requestedBy: "owner", createdAt: "2026-12-15T00:00:00.000Z", updatedAt: "2026-12-15T00:00:00.000Z",
  factSheet: { breed: "Sở Dầu, Hải Phòng", species: "PLACE", facts: [], scripts: [SCRIPT], skippedScripts: [], sourcesSeen: 6, photos: [photo("p1")] }
};
class MemoryStorage implements StorageProvider {
  readonly assets = new Map<string, GeneratedAsset>();
  readonly bytes = new Map<string, Uint8Array>();
  async put(key: string, payload: any): Promise<GeneratedAsset> {
    const asset = { id: `asset-${this.assets.size + 1}`, kind: "IMAGE", storageKey: key, mimeType: payload.mimeType, byteSize: payload.bytes.byteLength, sha256: createHash("sha256").update(key).digest("hex"), metadata: payload.metadata, createdAt: "2026-12-15T00:00:00.000Z" } as GeneratedAsset;
    this.assets.set(asset.id, asset); this.bytes.set(key, payload.bytes);
    return asset;
  }
  async read(key: string) { return this.bytes.get(key)!; }
  async getAsset(id: string) { return this.assets.get(id)!; }
}

describe("place papercut videos", () => {
  function setup() {
    const art = new InMemoryBreedArtStore();
    const clips = new InMemoryBreedClipStore();
    const generate = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png", extension: "png", model: "gpt-image" }));
    const download = vi.fn(async () => new Uint8Array([9, 9, 9]));
    const framePhoto = vi.fn<(photo: Uint8Array, text: any) => Promise<Uint8Array>>(async () => new Uint8Array([7, 7]));
    const spoken: { script: string; instructions?: string }[] = [];
    const voice = {
      submit: vi.fn(async (input: { script: string; instructions?: string }) => { spoken.push(input); return { providerTaskId: `t${spoken.length}`, requestId: "r", provider: "openai", model: "tts", metadata: {} }; }),
      getStatus: vi.fn(async (id: string) => ({ state: "SUCCEEDED" as const, result: { bytes: new TextEncoder().encode(id), mimeType: "audio/mpeg", extension: "mp3", metadata: {} } }))
    };
    const service = new BreedPapercutService({
      breeds: { get: async () => structuredClone(PLACE) } as any, art, clips, storage: new MemoryStorage(), images: { model: "gpt-image", generate }, voice: voice as any,
      probe: async () => ({ durationMs: 2000 }), photos: { download }, framePhoto, musicRoot: "/nonexistent", now: () => new Date("2026-12-15T10:00:00.000Z")
    });
    return { service, art, clips, generate, download, framePhoto, spoken };
  }

  it("asks for a paper scene for the hook and each line without a photo, and the framed photo of the line with one (no OpenAI call)", async () => {
    const s = setup();
    const items = await s.service.requestArt(PLACE.id);
    expect(items.map((item) => item.key).sort()).toEqual(["photo:0:0", "prop:0:1", "prop:0:h"]);
    expect(items.find((item) => item.key === "prop:0:h")!.prompt).toBe(placeArtPrompt("Sở Dầu, Hải Phòng", SCRIPT.hook));
    expect(placeArtPrompt("X", "y")).toMatch(/without any person.*no text.*#F3EAD6/);
    while (await s.service.runArtOnce()) { /* every picture */ }
    expect(s.generate).toHaveBeenCalledTimes(2);
    expect(s.download).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }));
    expect(s.framePhoto).toHaveBeenCalledWith(new Uint8Array([9, 9, 9]), { caption: "Hải Phòng port, 1967", author: "U.S. Navy", licence: "Public domain" });
    expect((await s.art.list([PLACE.id])).every((item) => item.status === "READY")).toBe(true);
  });

  it("makes a video without poses: hook art, the photo, the paper scene, a calm voice, and the page's own music", async () => {
    const s = setup();
    await s.service.requestArt(PLACE.id);
    while (await s.service.runArtOnce()) { /* every picture */ }
    const clip = await s.service.requestClip(PLACE.id, 0, "owner");
    expect(await s.service.prepareClipOnce()).toBe(true);
    const recipe = (await s.clips.get(clip.id)).recipe!;
    expect(recipe.species).toBe("PLACE");
    expect(recipe.lines.map((line) => line.prop ?? null)).toEqual(["prop:0:h", "photo:0:0", "prop:0:1", null]);
    expect(Object.keys(recipe.images).sort()).toEqual(["photo:0:0", "prop:0:1", "prop:0:h"]);
    expect(recipe.music).toBeUndefined();
    expect(s.spoken[0]!.instructions).toMatch(/history of a place/);
    const page = pageRecipe({ recipe, files: [], kit: [] } as any);
    expect(page.pageMusic).toBe(true);
    expect(page.lines[1]!.prop).toBe("photo:0:0");
    expect(page.images["photo:0:0"]).toMatch(/^art-.*\.png$/);
  });

  it("refuses a video before any picture is ready", async () => {
    const s = setup();
    await expect(s.service.requestClip(PLACE.id, 0, "owner")).rejects.toMatchObject({ code: "BREED_ART_NOT_READY" });
  });

  it("lines: the photo wins over a paper scene for the same line; the ending has none", () => {
    const lines = placeClipLines(SCRIPT, 0, new Set(["prop:0:h", "photo:0:0", "prop:0:0"]));
    expect(lines.map((line) => line.prop ?? null)).toEqual(["prop:0:h", "photo:0:0", null, null]);
  });
});

describe("the autopilot leaves places alone", () => {
  it("never approves, draws, renders or posts a place", async () => {
    const T0 = "2026-12-14T00:30:00.000Z";
    const place = { ...structuredClone(PLACE), status: "READY" as const, factSheet: { ...PLACE.factSheet!, scripts: [{ ...SCRIPT, approvedAt: undefined, approvedBy: undefined } as any] } };
    const actions = { approveScript: vi.fn(), requestArt: vi.fn(), requestClip: vi.fn() };
    const publisher = { sendReel: vi.fn(), postStatus: vi.fn() };
    const clips = [{ id: "c1", breedVideoId: PLACE.id, scriptIndex: 0, status: "READY", outputAssetId: "a1", requestedBy: "owner", createdAt: T0, updatedAt: T0 }];
    const service = new BreedAutopilotService({
      autopilot: new InMemoryBreedAutopilotStore(), breeds: { list: async () => [place], start: vi.fn() } as any,
      art: { list: async () => [] }, clips: { list: async () => clips as any }, actions: actions as any, publisher: publisher as any,
      videoUrl: async () => "https://x", now: () => new Date(T0)
    });
    await service.setSettings({ enabled: true, accountIds: ["page-1"] });
    await service.runOnce();
    await service.runOnce();
    expect(actions.approveScript).not.toHaveBeenCalled();
    expect(actions.requestArt).not.toHaveBeenCalled();
    expect(publisher.sendReel).not.toHaveBeenCalled();
  });
});

// The real FFmpeg frame, when this machine has FFmpeg with drawtext and a serif font to stand in for DejaVu.
const ffmpeg = process.env.FFMPEG_PATH;
const serif = ["/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf", "/System/Library/Fonts/Supplemental/Georgia Bold.ttf"].find(existsSync);
const sans = ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/System/Library/Fonts/Supplemental/Arial.ttf"].find(existsSync);
describe.runIf(Boolean(ffmpeg && serif && sans))("place photo frame (FFmpeg)", () => {
  it("frames a photo with its caption and credit as a PNG taller than the photo", async () => {
    const fonts = await mkdtemp(join(tmpdir(), "place-fonts-"));
    try {
      await symlink(serif!, join(fonts, "DejaVuSerif-Bold.ttf"));
      await symlink(sans!, join(fonts, "DejaVuSans.ttf"));
      const { execFileSync } = await import("node:child_process");
      const jpg = execFileSync(ffmpeg!, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=gray:s=1100x700", "-frames:v", "1", "-f", "mjpeg", "-"]);
      const png = await placePhotoFramer({ ffmpegPath: ffmpeg!, fontDir: fonts })(new Uint8Array(jpg), { caption: "Hải Phòng port from the air, 1967", author: "U.S. Navy / National Archives", licence: "Public domain" });
      expect(Buffer.from(png.subarray(1, 4)).toString()).toBe("PNG");
      const width = Buffer.from(png).readUInt32BE(16), height = Buffer.from(png).readUInt32BE(20);
      expect(width).toBe(1092);
      expect(height).toBe(Math.round(1000 * 700 / 1100 / 2) * 2 + 246);
    } finally {
      await rm(fonts, { recursive: true, force: true });
    }
  });
});
