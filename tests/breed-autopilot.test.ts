/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";
import { DomainError } from "@koolezt/domain";
import type { BreedArt, BreedClip, BreedScript, BreedVideo } from "@koolezt/domain";
import { BreedAutopilotService, breedReelCaption, isoWeek, nextBreedPostTime } from "@koolezt/application";
import { InMemoryBreedAutopilotStore } from "@koolezt/infrastructure";

const script = (angle: string): BreedScript => ({
  angle, hook: `Hook of ${angle}?`, ending: "Follow for more!", words: 30, seconds: 12, dropped: [],
  beats: [{ text: "Fact one.", factIds: ["f1"] }, { text: "Fact two.", factIds: ["f2"] }]
});
const T0 = "2026-12-14T00:30:00.000Z"; // Monday 07:30 in Vietnam

function setup(options: { status?: BreedVideo["status"]; error?: string; sendFails?: number } = {}) {
  let now = new Date(T0);
  const breeds: BreedVideo[] = [
    { id: "b1", species: "DOG", breed: "Beagle", status: options.status ?? "READY", position: 1, scheduledWeek: isoWeek(now), requestedBy: "plan", createdAt: T0, updatedAt: T0,
      ...(options.error ? { error: options.error } : {}),
      ...(options.status === "FAILED" ? {} : { factSheet: { breed: "Beagle", species: "DOG", facts: [], scripts: [script("Nose"), script("Howl")], skippedScripts: [{ angle: "Ears", reason: "Only 1 line used checked facts." }], sourcesSeen: 5 } }) },
    { id: "b2", species: "DOG", breed: "Boxer", status: "QUEUED", position: 2, requestedBy: "owner", createdAt: T0, updatedAt: T0 }
  ];
  const art: BreedArt[] = [];
  const clips: BreedClip[] = [];
  const stamp = () => now.toISOString();
  const actions = {
    approveScript: vi.fn(async (id: string, index: number, actor: string) => {
      const breed = breeds.find((item) => item.id === id)!;
      const scripts = breed.factSheet!.scripts.map((entry, position) => (position === index ? { ...entry, approvedBy: actor, approvedAt: stamp() } : entry));
      Object.assign(breed, { factSheet: { ...breed.factSheet!, scripts }, status: scripts.every((entry) => entry.approvedAt) ? "APPROVED" : "READY", updatedAt: stamp() });
    }),
    requestArt: vi.fn(async (id: string) => { for (const key of ["pose:sit", "pose:wave"]) art.push({ id: `${id}-${key}`, breedVideoId: id, key, prompt: "p", status: "PENDING", createdAt: stamp(), updatedAt: stamp() }); }),
    requestClip: vi.fn(async (id: string, index: number, actor: string) => {
      if (art.some((item) => item.status !== "READY")) throw new DomainError("BREED_ART_NOT_READY", "Make the paper art first.");
      clips.push({ id: `clip-${index}`, breedVideoId: id, scriptIndex: index, status: "QUEUED", requestedBy: actor, createdAt: stamp(), updatedAt: stamp() });
    })
  };
  let failures = options.sendFails ?? 0;
  const sent: any[] = [];
  const statuses = new Map<string, any>();
  const publisher = {
    sendReel: vi.fn(async (input: any) => { if (failures-- > 0) throw new Error("Publisher is not answering."); sent.push(input); return { id: `post-${sent.length}`, status: "SCHEDULED" }; }),
    postStatus: vi.fn(async (id: string) => statuses.get(id) ?? { status: "SCHEDULED", deliveries: [] })
  };
  const told: string[] = [];
  const store = new InMemoryBreedAutopilotStore();
  const service = new BreedAutopilotService({
    autopilot: store,
    breeds: { list: async () => structuredClone(breeds), start: async (id: string) => { const breed = breeds.find((item) => item.id === id)!; Object.assign(breed, { status: "PENDING" }); return breed; } },
    art: { list: async () => structuredClone(art) }, clips: { list: async () => structuredClone(clips) },
    actions, publisher, videoUrl: async (assetId: string) => `https://bucket.s3.amazonaws.com/${assetId}`,
    notifier: { send: async (text: string) => { told.push(text); } }, now: () => now
  });
  return { service, store, breeds, art, clips, actions, publisher, sent, statuses, told, setNow: (iso: string) => { now = new Date(iso); } };
}

