/* eslint-disable @typescript-eslint/no-explicit-any */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AdResultsService, MarketingManagerService } from "@koolezt/application";
import type { MarketingManagerAgent } from "@koolezt/application";
import { combineAdMetrics } from "@koolezt/domain";
import type { AdResultsReader, Product, VideoManagerNotes, WinnerVideo, WinnerVideoBatch } from "@koolezt/domain";
import { InMemoryAdResultsStore, InMemoryMarketingReviewStore, InMemoryWinnerVideoStore } from "@koolezt/infrastructure";
import { reviewFrameTimes, videoFrame } from "@koolezt/media";
import { ClaudeMarketingManager, HttpMetaAdsGateway, MANAGER_PICKS_SYSTEM, MANAGER_VIDEO_SYSTEM } from "@koolezt/providers";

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
