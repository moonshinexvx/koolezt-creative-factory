/* eslint-disable @typescript-eslint/no-explicit-any */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AdResultsService, MarketingManagerService, normalizeEditedPlan, normalizeScriptText, scriptTextOf } from "@koolezt/application";
import type { MarketingManagerAgent } from "@koolezt/application";
import { combineAdMetrics, recipeToRenderInput } from "@koolezt/domain";
import type { AdResultsReader, Product, VideoManagerNotes, WinnerVideo, WinnerVideoBatch } from "@koolezt/domain";
import { InMemoryAdResultsStore, InMemoryMarketingReviewStore, InMemoryScriptFixStore, InMemoryWinnerVideoStore } from "@koolezt/infrastructure";
import { reviewFrameTimes, videoFrame } from "@koolezt/media";
import { ClaudeMarketingManager, fitToSchema, HttpMetaAdsGateway, MANAGER_FIX_SYSTEM, videoNotesSchema, MANAGER_PICKS_SYSTEM, MANAGER_VIDEO_SYSTEM } from "@koolezt/providers";

const PRODUCT = "11111111-1111-4111-8111-111111111111";
const V1 = "aaaaaaaa-0000-4000-8000-000000000001", V2 = "aaaaaaaa-0000-4000-8000-000000000002", V3 = "aaaaaaaa-0000-4000-8000-000000000003";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notes = (verdict: "RUN" | "MAYBE" | "SKIP", score: number): VideoManagerNotes => ({
  verdict, score, angle: "gift for dog mom", summary: "Clear product, strong first second.",
  checks: { hook: "STRONG", product: "OK", message: "OK", watchability: "STRONG", risk: "OK" }, strengths: ["Names shown at 1 s"], mustFix: [], shouldFix: ["Shorter ending"]
});

describe("ad results", () => {
  it("adds up several ads and works the rates out from the totals", () => {
    const total = combineAdMetrics([
      { spend: 10, impressions: 1000, linkClicks: 10, purchases: 1, purchaseValue: 40, threeSecondViews: 300, thruPlays: 60 },
      { spend: 30, impressions: 3000, linkClicks: 20, purchases: 0, purchaseValue: 0, threeSecondViews: 600, thruPlays: 90 }
    ])!;
    expect(total).toMatchObject({ spend: 40, impressions: 4000, purchases: 1, purchaseValue: 40, roas: 1, cpa: 40, hookRate: 0.225, holdRate: 0.1667, linkCtr: 0.0075 });
    expect(combineAdMetrics([])).toBeUndefined();
  });

  it("matches ads to videos through the hidden posts, looks each post up once, and records a failure instead of throwing", async () => {
    const store = new InMemoryAdResultsStore();
    const reader = {
      accountIds: ["act_1", "act_2"],
      videoStoryId: vi.fn(async (id: string) => (id === "900" ? "55_901" : id === "800" ? "55_801" : undefined)),
      adsForPosts: vi.fn(async (account: string, stories: ReadonlySet<string>) => {
        expect([...stories].sort()).toEqual(["55_801", "55_901"]);
        return account === "act_1" ? [{ adId: "7001", adName: "Dog mom A", storyId: "55_901", status: "ACTIVE", campaignName: "Test", adsetName: "Moms" }, { adId: "7002", adName: "Dog mom B", storyId: "55_901" }] : [];
      }),
      adTotals: vi.fn(async (_account: string, ids: readonly string[], window: string) => ids.map((adId) => ({
        accountId: "act_1", adId, adName: "x", currency: "USD", dateStart: "2026-12-01", dateEnd: "2026-12-16",
        metrics: window === "LIFETIME" ? { spend: 20, impressions: 2000, linkClicks: 20, purchases: 1, purchaseValue: 45 } : { spend: 5, impressions: 400, linkClicks: 4, purchases: 0, purchaseValue: 0 }
      })))
    } satisfies AdResultsReader;
    const published = vi.fn(async () => [{ videoId: V1, facebookVideoId: "900" }, { videoId: V2, facebookVideoId: "800" }, { videoId: V3, facebookVideoId: "700" }]);
    const service = new AdResultsService({ store, reader, publishedVideos: published, now: () => new Date("2026-12-17T01:00:00Z") });
    expect(await service.sync()).toEqual({ syncedAt: "2026-12-17T01:00:00.000Z", ok: true, ads: 2, videos: 1 });
    expect(reader.adTotals).toHaveBeenCalledTimes(2); // lifetime and last 7 days, only for the account with ads
    const byVideo = await service.byVideo([V1, V2]);
    expect(Object.keys(byVideo)).toEqual([V1]);
    expect(byVideo[V1]).toMatchObject({ currency: "USD", lifetime: { spend: 40, purchases: 2, purchaseValue: 90, roas: 2.25 }, last7Days: { spend: 10, purchases: 0 } });
    expect(byVideo[V1]!.ads.map((ad) => ad.adName)).toEqual(["Dog mom A", "Dog mom B"]);
    // Second run: the two posts found are not looked up again (the one Meta did not know is tried again).
    await service.sync();
    expect(reader.videoStoryId.mock.calls.map(([id]) => id)).toEqual(["900", "800", "700", "700"]);
    reader.adsForPosts.mockRejectedValueOnce(new Error("Meta rate limit reached; try again later."));
    expect(await service.sync()).toMatchObject({ ok: false, error: "Meta rate limit reached; try again later.", ads: 0 });
    expect((await service.byVideo([V1]))[V1]!.ads).toHaveLength(2); // earlier results stay
  });

  it("reads Meta with the token in a header: ads using the posts (all pages), totals by ad, and a hidden video's post", async () => {
    const calls: { url: URL; auth: string }[] = [];
    const fetchMock = vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url, auth: (init?.headers as Record<string, string>).authorization! });
      if (url.pathname.endsWith("/act_123456/ads") && !url.searchParams.get("after")) return json({ data: [
        { id: "120007001", name: "A", effective_status: "ACTIVE", campaign: { name: "C" }, adset: { name: "S" }, creative: { effective_object_story_id: "55_901" } },
        { id: "120007003", name: "Other", creative: { effective_object_story_id: "55_999" } }
      ], paging: { next: "https://graph.facebook.com/v24.0/act_123456/ads?after=abc" } });
      if (url.pathname.endsWith("/act_123456/ads")) return json({ data: [{ id: "120007002", name: "B", creative: { object_story_id: "55_901" } }] });
      if (url.pathname.endsWith("/act_123456/insights")) return json({ data: [{ ad_id: "120007001", ad_name: "A", spend: "12.5", impressions: "1000", inline_link_clicks: "9", actions: [{ action_type: "purchase", value: "1" }, { action_type: "video_view", value: "250" }], action_values: [{ action_type: "purchase", value: "39.99" }] }] });
      if (url.pathname.endsWith("/900900")) return json({ post_id: "901", from: { id: "55" } });
      return json({ error: { code: 100, message: "Unknown" } }, 400);
    });
    const gateway = new HttpMetaAdsGateway({ accessToken: "secret-token", accountIds: ["123456"], fetch: fetchMock as never });
    const ads = await gateway.adsForPosts("act_123456", new Set(["55_901"]));
    expect(ads).toEqual([{ adId: "120007001", adName: "A", storyId: "55_901", status: "ACTIVE", campaignName: "C", adsetName: "S" }, { adId: "120007002", adName: "B", storyId: "55_901" }]);
    const totals = await gateway.adTotals("act_123456", ["120007001", "120007002", "not-an-id"], "LIFETIME");
    expect(totals[0]!.metrics).toMatchObject({ spend: 12.5, purchases: 1, purchaseValue: 39.99, hookRate: 0.25, roas: 3.2 });
    const insights = calls.find((call) => call.url.pathname.endsWith("/insights"))!.url;
    expect(insights.searchParams.get("date_preset")).toBe("maximum");
    expect(JSON.parse(insights.searchParams.get("filtering")!)).toEqual([{ field: "ad.id", operator: "IN", value: ["120007001", "120007002"] }]);
    expect(await gateway.videoStoryId("900900")).toBe("55_901");
    expect(calls.every((call) => call.auth === "Bearer secret-token" && !call.url.search.includes("secret-token"))).toBe(true);
    await expect(gateway.adsForPosts("act_999999", new Set(["1_2"]))).rejects.toMatchObject({ code: "META_AD_ACCOUNT_NOT_CONFIGURED" });
  });
});