describe("breed autopilot", () => {
  it("picks Mon/Wed/Fri 19:00 Vietnam time, skipping taken and past times", () => {
    // Saturday 12 December 2026, 10:00 UTC: the next times are Monday 14, Wednesday 16 at 12:00 UTC (19:00 in Vietnam).
    expect(nextBreedPostTime(new Date("2026-12-12T10:00:00Z"), new Set()).toISOString()).toBe("2026-12-14T12:00:00.000Z");
    expect(nextBreedPostTime(new Date("2026-12-12T10:00:00Z"), new Set([Date.parse("2026-12-14T12:00:00Z")])).toISOString()).toBe("2026-12-16T12:00:00.000Z");
    expect(nextBreedPostTime(new Date("2026-12-14T12:00:01Z"), new Set()).toISOString()).toBe("2026-12-16T12:00:00.000Z");
    expect(breedReelCaption("Bichon Frisé", "DOG", script("Coat"))).toMatch(/^Hook of Coat\?\n\n🐾 Fact one\.\n🐾 Fact two\.\n\nFollow for more!\n\n#BichonFrise #dogfacts/);
  });

  it("does nothing while it is off", async () => {
    const t = setup();
    await t.service.runOnce();
    expect(t.actions.approveScript).not.toHaveBeenCalled();
    expect(t.told).toEqual([]);
  });

  it("approves, asks for the art and the videos, schedules each finished video and tells only failures, once", async () => {
    const t = setup();
    await t.service.setSettings({ enabled: true, accountIds: ["page-1", "ig-1"] });
    await t.service.runOnce();
    expect(t.actions.approveScript.mock.calls.map((call) => call.slice(1))).toEqual([[0, "Autopilot"], [1, "Autopilot"]]);
    expect(t.told).toEqual([expect.stringContaining("Beagle has only 2 of 3 videos")]);

    await t.service.runOnce();
    expect(t.actions.requestArt).toHaveBeenCalledTimes(1);
    await t.service.runOnce();
    expect(t.actions.requestArt).toHaveBeenCalledTimes(1); // never asked twice
    expect(t.clips).toHaveLength(0); // the art is not ready yet
    for (const item of t.art) Object.assign(item, { status: "READY" });
    await t.service.runOnce();
    expect(t.clips.map((clip) => clip.scriptIndex)).toEqual([0, 1]);

    for (const clip of t.clips) Object.assign(clip, { status: "READY", outputAssetId: `asset-${clip.scriptIndex}` });
    await t.service.runOnce();
    expect(t.sent.map((input) => [input.postAt, input.title, input.ref])).toEqual([
      ["2026-12-14T12:00:00.000Z", "Beagle: Nose", "kcf-breed-clip:clip-0"],
      ["2026-12-16T12:00:00.000Z", "Beagle: Howl", "kcf-breed-clip:clip-1"]
    ]);
    expect(t.sent[0].accountIds).toEqual(["page-1", "ig-1"]);
    await t.service.runOnce();
    expect(t.sent).toHaveLength(2); // each video is sent once

    t.statuses.set("post-1", { status: "POSTED", deliveries: [{ target: "FACEBOOK_PAGE", status: "DONE", permalink: "https://facebook.com/r/1" }] });
    t.statuses.set("post-2", { status: "PARTLY_POSTED", deliveries: [{ target: "FACEBOOK_PAGE", status: "DONE" }, { target: "INSTAGRAM", status: "FAILED", error: "(#10) Requires instagram_content_publish permission" }] });
    t.setNow("2026-12-16T12:05:00.000Z");
    await t.service.runOnce();
    await t.service.runOnce();
    const posts = await t.store.posts();
    expect(posts.map((post) => post.status)).toEqual(["POSTED", "FAILED"]);
    expect(posts[0]!.links).toEqual(["https://facebook.com/r/1"]);
    expect(t.told).toHaveLength(2);
    expect(t.told[1]).toMatch(/Posting "Howl" for Beagle only partly worked: INSTAGRAM: \(#10\)/);
  });

  it("keeps sending to Publisher until it answers, telling the owner once", async () => {
    const t = setup({ status: "APPROVED", sendFails: 2 });
    await t.service.setSettings({ enabled: true, accountIds: ["page-1"] });
    t.breeds[0] = { ...t.breeds[0]!, factSheet: { ...t.breeds[0]!.factSheet!, skippedScripts: [], scripts: t.breeds[0]!.factSheet!.scripts.map((entry) => ({ ...entry, approvedAt: T0 })) } };
    t.art.push({ id: "a", breedVideoId: "b1", key: "pose:sit", prompt: "p", status: "READY", createdAt: T0, updatedAt: T0 });
    t.clips.push({ id: "clip-0", breedVideoId: "b1", scriptIndex: 0, status: "READY", outputAssetId: "asset-0", requestedBy: "Autopilot", createdAt: T0, updatedAt: T0 });
    t.clips.push({ id: "clip-1", breedVideoId: "b1", scriptIndex: 1, status: "WAITING", requestedBy: "Autopilot", createdAt: T0, updatedAt: T0 });
    await t.service.runOnce();
    await t.service.runOnce();
    expect((await t.store.posts())[0]).toMatchObject({ status: "SENDING", error: "Publisher is not answering." });
    await t.service.runOnce();
    expect((await t.store.posts())[0]).toMatchObject({ status: "SCHEDULED", publisherPostId: "post-1" });
    expect(t.told).toEqual([expect.stringContaining("could not be sent to Publisher")]);

    // The second video waits for the PC for more than six hours: one notice.
    t.setNow("2026-12-14T06:45:00.000Z");
    await t.service.runOnce();
    await t.service.runOnce();
    expect(t.told.at(-1)).toMatch(/"Howl" for Beagle has waited 6 hours.*Is the PC/);
    expect(t.told).toHaveLength(2);
  });

  it("replaces this week's breed once when its research fails, and never repeats the paid research", async () => {
    const t = setup({ status: "FAILED", error: "No script had enough facts." });
    await t.service.setSettings({ enabled: true, accountIds: ["page-1"] });
    t.breeds[0] = { ...t.breeds[0]!, updatedAt: "2026-12-14T00:31:00.000Z" };
    t.breeds.push({ id: "b3", species: "DOG", breed: "Pug", status: "QUEUED", position: 3, requestedBy: "owner", createdAt: T0, updatedAt: T0 });
    await t.service.runOnce();
    await t.service.runOnce();
    expect(t.breeds[1]!.status).toBe("PENDING");
    expect(t.told).toEqual([expect.stringMatching(/Research for Beagle failed: No script had enough facts\. The autopilot started Boxer instead\./)]);
  });
});