async function setupManager(agent?: MarketingManagerAgent) {
  const videos = new InMemoryWinnerVideoStore();
  const at = "2026-12-16T10:00:00.000Z";
  const batch: WinnerVideoBatch = { id: "bbbbbbbb-0000-4000-8000-000000000001", productId: PRODUCT, requestedCount: 3, targetDurationMs: 15_000, status: "READY", providerMetadata: {}, createdBy: "owner", createdAt: at, updatedAt: at };
  await videos.createBatch(batch);
  const plan = (title: string) => ({ title, keepsFromWinner: "", changes: "", hookText: "Every dog mom needs this", voiceover: "Your dog, your names.", scenes: [], ctaText: "Shop now", format: "GIFT_REACTION" as const, angle: "gift" });
  const video = (id: string, title: string, status: WinnerVideo["status"], minute: number): WinnerVideo => ({ id, batchId: batch.id, ordinal: minute, plan: plan(title) as never, status, ...(status === "READY" ? { outputAssetId: `asset-${id.slice(-1)}`, durationMs: 15_000 } : {}), createdAt: `2026-12-16T10:0${minute}:00.000Z`, updatedAt: at });
  await videos.saveVideos([video(V1, "Mom hugs her dog", "READY", 1), video(V2, "Gift reaction", "READY", 2), video(V3, "Still rendering", "RENDERING", 3)]);
  const store = new InMemoryMarketingReviewStore();
  const product = { id: PRODUCT, name: "Dog Mom Metal Wall Art", claims: [{ kind: "FEATURE", text: "Laser-cut metal" }], creativeNotes: "The names under the dog" } as unknown as Product;
  const frames = vi.fn(async () => [{ atMs: 0, jpeg: new Uint8Array([1, 2, 3]) }]);
  let n = 0;
  const service = new MarketingManagerService({
    store, videos, products: { getProduct: async (id) => { if (id !== PRODUCT) throw new Error("missing"); return product; } },
    ...(agent ? { agent, frames } : {}),
    results: async () => ({ [V2]: { ads: [{ adId: "7001" } as never], lifetime: { spend: 25, impressions: 3000, linkClicks: 30, purchases: 2, purchaseValue: 80, roas: 3.2 }, currency: "USD" } }),
    now: () => new Date(`2026-12-17T0${Math.min(9, n++)}:00:00Z`), id: (() => { let i = 0; return () => `cccccccc-0000-4000-8000-00000000000${++i}`; })()
  });
  return { service, store, videos, frames };
}

const fakeAgent = () => {
  const usage = { model: "claude-opus-5-5", inputTokens: 15_000, outputTokens: 800, costUsd: 0.076 };
  return {
    model: "claude-opus-5-5",
    reviewVideo: vi.fn(async (input: Parameters<MarketingManagerAgent["reviewVideo"]>[0]) => ({ notes: notes(input.results ? "RUN" : "MAYBE", input.results ? 8 : 6), usage })),
    choose: vi.fn(async (input: Parameters<MarketingManagerAgent["choose"]>[0]) => ({ picks: { summary: "Run the gift reaction first.", runFirst: [{ videoId: input.videos[0]!.videoId, reason: "Sells already." }], adSets: [{ name: "Moms", idea: "Dog moms 30-55", videoIds: [input.videos[0]!.videoId] }], pause: [], skip: [] }, usage: { ...usage, inputTokens: 3_000, costUsd: 0.02 } }))
  } satisfies MarketingManagerAgent;
};

describe("Marketing Manager", () => {
  it("refuses without the agent, a bad count, no finished videos, or a review already running", async () => {
    const off = await setupManager();
    await expect(off.service.request(PRODUCT, 5, "owner")).rejects.toMatchObject({ code: "MARKETING_MANAGER_NOT_CONFIGURED" });
    const { service } = await setupManager(fakeAgent());
    await expect(service.request(PRODUCT, 0, "owner")).rejects.toMatchObject({ code: "MARKETING_REVIEW_INVALID" });
    await expect(service.request(PRODUCT, 11, "owner")).rejects.toMatchObject({ code: "MARKETING_REVIEW_INVALID" });
    const review = await service.request(PRODUCT, 5, "owner");
    expect(review).toMatchObject({ status: "PENDING", pickCount: 5, videoIds: [V2, V1] }); // finished only, newest first
    await expect(service.request(PRODUCT, 5, "owner")).rejects.toMatchObject({ code: "MARKETING_REVIEW_BUSY" });
    const empty = await setupManager(fakeAgent());
    for (const id of [V1, V2]) await empty.videos.updateVideo({ ...(await empty.videos.getVideo(id)), status: "FAILED" });
    await expect(empty.service.request(PRODUCT, 5, "owner")).rejects.toMatchObject({ code: "MARKETING_REVIEW_NO_VIDEOS" });
  });

  it("reviews each video with its stills and results, chooses, and on asking again pays only for the choice", async () => {
    const agent = fakeAgent();
    const { service, store, frames } = await setupManager(agent);
    expect(await service.estimate(PRODUCT)).toEqual({ videos: 2, toReview: 2, costUsd: 0.25 });
    const first = await service.request(PRODUCT, 5, "owner");
    expect(await service.runNext()).toBe(true);
    expect(await service.runNext()).toBe(false);
    const done = await store.get(first.id);
    expect(done).toMatchObject({ status: "READY", picks: { summary: "Run the gift reaction first." }, usage: { videosReviewed: 2, videosReused: 0, costUsd: 0.172 } });
    expect(Object.keys(done.notes!)).toEqual([V2, V1]);
    const withResults = agent.reviewVideo.mock.calls.find(([input]) => input.plan.title === "Gift reaction")![0];
    expect(withResults).toMatchObject({ product: { name: "Dog Mom Metal Wall Art", facts: ["Laser-cut metal"], focus: "The names under the dog" }, results: { ads: 1, lifetime: { roas: 3.2 }, currency: "USD" } });
    expect(agent.reviewVideo.mock.calls.find(([input]) => input.plan.title === "Mom hugs her dog")![0].results).toBeUndefined();
    expect(agent.choose.mock.calls[0]![0]).toMatchObject({ pickCount: 5, product: { name: "Dog Mom Metal Wall Art" } });
    expect(frames).toHaveBeenCalledTimes(2);
    // Asking again: the kept notes are reused; only the choice is a new call.
    expect(await service.estimate(PRODUCT)).toEqual({ videos: 2, toReview: 0, costUsd: 0.05 });
    const again = await service.request(PRODUCT, 3, "owner");
    await service.runNext();
    expect(agent.reviewVideo).toHaveBeenCalledTimes(2);
    expect(agent.choose).toHaveBeenCalledTimes(2);
    expect(await store.get(again.id)).toMatchObject({ status: "READY", usage: { videosReviewed: 0, videosReused: 2, costUsd: 0.02 } });
    expect((await service.list(PRODUCT)).map((review) => review.id)).toEqual([again.id, first.id]);
  });

  it("fails without repeating a paid call, keeps what it already paid for, and fails a review cut off by a restart", async () => {
    const agent = fakeAgent();
    agent.reviewVideo.mockImplementationOnce(async () => ({ notes: notes("RUN", 9), usage: { model: "m", inputTokens: 1, outputTokens: 1, costUsd: 0.07 } }))
      .mockImplementationOnce(async () => { throw new Error("Claude declined to review this."); });
    const { service, store } = await setupManager(agent);
    const review = await service.request(PRODUCT, 5, "owner");
    await service.runNext();
    const failed = await store.get(review.id);
    expect(failed).toMatchObject({ status: "FAILED", error: "Claude declined to review this.", usage: { videosReviewed: 1, costUsd: 0.07 } });
    expect(Object.keys(failed.notes!)).toEqual([V2]);
    expect(agent.reviewVideo).toHaveBeenCalledTimes(2);
    expect(await service.runNext()).toBe(false); // not repeated by itself
    // Ask again: only the video that was not reviewed is paid for.
    await service.request(PRODUCT, 5, "owner");
    await service.runNext();
    expect(agent.reviewVideo).toHaveBeenCalledTimes(3);
    // A review left RUNNING by a restart becomes FAILED.
    const cut = await service.request(PRODUCT, 5, "owner");
    await store.claimNext("2026-12-17T09:00:00Z");
    expect(await service.failInterrupted()).toBe(1);
    expect((await store.get(cut.id)).error).toMatch(/Stopped by a restart/);
  });

  it("asks Claude with the stills and script, a fixed answer format, and the choice limited to the given videos", async () => {
    const requests: any[] = [];
    const reply = (value: unknown, stop_reason = "end_turn") => ({ content: [{ type: "text", text: JSON.stringify(value) }], stop_reason, usage: { input_tokens: 10_000, output_tokens: 500, cache_read_input_tokens: 0 } });
    const responses = [reply(notes("RUN", 8)), reply({ summary: "Go", runFirst: [{ videoId: V1, reason: "Best hook" }], adSets: [{ name: "Moms", idea: "Dog moms", videoIds: [V1] }], pause: [], skip: [{ videoId: V2, reason: "Product hidden" }] }), reply({}, "refusal")];
    const client = { messages: { create: async (request: any) => { requests.push(request); return responses.shift(); } } } as any;
    const manager = new ClaudeMarketingManager({ apiKey: "k", model: "claude-opus-5-5" }, client);
    const plan = { title: "Mom hugs her dog", keepsFromWinner: "", changes: "", hookText: "Every dog mom", voiceover: "Your names.", scenes: [], ctaText: "Shop now", adCopy: { primaryTexts: ["Made for her"], headlines: ["Dog Mom Sign"], description: "", callToAction: "SHOP_NOW" as const } };
    const reviewed = await manager.reviewVideo({ product: { name: "Sign", facts: ["Laser-cut metal"] }, plan, durationMs: 15_000, frames: [{ atMs: 0, jpeg: new Uint8Array([255, 216]) }, { atMs: 700, jpeg: new Uint8Array([255, 216]) }] });
    expect(reviewed.notes.verdict).toBe("RUN");
    expect(reviewed.usage).toMatchObject({ inputTokens: 10_000, outputTokens: 500, costUsd: 0.05 });
    expect(requests[0].system).toBe(MANAGER_VIDEO_SYSTEM);
    const content = requests[0].messages[0].content;
    expect(content.filter((block: any) => block.type === "image")).toHaveLength(2);
    expect(content[1].text).toBe("Still at 0.0 s");
    expect(JSON.parse(content[0].text)).toMatchObject({ video: { onScreenHook: "Every dog mom", adText: { primaryText: "Made for her" } }, results: "This video has not run as an ad yet." });
    expect(requests[0].output_config.format.type).toBe("json_schema");
    const chosen = await manager.choose({ product: { name: "Sign" }, pickCount: 5, videos: [{ videoId: V1, title: "A", notes: notes("RUN", 8) }, { videoId: V2, title: "B", notes: notes("SKIP", 3) }] });
    expect(chosen.picks.runFirst).toEqual([{ videoId: V1, reason: "Best hook" }]);
    expect(requests[1].system).toBe(MANAGER_PICKS_SYSTEM);
    expect(requests[1].output_config.format.schema.properties.runFirst.items.properties.videoId.enum).toEqual([V1, V2]);
    expect(JSON.parse(requests[1].messages[0].content[0].text).pickUpTo).toBe(2);
    await expect(manager.reviewVideo({ product: { name: "Sign", facts: [] }, plan, frames: [{ atMs: 0, jpeg: new Uint8Array([1]) }] })).rejects.toMatchObject({ code: "CLAUDE_REFUSED" });
    await expect(manager.reviewVideo({ product: { name: "Sign", facts: [] }, plan, frames: [] })).rejects.toMatchObject({ code: "VIDEO_FRAMES_FAILED" });
  });
});

describe("stills for the review", () => {
  it("takes the hook stills first, then spreads the rest to just before the end", () => {
    expect(reviewFrameTimes(15_000)).toEqual([0, 700, 1500, 4920, 7340, 9760, 12180, 14600]);
    expect(reviewFrameTimes(1_000)).toEqual([0, 600]);
  });

  const ffmpeg = process.env.FFMPEG_PATH;
  it.runIf(Boolean(ffmpeg && existsSync(ffmpeg)))("grabs a JPEG still from a real video with FFmpeg", async () => {
    const root = await mkdtemp(join(tmpdir(), "mm-frames-"));
    try {
      const path = join(root, "test.mp4");
      execFileSync(ffmpeg!, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=720x1280:rate=30:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", path]);
      const still = await videoFrame(ffmpeg!, path, 1500);
      expect([still[0], still[1]]).toEqual([0xff, 0xd8]);
      await expect(videoFrame(ffmpeg!, join(root, "missing.mp4"), 0)).rejects.toMatchObject({ code: "VIDEO_FRAMES_FAILED" });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("Marketing Manager script fixes", () => {
  const scene = (caption: string, durationMs: number, extra: Record<string, unknown> = {}) => ({ photoAssetId: "photo-1", motion: "ZOOM_IN", caption, durationMs, voiceLine: `${caption} line`, sceneImageAssetId: "img-1", ...extra });
  async function setupFixes(written?: Record<string, unknown>) {
    const videos = new InMemoryWinnerVideoStore();
    const at = "2026-12-16T10:00:00.000Z";
    await videos.createBatch({ id: "bbbbbbbb-0000-4000-8000-000000000001", productId: PRODUCT, requestedCount: 3, targetDurationMs: 15_000, status: "READY", providerMetadata: {}, createdBy: "owner", createdAt: at, updatedAt: at });
    const plan = { title: "Mom hugs her dog", keepsFromWinner: "", changes: "", hookText: "Slow opening", voiceover: "Old voiceover.", scenes: [scene("One", 7000), scene("Two", 8000)], ctaText: "Shop", adCopy: { primaryTexts: ["Old text"], headlines: ["Old head"], description: "Desc", callToAction: "CUSTOMIZE" } };
    await videos.saveVideos([{ id: V1, batchId: "bbbbbbbb-0000-4000-8000-000000000001", ordinal: 1, plan: plan as never, status: "READY", outputAssetId: "asset-1", durationMs: 15_000, createdAt: at, updatedAt: at }]);
    const store = new InMemoryMarketingReviewStore();
    await store.saveNotes(V1, "asset-1", { ...notes("MAYBE", 5), mustFix: ["Hook is slow"], shouldFix: ["Shorter CTA"] });
    const fixes = new InMemoryScriptFixStore();
    const after = { hookText: "Her dog, her names", voiceover: "New voiceover.", ctaText: "Make hers", scenes: [{ caption: "One new", voiceLine: "New line", durationMs: 6000 }, { caption: "Two", durationMs: 9000 }], adCopy: { primaryText: "New text", headline: "New head" } };
    const agent = { ...fakeAgent(), fixScript: vi.fn(async () => ({ after: (written ?? after) as never, changes: ["Hook names the gift at once"], byHand: ["Scene 2: use a photo where the names show"], usage: { model: "m", inputTokens: 3000, outputTokens: 2500, costUsd: 0.062 } })) };
    let tick = 0;
    const now = () => new Date(Date.parse("2026-12-18T01:00:00Z") + (tick++) * 1000);
    const plans = {
      editPlan: vi.fn(async (videoId: string, edited: any) => { const v = await videos.getVideo(videoId); const updated = { ...v, plan: edited, status: "PLANNED" as const, updatedAt: now().toISOString() }; await videos.updateVideo(updated); return updated; }),
      saveAdCopy: vi.fn(async (videoId: string, adCopy: any) => { const v = await videos.getVideo(videoId); const updated = { ...v, plan: { ...v.plan, adCopy } }; await videos.updateVideo(updated); return updated; }),
      makeVideo: vi.fn(async () => undefined),
      requestSceneImages: vi.fn(async (videoId: string, indexes: readonly number[]) => { const v = await videos.getVideo(videoId); await videos.updateVideo({ ...v, plan: { ...v.plan, scenes: v.plan.scenes.map((sc, at) => indexes.includes(at) ? { ...sc, imageStatus: "GENERATING" as const } : sc) } }); })
    };
    const photo = (id: string, label: string) => ({ id, kind: "IMAGE", label, storageKey: `products/${id}.jpg`, mimeType: "image/jpeg" });
    const product = { id: PRODUCT, name: "Dog Mom Metal Wall Art", claims: [{ kind: "FEATURE", text: "Laser-cut metal" }], assets: [photo("photo-1", "Front"), photo("photo-2", "On a door"), { id: "doc-1", kind: "DOCUMENT" }] } as unknown as Product;
    const still = vi.fn(async (assetId: string, known?: unknown) => new Uint8Array([0xff, 0xd8, assetId.length, known ? 1 : 0]));
    let i = 0;
    const service = new MarketingManagerService({ store, videos, products: { getProduct: async () => product }, agent, frames: async () => [], fixes, plans, still, now, id: () => `dddddddd-0000-4000-8000-00000000000${++i}` });
    return { service, videos, fixes, agent, plans, store, still };
  }

  it("writes a fix in the worker from the review's notes, and changes nothing until approved", async () => {
    const { service, videos, fixes, agent, plans } = await setupFixes();
    const fix = await service.requestFix(V1, "owner");
    expect(fix).toMatchObject({ status: "PENDING", before: { hookText: "Slow opening", scenes: [{ caption: "One", durationMs: 7000 }, { caption: "Two" }], adCopy: { primaryText: "Old text" } } });
    await expect(service.requestFix(V1, "owner")).rejects.toMatchObject({ code: "SCRIPT_FIX_BUSY" });
    expect(await service.runNextFix()).toBe(true);
    expect(await service.runNextFix()).toBe(false);
    const call = (agent.fixScript.mock.calls[0] as any[])[0];
    expect(call).toMatchObject({ targetDurationMs: 15_000, notes: { mustFix: ["Hook is slow"] }, product: { facts: ["Laser-cut metal"] } });
    expect(await fixes.get(fix.id)).toMatchObject({ status: "PROPOSED", changes: ["Hook names the gift at once"], byHand: ["Scene 2: use a photo where the names show"], usage: { costUsd: 0.062 } });
    expect((await videos.getVideo(V1)).plan.hookText).toBe("Slow opening");
    expect(plans.editPlan).not.toHaveBeenCalled();
  });

  it("applies the owner's edited version: text and lengths change, photos and images stay, then remakes", async () => {
    const { service, videos, fixes, plans } = await setupFixes();
    const fix = await service.requestFix(V1, "owner");
    await service.runNextFix();
    const proposed = await fixes.get(fix.id);
    const edited = { ...proposed.after!, ctaText: "Make hers today" };
    const applied = await service.applyFix(fix.id, edited, true);
    expect(applied).toMatchObject({ status: "APPLIED", after: { ctaText: "Make hers today" } });
    const video = await videos.getVideo(V1);
    expect(video.plan).toMatchObject({ hookText: "Her dog, her names", voiceover: "New voiceover.", ctaText: "Make hers today", title: "Mom hugs her dog" });
    expect(video.plan.scenes[0]).toMatchObject({ caption: "One new", voiceLine: "New line", durationMs: 6000, photoAssetId: "photo-1", sceneImageAssetId: "img-1", motion: "ZOOM_IN" });
    expect(video.plan.scenes[1]!.voiceLine).toBeUndefined(); // the new script has no line there
    expect(plans.saveAdCopy).toHaveBeenCalledWith(V1, { primaryTexts: ["New text"], headlines: ["New head"], description: "Desc", callToAction: "CUSTOMIZE" });
    expect(plans.makeVideo).toHaveBeenCalledWith("bbbbbbbb-0000-4000-8000-000000000001", V1);
    // What approving sends passes the same check as a hand edit, keeping text, lengths, photos and motion.
    const sent = normalizeEditedPlan(plans.editPlan.mock.calls[0]![1]);
    expect(sent).toMatchObject({ hookText: "Her dog, her names", ctaText: "Make hers today", scenes: [{ caption: "One new", durationMs: 6000, photoAssetId: "photo-1", motion: "ZOOM_IN", voiceLine: "New line" }, { caption: "Two", durationMs: 9000 }] });
    await expect(service.applyFix(fix.id, undefined, true)).rejects.toMatchObject({ code: "SCRIPT_FIX_NOT_READY" });
  });

  it("approves a fix for a scene that keeps a photo later removed from the product", async () => {
    const { service, videos, plans } = await setupFixes();
    // Scene 2 was made from a photo the product no longer has (removed by a resync); its finished image stays.
    await videos.updateVideo({ ...(await videos.getVideo(V1)), plan: { ...(await videos.getVideo(V1)).plan, scenes: [scene("One", 7000), scene("Two", 8000, { photoAssetId: "removed-photo", imageStatus: "READY" })] as never } });
    const fix = await service.requestFix(V1, "owner");
    await service.runNextFix();
    expect(await service.applyFix(fix.id, undefined, false)).toMatchObject({ status: "APPLIED" });
    expect(plans.editPlan.mock.calls[0]![1].scenes[1]).toMatchObject({ photoAssetId: "removed-photo" });
  });

  it("refuses a fix for a plan changed since, an unreviewed video, bad edits, and can discard or approve without remaking", async () => {
    const { service, videos, fixes, plans, store } = await setupFixes();
    const first = await service.requestFix(V1, "owner");
    await service.runNextFix();
    await expect(service.applyFix(first.id, { ...(await fixes.get(first.id)).after!, scenes: [] }, false)).rejects.toMatchObject({ code: "SCRIPT_FIX_INVALID" });
    await expect(service.applyFix(first.id, { ...(await fixes.get(first.id)).after!, voiceover: " " }, false)).rejects.toMatchObject({ code: "SCRIPT_FIX_INVALID" });
    await expect(service.applyFix(first.id, { ...(await fixes.get(first.id)).after!, scenes: [{ caption: "a", durationMs: 500 }, { caption: "b", durationMs: 9000 }] }, false)).rejects.toMatchObject({ code: "SCRIPT_FIX_INVALID" });
    // Asking again replaces a waiting proposal.
    const second = await service.requestFix(V1, "owner");
    expect((await fixes.get(first.id)).status).toBe("DISCARDED");
    await service.runNextFix();
    await videos.updateVideo({ ...(await videos.getVideo(V1)), updatedAt: "2026-12-18T05:00:00.000Z" });
    await expect(service.applyFix(second.id, undefined, false)).rejects.toMatchObject({ code: "SCRIPT_FIX_OUTDATED" });
    expect((await service.discardFix(second.id)).status).toBe("DISCARDED");
    await expect(service.discardFix(second.id)).rejects.toMatchObject({ code: "SCRIPT_FIX_NOT_READY" });
    // Approve only: the plan changes, no remake.
    const third = await service.requestFix(V1, "owner");
    await service.runNextFix();
    await service.applyFix(third.id, undefined, false);
    expect(plans.makeVideo).not.toHaveBeenCalled();
    expect((await videos.getVideo(V1)).status).toBe("PLANNED");
    expect((await service.fixesFor([V1])).map((fix) => fix.id)).toEqual([third.id]);
    // A remade file with no review yet can still be fixed: the fix reviews it first (tests/plan-review.test.ts).
    await videos.updateVideo({ ...(await videos.getVideo(V1)), outputAssetId: "asset-new", status: "READY" });
    expect((await service.requestFix(V1, "owner")).status).toBe("PENDING");
    void store;
  });

  it("records a failed rewrite and a fix cut off by a restart, never repeating them", async () => {
    const { service, fixes, agent } = await setupFixes();
    agent.fixScript.mockRejectedValueOnce(new Error("Claude stopped before finishing the review."));
    const fix = await service.requestFix(V1, "owner");
    await service.runNextFix();
    expect(await fixes.get(fix.id)).toMatchObject({ status: "FAILED", error: "Claude stopped before finishing the review." });
    expect(await service.runNextFix()).toBe(false);
    const cut = await service.requestFix(V1, "owner");
    await fixes.claimNext("2026-12-18T02:00:00Z");
    expect(await service.failInterrupted()).toBe(1);
    expect((await fixes.get(cut.id)).error).toMatch(/restart/);
    expect(agent.fixScript).toHaveBeenCalledTimes(1);
  });

  it("checks edited text: lengths are cut to the limits and the scene count must match", () => {
    const text = normalizeScriptText({ hookText: "h".repeat(90), voiceover: "  spoken   words ", ctaText: "c", scenes: [{ caption: "x".repeat(100), durationMs: 2000 }, { caption: "y", voiceLine: "line", durationMs: 3000 }], adCopy: { primaryText: "p", headline: "" } }, 2);
    expect(text).toEqual({ hookText: "h".repeat(60), voiceover: "spoken words", ctaText: "c", scenes: [{ caption: "x".repeat(80), durationMs: 2000 }, { caption: "y", voiceLine: "line", durationMs: 3000 }] });
    expect(() => normalizeScriptText({ voiceover: "v", scenes: [{ caption: "a", durationMs: 2000 }] }, 2)).toThrow(/same scenes/);
    expect(scriptTextOf({ title: "t", keepsFromWinner: "", changes: "", hookText: "h", voiceover: "v", ctaText: "c", scenes: [{ photoAssetId: "p", motion: "ZOOM_IN", caption: "a", durationMs: 2000 }] } as never)).toEqual({ hookText: "h", voiceover: "v", ctaText: "c", scenes: [{ caption: "a", durationMs: 2000, motion: "ZOOM_IN", picture: { kind: "PHOTO", photoAssetId: "p" } }] });
  });

  it("shows Claude the store's photos and each scene's picture, and maps its picture, motion and hook choices", async () => {
    const requests: any[] = [];
    const sceneAnswer = (caption: string, extra: Record<string, unknown> = {}) => ({ caption, voiceLine: "", durationMs: 7500, motion: "ZOOM_IN", focusX: 0.5, focusY: 0.5, pictureChange: "KEEP", photoNumber: 0, imagePrompt: "", ...extra });
    const answer: any = {
      hookText: "New hook", voiceover: "New words.", ctaText: "Shop", hookPosition: "BOTTOM", hookBand: true,
      scenes: [sceneAnswer("a", { motion: "PAN_UP", focusX: 0.3, focusY: 1.4 }), sceneAnswer("b", { pictureChange: "NEW_AI_IMAGE", photoNumber: 2, imagePrompt: "The sign on a porch" })],
      adCopy: { primaryText: "p", headline: "h" }, changes: ["Scene 2 gets a new AI image from photo 2"], byHand: []
    };
    const client = { messages: { create: async (request: any) => { requests.push(request); return { content: [{ type: "text", text: JSON.stringify(answer) }], stop_reason: "end_turn", usage: { input_tokens: 4000, output_tokens: 2000 } }; } } } as any;
    const manager = new ClaudeMarketingManager({ apiKey: "k", model: "claude-opus-5-5" }, client);
    const plan = { title: "T", keepsFromWinner: "", changes: "", hookText: "Old", voiceover: "Old words.", ctaText: "Buy", scenes: [scene("A", 7000, { shotType: "Close-up of the sign" }), scene("B", 8000)] } as never;
    const before = scriptTextOf(plan);
    const input = { product: { name: "Sign", facts: ["Laser-cut metal"] }, plan, targetDurationMs: 15_000, notes: { ...notes("MAYBE", 5), mustFix: ["Wrong product in scene 2"] }, before,
      photos: [{ id: "photo-1", label: "Front", jpeg: new Uint8Array([1]) }, { id: "photo-2", jpeg: new Uint8Array([2]) }], sceneStills: [new Uint8Array([3]), undefined] };
    const fixed = await manager.fixScript(input);
    expect(fixed.after).toEqual({
      hookText: "New hook", voiceover: "New words.", ctaText: "Shop", hookPosition: "BOTTOM", hookBand: true, adCopy: { primaryText: "p", headline: "h" },
      scenes: [{ caption: "a", durationMs: 7500, motion: "PAN_UP", focusX: 0.3, focusY: 1, picture: { kind: "PHOTO", photoAssetId: "photo-1" } }, { caption: "b", durationMs: 7500, motion: "ZOOM_IN", picture: { kind: "AI_IMAGE", prompt: "The sign on a porch", photoAssetId: "photo-2" } }]
    });
    expect(fixed.usage.costUsd).toBe(0.056);
    expect(requests[0].system).toBe(MANAGER_FIX_SYSTEM);
    const content = requests[0].messages[0].content;
    expect(content.filter((block: any) => block.type === "image")).toHaveLength(3); // 2 photos + scene 1 (scene 2 had no still)
    expect(content.filter((block: any) => block.type === "text").map((block: any) => block.text).slice(1)).toEqual(["Store product photo 1 (Front)", "Store product photo 2", "Scene 1 picture now"]);
    const brief = JSON.parse(content[0].text);
    expect(brief).toMatchObject({ targetSeconds: 15, review: { mustFix: ["Wrong product in scene 2"] }, plan: { onScreenHook: "Old", hookPosition: "TOP", hookBand: false, scenes: [{ scene: 1, shot: "Close-up of the sign", picture: "product photo 1", motion: "ZOOM_IN" }, { scene: 2 }], adText: "none yet" } });
    expect(requests[0].output_config.format.schema.properties.scenes.description).toMatch(/minItems 2.*maxItems 2/);
    // A new AI image keeps the scene's photo as its reference unless another is named; a photo that doesn't exist goes to "by hand".
    // Square store photos are never put in a scene as they are: the option is gone, and a new AI image without a prompt goes to "by hand".
    expect(requests[0].output_config.format.schema.properties.scenes.items.properties.pictureChange.enum).toEqual(["KEEP", "NEW_AI_IMAGE"]);
    expect(MANAGER_FIX_SYSTEM).toMatch(/square mockups/);
    answer.scenes = [sceneAnswer("a", { pictureChange: "NEW_AI_IMAGE", imagePrompt: "The sign on a cabin door at golden hour" }), sceneAnswer("b", { pictureChange: "NEW_AI_IMAGE", photoNumber: 9 })];
    const second = await manager.fixScript(input);
    expect(second.after.scenes.map((sc) => sc.picture)).toEqual([{ kind: "AI_IMAGE", prompt: "The sign on a cabin door at golden hour", photoAssetId: "photo-1" }, { kind: "PHOTO", photoAssetId: "photo-1" }]);
    expect(second.byHand).toEqual(["Scene 2: make a new picture."]);
    answer.scenes = [sceneAnswer("a"), sceneAnswer("b", { pictureChange: "USE_PHOTO", photoNumber: 2 })];
    await expect(manager.fixScript(input)).rejects.toMatchObject({ code: "MARKETING_REVIEW_INVALID" });
    answer.scenes = [sceneAnswer("a"), sceneAnswer("b")];
    // An answer with a different number of scenes is rejected on our side.
    answer.scenes.push(sceneAnswer("c"));
    await expect(manager.fixScript(input)).rejects.toMatchObject({ code: "MARKETING_REVIEW_INVALID" });
  });

  it("sends Claude the product photos and each scene's current picture", async () => {
    const { service, agent, still, videos } = await setupFixes();
    await videos.updateVideo({ ...(await videos.getVideo(V1)), plan: { ...(await videos.getVideo(V1)).plan, scenes: [scene("One", 7000, { imageStatus: "READY" }), scene("Two", 8000, { sceneImageAssetId: undefined, sceneVideoAssetId: "clip-1" })] as never } });
    await service.requestFix(V1, "owner");
    await service.runNextFix();
    const call = (agent.fixScript.mock.calls[0] as any[])[0];
    expect(call.photos.map((photo: any) => [photo.id, photo.label, Boolean(photo.jpeg)])).toEqual([["photo-1", "Front", true], ["photo-2", "On a door", true]]);
    expect(call.before.scenes.map((sc: any) => sc.picture)).toEqual([{ kind: "AI_IMAGE", prompt: "", assetId: "img-1", photoAssetId: "photo-1" }, { kind: "CLIP", assetId: "clip-1" }]);
    expect(call.sceneStills).toHaveLength(2);
    // Product photos are read from their stored file; scene images and clips by id.
    expect(still.mock.calls.map(([id, known]) => [id, (known as any)?.storageKey])).toEqual([["photo-1", "products/photo-1.jpg"], ["photo-2", "products/photo-2.jpg"], ["img-1", undefined], ["clip-1", undefined]]);
  });

  it("applies picture changes: a product photo replaces an AI image, a new AI image is made first and the remake waits for it", async () => {
    const after = {
      hookText: "Her dog", voiceover: "New voiceover.", ctaText: "Make hers", hookPosition: "MIDDLE", hookBand: true,
      scenes: [
        { caption: "One", durationMs: 7000, motion: "PAN_UP", picture: { kind: "AI_IMAGE", prompt: "Sign on a red front door", photoAssetId: "photo-2" } },
        { caption: "Two", durationMs: 8000, focusX: 0.4, focusY: 0.6, picture: { kind: "PHOTO", photoAssetId: "photo-2" } }
      ]
    };
    const { service, videos, fixes, plans } = await setupFixes(after);
    await videos.updateVideo({ ...(await videos.getVideo(V1)), plan: { ...(await videos.getVideo(V1)).plan, scenes: [scene("One", 7000), scene("Two", 8000, { imageStatus: "READY" })] as never } });
    const fix = await service.requestFix(V1, "owner");
    await service.runNextFix();
    // A photo that is not this product's is refused.
    await expect(service.applyFix(fix.id, { ...after, scenes: [after.scenes[0], { ...after.scenes[1], picture: { kind: "PHOTO", photoAssetId: "someone-elses" } }] }, true)).rejects.toMatchObject({ code: "VIDEO_PHOTO_MISSING" });
    const applied = await service.applyFix(fix.id, undefined, true);
    expect(applied).toMatchObject({ status: "APPLIED", remakeWhenReady: true });
    const sent = plans.editPlan.mock.calls[0]![1];
    expect(sent).toMatchObject({ hookPosition: "MIDDLE", hookBand: true });
    expect(sent.scenes[0]).toMatchObject({ motion: "PAN_UP", photoAssetId: "photo-2", imagePrompt: "Sign on a red front door" });
    expect(sent.scenes[0].sceneImageAssetId).toBeUndefined();
    expect(sent.scenes[1]).toMatchObject({ photoAssetId: "photo-2", focusX: 0.4, focusY: 0.6 });
    expect(sent.scenes[1].sceneImageAssetId).toBeUndefined();
    expect(normalizeEditedPlan(sent)).toMatchObject({ hookPosition: "MIDDLE", hookBand: true, scenes: [{ photoAssetId: "photo-2", motion: "PAN_UP" }, { photoAssetId: "photo-2", focusX: 0.4 }] });
    expect(plans.requestSceneImages).toHaveBeenCalledWith(V1, [0]);
    expect(plans.makeVideo).not.toHaveBeenCalled();
    // While the image is being made, nothing starts; once it is ready, the remake starts once.
    expect(await service.remakeWhenImagesReady()).toBe(0);
    const waiting = await videos.getVideo(V1);
    await videos.updateVideo({ ...waiting, plan: { ...waiting.plan, scenes: waiting.plan.scenes.map((sc) => ({ ...sc, imageStatus: "READY" as const, sceneImageAssetId: "img-new" })) } });
    expect(await service.remakeWhenImagesReady()).toBe(1);
    expect(plans.makeVideo).toHaveBeenCalledWith("bbbbbbbb-0000-4000-8000-000000000001", V1);
    expect(await service.remakeWhenImagesReady()).toBe(0);
    expect((await fixes.get(fix.id)).remakeWhenReady).toBeFalsy();
  });

  it("does not remake when a new AI image failed, and says what to do", async () => {
    const after = { hookText: "h", voiceover: "v.", ctaText: "c", scenes: [{ caption: "One", durationMs: 7000, picture: { kind: "AI_IMAGE", prompt: "New scene", photoAssetId: "photo-1" } }, { caption: "Two", durationMs: 8000 }] };
    const { service, videos, fixes, plans } = await setupFixes(after);
    const fix = await service.requestFix(V1, "owner");
    await service.runNextFix();
    await service.applyFix(fix.id, undefined, true);
    const v = await videos.getVideo(V1);
    await videos.updateVideo({ ...v, plan: { ...v.plan, scenes: v.plan.scenes.map((sc, at) => at === 0 ? { ...sc, imageStatus: "FAILED" as const } : sc) } });
    expect(await service.remakeWhenImagesReady()).toBe(0);
    expect(plans.makeVideo).not.toHaveBeenCalled();
    expect((await fixes.get(fix.id)).error).toMatch(/AI image failed/);
  });

  it("carries the hook position and band from the plan through the render recipe", () => {
    const plan = normalizeEditedPlan({ title: "T", voiceover: "v", hookText: "h", ctaText: "c", hookPosition: "BOTTOM", hookBand: true, scenes: [scene("a", 2000), scene("b", 2000)] });
    expect(plan).toMatchObject({ hookPosition: "BOTTOM", hookBand: true });
    expect(normalizeEditedPlan({ ...plan, hookPosition: "TOP", hookBand: false }).hookPosition).toBeUndefined();
    const file = { storageKey: "k", sha256: "a".repeat(64), extension: "jpg", byteSize: 1 };
    const recipe = { version: 1 as const, title: "T", scenes: [{ motion: "ZOOM_IN" as const, caption: "a", durationMs: 2000, file, width: 1080, height: 1920 }], voice: { file, durationMs: 1000 }, hookText: "h", ctaText: "c", targetDurationMs: 15_000, style: "PHOTO_MOTION" as const, hookPosition: "MIDDLE" as const, hookBand: true };
    expect(recipeToRenderInput(recipe, { ["a".repeat(64)]: "/tmp/a.jpg" })).toMatchObject({ hookPosition: "MIDDLE", hookBand: true });
    const { hookPosition: _p, hookBand: _b, ...older } = recipe;
    void _p; void _b;
    const input = recipeToRenderInput(older, { ["a".repeat(64)]: "/tmp/a.jpg" });
    expect("hookPosition" in input || "hookBand" in input).toBe(false);
  });
});

describe("Marketing Manager answers that run long", () => {
  it("shortens notes past their limit instead of failing a paid review (the 2026-12-18 failure)", async () => {
    const long = "The product never appears clearly: every scene shows the dog and the sign is cut off at the bottom edge, so a viewer cannot tell what is being sold, what the names look like, or that it is made of metal at all, which wastes the hook. ".repeat(2);
    const reply = { ...notes("SKIP", 3), mustFix: [long, "Short one"], strengths: ["a", "b", "c", "d", "e", "f"] };
    const client = { messages: { create: async () => ({ content: [{ type: "text", text: JSON.stringify(reply) }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }) } } as any;
    const manager = new ClaudeMarketingManager({ apiKey: "k", model: "claude-opus-5-5" }, client);
    const plan = { title: "T", keepsFromWinner: "", changes: "", hookText: "h", voiceover: "v", ctaText: "c", scenes: [] } as never;
    const { notes: fitted } = await manager.reviewVideo({ product: { name: "Sign", facts: [] }, plan, frames: [{ atMs: 0, jpeg: new Uint8Array([1]) }] });
    expect(fitted.mustFix[0]!.length).toBeLessThanOrEqual(320);
    expect(fitted.mustFix[0]!.endsWith("…")).toBe(true);
    expect(fitted.mustFix[0]!.startsWith("The product never appears clearly")).toBe(true);
    expect(fitted.mustFix[1]).toBe("Short one");
    expect(fitted.strengths).toHaveLength(4);
  });

  it("keeps strict checks where shortening would change meaning: choices and the number of scenes", () => {
    expect(fitToSchema({ verdict: "MAYBE?", score: 5 }, videoNotesSchema)).toMatchObject({ verdict: "MAYBE?" });
    const scenes = { type: "array", minItems: 2, maxItems: 2, items: { type: "string", maxLength: 5 } };
    expect(fitToSchema(["abcdefgh", "b", "c"], scenes)).toEqual(["abcd…", "b", "c"]);
  });
});
