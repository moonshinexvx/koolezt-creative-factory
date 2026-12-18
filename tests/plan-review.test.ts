/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";
import { MarketingManagerService } from "@koolezt/application";
import type { Product, VideoManagerNotes, WinnerVideo } from "@koolezt/domain";
import { InMemoryFactCheckStore, InMemoryMarketingReviewStore, InMemoryScriptFixStore, InMemoryWinnerVideoStore } from "@koolezt/infrastructure";
import { briefReviewSchema, ClaudeMarketingManager, MANAGER_BRIEF_SYSTEM, MANAGER_FACTS_SYSTEM, MANAGER_FIX_SYSTEM, MANAGER_PLAN_SYSTEM, MANAGER_VIDEO_SYSTEM, PRODUCT_TRUTH_RULE } from "@koolezt/providers";
import { CREATIVE_BRIEF_INSTRUCTIONS, VIDEO_SCRIPT_INSTRUCTIONS } from "../packages/providers/src/creative-contract.js";

// The Marketing Manager before videos are made: it reviews a set's brief and its written plans, and new briefs learn from past results.
const PRODUCT = "11111111-1111-4111-8111-111111111111";
const BATCH = "bbbbbbbb-0000-4000-8000-000000000001", OLD_BATCH = "bbbbbbbb-0000-4000-8000-000000000002";
const P1 = "aaaaaaaa-0000-4000-8000-000000000001", P2 = "aaaaaaaa-0000-4000-8000-000000000002", P3 = "aaaaaaaa-0000-4000-8000-000000000003";
const OLD1 = "aaaaaaaa-0000-4000-8000-000000000011", OLD2 = "aaaaaaaa-0000-4000-8000-000000000012";
const at = "2026-12-18T10:00:00.000Z";
const usage = (costUsd: number) => ({ model: "m", inputTokens: 1000, outputTokens: 500, costUsd });
const notes = (verdict: "RUN" | "MAYBE" | "SKIP", score: number, extra: Partial<VideoManagerNotes> = {}): VideoManagerNotes => ({
  verdict, score, angle: "gift for dog mom", summary: "Fine", checks: { hook: "OK", product: "OK", message: "OK", watchability: "OK", risk: "OK" },
  strengths: ["Names early"], mustFix: [], shouldFix: [], ...extra
});
const scene = (caption: string, durationMs: number) => ({ photoAssetId: "photo-1", motion: "ZOOM_IN", caption, durationMs, voiceLine: `${caption} line` });
const plan = (title: string, angle = "gift") => ({ title, angle, keepsFromWinner: "", changes: "", hookText: `${title} hook`, voiceover: `${title} says hello to every dog mom out there today.`, scenes: [scene("One", 7000), scene("Two", 8000)], ctaText: "Shop" });
const brief = { audience: "Dog moms", buyerInsights: ["Loves her dog"], angles: [{ id: "a1", name: "Gift", insight: "i", whyItCouldWork: "w" }, { id: "a2", name: "Memorial", insight: "i", whyItCouldWork: "w" }], hooks: [{ type: "QUESTION", text: "Who is your best friend?" }], directorNotes: "n" };

async function setup() {
  const videos = new InMemoryWinnerVideoStore();
  await videos.createBatch({ id: OLD_BATCH, productId: PRODUCT, requestedCount: 3, targetDurationMs: 15_000, status: "READY", providerMetadata: {}, createdBy: "owner", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" });
  await videos.createBatch({ id: BATCH, productId: PRODUCT, requestedCount: 3, targetDurationMs: 15_000, status: "READY", providerMetadata: { brief }, createdBy: "owner", createdAt: at, updatedAt: at });
  const video = (id: string, batchId: string, title: string, extra: Partial<WinnerVideo> = {}): WinnerVideo => ({ id, batchId, ordinal: 1, plan: plan(title) as never, status: "PLANNED", createdAt: at, updatedAt: at, ...extra });
  await videos.saveVideos([
    video(OLD1, OLD_BATCH, "Old winner", { status: "READY", outputAssetId: "out-1", durationMs: 15_000 }),
    video(OLD2, OLD_BATCH, "Old loser", { status: "READY", outputAssetId: "out-2", durationMs: 15_000 }),
    video(P1, BATCH, "Plan one"), video(P2, BATCH, "Plan two"), video(P3, BATCH, "Plan three", { status: "READY", outputAssetId: "out-3" })
  ]);
  const store = new InMemoryMarketingReviewStore();
  await store.saveNotes(OLD2, "out-2", notes("SKIP", 3, { mustFix: ["Hook is a slow question"] }));
  const fixes = new InMemoryScriptFixStore();
  const after = { hookText: "Better hook", voiceover: "Better words.", ctaText: "Shop", scenes: [{ caption: "One", voiceLine: "l", durationMs: 7000 }, { caption: "Two", durationMs: 8000 }] };
  const agent = {
    model: "m",
    reviewVideo: vi.fn(async () => ({ notes: notes("RUN", 8), usage: usage(0.1) })),
    choose: vi.fn(),
    reviewPlan: vi.fn(async () => ({ notes: notes("MAYBE", 6, { mustFix: ["Hook does not name the gift"] }), usage: usage(0.06) })),
    fixScript: vi.fn(async () => ({ after: after as never, changes: ["Hook names the gift"], byHand: [], usage: usage(0.12) })),
    checkFacts: vi.fn(async () => ({ summary: "Two plans show two stakes", videos: [{ videoId: P1, problems: ["Scene 1 describes two stakes; the facts say one"] }, { videoId: P3, problems: ["Voiceover says two stakes"] }], usage: usage(0.15) })),
    reviewBrief: vi.fn(async () => ({ summary: "Keep Gift first", angles: [{ angleId: "a1", verdict: "KEEP" as const, reason: "Sold before", betterHook: "Her dog. Her names." }, { angleId: "a2", verdict: "DROP" as const, reason: "Spent without sales" }], missing: ["Birthday gift"], usage: usage(0.04) }))
  };
  const plans = {
    editPlan: vi.fn(async (videoId: string, edited: any) => { const v = await videos.getVideo(videoId); const updated = { ...v, plan: edited, updatedAt: "2026-12-18T11:00:00.000Z" }; await videos.updateVideo(updated); return updated; }),
    saveAdCopy: vi.fn(async (videoId: string) => videos.getVideo(videoId)),
    makeVideo: vi.fn(async () => undefined),
    requestSceneImages: vi.fn(async () => undefined)
  };
  const results = vi.fn(async () => ({
    [OLD1]: { ads: [{ adId: "1", adName: "a" }] as never, lifetime: { spend: 120, impressions: 9000, linkClicks: 90, purchases: 6, purchaseValue: 300, roas: 2.5, hookRate: 0.31 }, currency: "USD" },
    [OLD2]: { ads: [{ adId: "2", adName: "b" }] as never, lifetime: { spend: 45, impressions: 5000, linkClicks: 20, purchases: 0, purchaseValue: 0, hookRate: 0.12 }, currency: "USD" }
  }));
  const product = { id: PRODUCT, name: "Dog Mom Sign", claims: [{ kind: "FEATURE", text: "Laser-cut metal" }], assets: [{ id: "photo-1", kind: "IMAGE", label: "Front", storageKey: "k", mimeType: "image/jpeg" }] } as unknown as Product;
  let i = 0, tick = 0;
  const factChecks = new InMemoryFactCheckStore();
  const service = new MarketingManagerService({
    store, videos, products: { getProduct: async () => product }, agent: agent as never, frames: async () => [], results, fixes, plans, factChecks,
    still: async () => new Uint8Array([0xff, 0xd8]), now: () => new Date(Date.parse("2026-12-18T10:30:00Z") + (tick++) * 1000), id: () => `dddddddd-0000-4000-8000-00000000000${++i}`
  });
  return { service, videos, fixes, agent, plans, results, factChecks };
}

describe("Marketing Manager before videos are made", () => {
  it("sums up past results and notes per angle and hook, most spend first, for briefs and scripts to learn from", async () => {
    const { service } = await setup();
    const learned = await service.learnings(PRODUCT);
    expect(learned?.videos.map((video) => video.title)).toEqual(["Old winner", "Old loser"]);
    expect(learned?.videos[0]).toMatchObject({ angle: "gift", onScreenHook: "Old winner hook", results: { spend: 120, purchases: 6, roas: 2.5, hookRate: 0.31, currency: "USD" } });
    expect(learned?.videos[0]!.firstSpokenWords.split(" ").length).toBeLessThanOrEqual(14);
    expect(learned?.videos[1]).toMatchObject({ results: { spend: 45, purchases: 0 }, managerNotes: { verdict: "SKIP", mustFix: ["Hook is a slow question"] } });
    expect(await service.learnings("22222222-2222-4222-8222-222222222222")).toBeUndefined();
    expect(CREATIVE_BRIEF_INSTRUCTIONS(6, "PHOTO_MOTION")).toContain("pastResults");
    expect(VIDEO_SCRIPT_INSTRUCTIONS(6, 15, "PHOTO_MOTION")).toContain("managerBriefNotes");
  });

  it("reviews every unmade plan in a set with a suggested fix, and approving one can make the video", async () => {
    const { service, fixes, agent, plans } = await setup();
    expect(await service.planReviewEstimate(BATCH)).toEqual({ plans: 2, costUsd: 0.4 });
    expect(await service.requestPlanReviews(BATCH, "owner")).toEqual({ requested: 2, costUsd: 0.4 });
    // Asking again skips plans already waiting.
    await expect(service.requestPlanReviews(BATCH, "owner")).rejects.toMatchObject({ code: "PLAN_REVIEW_NOTHING" });
    expect(await service.runNextFix()).toBe(true);
    expect(agent.reviewPlan).toHaveBeenCalledTimes(1);
    const reviewInput = (agent.reviewPlan.mock.calls[0] as any[])[0];
    expect(reviewInput.pastResults.videos).toHaveLength(2);
    expect(reviewInput.sceneStills).toHaveLength(2);
    const fixInput = (agent.fixScript.mock.calls[0] as any[])[0];
    expect(fixInput.notes.mustFix).toEqual(["Hook does not name the gift"]);
    expect(fixInput.pastResults.videos).toHaveLength(2);
    const [first] = await fixes.latestForVideos([P1]);
    expect(first).toMatchObject({ status: "PROPOSED", notes: { verdict: "MAYBE" }, after: { hookText: "Better hook" }, usage: { costUsd: 0.18, inputTokens: 2000 } });
    const state = await service.planReviewState(BATCH);
    expect(state).toMatchObject({ configured: true, plans: 0 });
    expect(state.fixes.map((fix) => fix.videoId).sort()).toEqual([P1, P2]);
    await service.applyFix(first!.id, undefined, true);
    expect(plans.editPlan).toHaveBeenCalledWith(P1, expect.objectContaining({ hookText: "Better hook" }));
    expect(plans.makeVideo).toHaveBeenCalledWith(BATCH, P1);
    // An edited plan can be reviewed again.
    expect((await service.planReviewEstimate(BATCH)).plans).toBe(1);
  });

  it("keeps a paid plan review when the rewrite after it fails, and never repeats it", async () => {
    const { service, fixes, agent } = await setup();
    agent.fixScript.mockRejectedValueOnce(new Error("Claude stopped"));
    await service.requestFix(P1, "owner");
    await service.runNextFix();
    const [fix] = await fixes.latestForVideos([P1]);
    expect(fix).toMatchObject({ status: "FAILED", error: "Claude stopped", notes: { verdict: "MAYBE" }, usage: { costUsd: 0.06 } });
    expect(await service.runNextFix()).toBe(false);
    expect(agent.reviewPlan).toHaveBeenCalledTimes(1);
  });

  it("reviews a remade video (a new file with no review yet) before fixing it, and keeps that review for the file", async () => {
    const { service, fixes, agent } = await setup();
    // Plan three is a finished video whose file was never reviewed (as after a remake).
    await service.requestFix(P3, "owner");
    await service.runNextFix();
    expect(agent.reviewVideo).toHaveBeenCalledTimes(1);
    expect(agent.reviewPlan).not.toHaveBeenCalled();
    expect((agent.fixScript.mock.calls[0] as any[])[0].notes.verdict).toBe("RUN");
    const [fix] = await fixes.latestForVideos([P3]);
    expect(fix).toMatchObject({ status: "PROPOSED", notes: { verdict: "RUN", score: 8 }, usage: { costUsd: 0.22 } });
    // The next fix for the same file reuses that review.
    await service.discardFix(fix!.id);
    await service.requestFix(P3, "owner");
    await service.runNextFix();
    expect(agent.reviewVideo).toHaveBeenCalledTimes(1);
  });

  it("checks every plan and video against the facts and photos, and asks a fix from the reasons for each that no longer matches", async () => {
    const { service, fixes, agent, factChecks } = await setup();
    const check = await service.requestFactCheck(PRODUCT, "owner");
    expect(check.videoIds).toHaveLength(5);
    await expect(service.requestFactCheck(PRODUCT, "owner")).rejects.toMatchObject({ code: "FACT_CHECK_BUSY" });
    expect(await service.runNextFactCheck()).toBe(true);
    const input = (agent.checkFacts.mock.calls[0] as any[])[0];
    expect(input.product).toMatchObject({ name: "Dog Mom Sign", facts: ["Laser-cut metal"] });
    expect(input.photos).toHaveLength(1);
    expect(input.videos.map((video: any) => video.made)).toContain(true);
    const done = await factChecks.latestForProduct(PRODUCT);
    expect(done).toMatchObject({ status: "READY", usage: { costUsd: 0.15 }, result: { summary: "Two plans show two stakes" } });
    expect(done!.result!.videos.every((item) => item.fixId)).toBe(true);
    // The fixes start from the reasons: no extra review is paid for, for a plan or a made video.
    await service.runNextFix(); await service.runNextFix();
    expect(agent.reviewPlan).not.toHaveBeenCalled();
    expect(agent.reviewVideo).not.toHaveBeenCalled();
    const [planFix] = await fixes.latestForVideos([P1]);
    expect(planFix).toMatchObject({ status: "PROPOSED", reasons: ["Scene 1 describes two stakes; the facts say one"], notes: { mustFix: ["Scene 1 describes two stakes; the facts say one"] } });
    const calls = agent.fixScript.mock.calls.map((call: any[]) => call[0].notes.mustFix[0]);
    expect(calls).toEqual(["Scene 1 describes two stakes; the facts say one", "Voiceover says two stakes"]);
    // A restart during a check fails it; it is never repeated.
    await service.requestFactCheck(PRODUCT, "owner");
    await factChecks.claimNext("2026-12-18T12:00:00Z");
    expect(await service.failInterrupted()).toBe(1);
    expect(await service.runNextFactCheck()).toBe(false);
  });

  it("asks Claude to check words and picture descriptions against the facts and photos, limited to the given videos", async () => {
    const requests: any[] = [];
    const reply = { summary: "One plan is wrong", videos: [{ videoId: P1, problems: ["Two stakes"] }, { videoId: P1, problems: ["dup"] }, { videoId: P2, problems: [] }] };
    const client = { messages: { create: async (request: any) => { requests.push(request); return { content: [{ type: "text", text: JSON.stringify(reply) }], stop_reason: "end_turn", usage: { input_tokens: 9000, output_tokens: 300 } }; } } } as any;
    const manager = new ClaudeMarketingManager({ apiKey: "k", model: "claude-opus-5-5" }, client);
    const p = { ...plan("Plan one"), scenes: [{ ...scene("One", 7000), imagePrompt: "The sign on two slim stakes" }, scene("Two", 8000)] } as never;
    const checked = await manager.checkFacts({ product: { name: "Sign", description: "One stake", facts: ["Includes one ground stake"] }, photos: [{ label: "Front", jpeg: new Uint8Array([0xff, 0xd8]) }], videos: [{ videoId: P1, plan: p, made: false }, { videoId: P2, plan: plan("Plan two") as never, made: true }] });
    expect(checked.videos).toEqual([{ videoId: P1, problems: ["Two stakes"] }]);
    expect(requests[0].system).toBe(MANAGER_FACTS_SYSTEM);
    expect(requests[0].output_config.format.schema.properties.videos.items.properties.videoId.enum).toEqual([P1, P2]);
    const content = requests[0].messages[0].content;
    expect(content.filter((block: any) => block.type === "image")).toHaveLength(1);
    const sent = JSON.parse(content[0].text);
    expect(sent.videos[0].scenes[0].picture).toBe("The sign on two slim stakes");
    expect(sent.videos[0].scenes[1].picture).toBe("a store product photo as it is");
    expect(sent.product.facts).toEqual(["Includes one ground stake"]);
  });

  it("tells every review and fix that the facts and store photos are the truth about the product", () => {
    for (const system of [MANAGER_VIDEO_SYSTEM, MANAGER_PLAN_SYSTEM, MANAGER_FIX_SYSTEM, MANAGER_FACTS_SYSTEM]) expect(system).toContain(PRODUCT_TRUTH_RULE);
    expect(PRODUCT_TRUTH_RULE).toMatch(/how many stakes/);
    expect(MANAGER_FIX_SYSTEM).toMatch(/even if the review did not mention it/);
  });

  it("reviews a brief in the worker and keeps the notes on the set; a failure or restart is recorded, not repeated", async () => {
    const { service, videos, agent } = await setup();
    await expect(service.requestBriefReview(BATCH, "owner")).rejects.toMatchObject({ code: "CREATIVE_BRIEF_NOT_READY" });
    await videos.updateBatch({ ...(await videos.getBatch(BATCH)), status: "BRIEF_READY" });
    await service.requestBriefReview(BATCH, "owner");
    await expect(service.requestBriefReview(BATCH, "owner")).rejects.toMatchObject({ code: "BRIEF_REVIEW_BUSY" });
    expect(await service.runNextBriefReview()).toBe(true);
    const input = (agent.reviewBrief.mock.calls[0] as any[])[0];
    expect(input).toMatchObject({ brief: { angles: [{ id: "a1" }, { id: "a2" }] }, videoCount: 3, targetSeconds: 15, product: { facts: ["Laser-cut metal"] } });
    expect(input.pastResults.videos[0].title).toBe("Old winner");
    const saved = (await videos.getBatch(BATCH)).providerMetadata.briefReview as any;
    expect(saved).toMatchObject({ status: "READY", summary: "Keep Gift first", missing: ["Birthday gift"], angles: [{ angleId: "a1", verdict: "KEEP", betterHook: "Her dog. Her names." }, { angleId: "a2", verdict: "DROP" }] });
    expect((await videos.getBatch(BATCH)).providerMetadata.brief).toEqual(brief);
    expect(await service.runNextBriefReview()).toBe(false);
    agent.reviewBrief.mockRejectedValueOnce(new Error("Claude declined"));
    await service.requestBriefReview(BATCH, "owner");
    await service.runNextBriefReview();
    expect((await videos.getBatch(BATCH)).providerMetadata.briefReview).toMatchObject({ status: "FAILED", error: "Claude declined" });
    await videos.updateBatch({ ...(await videos.getBatch(BATCH)), providerMetadata: { brief, briefReview: { status: "RUNNING", requestedBy: "owner", requestedAt: at, updatedAt: at } } });
    expect(await service.failInterrupted()).toBe(1);
    expect((await videos.getBatch(BATCH)).providerMetadata.briefReview).toMatchObject({ status: "FAILED" });
  });

  it("asks Claude about a brief with angle ids it must use, and about a plan with its pictures", async () => {
    const requests: any[] = [];
    const replies = [
      { summary: "Keep a1", angles: [{ angleId: "a1", verdict: "KEEP", reason: "Sold", betterHook: " Her dog. " }, { angleId: "a1", verdict: "DROP", reason: "dup", betterHook: "" }, { angleId: "a2", verdict: "MAYBE", reason: "Untested", betterHook: "" }], missing: [] },
      notes("RUN", 8)
    ];
    const client = { messages: { create: async (request: any) => { requests.push(request); return { content: [{ type: "text", text: JSON.stringify(replies.shift()) }], stop_reason: "end_turn", usage: { input_tokens: 5000, output_tokens: 400 } }; } } } as any;
    const manager = new ClaudeMarketingManager({ apiKey: "k", model: "claude-opus-5-5" }, client);
    const reviewed = await manager.reviewBrief({ product: { name: "Sign", facts: ["Laser-cut metal"] }, brief: brief as never, videoCount: 6, targetSeconds: 15, pastResults: { videos: [], note: "n" } });
    expect(reviewed.angles).toEqual([{ angleId: "a1", verdict: "KEEP", reason: "Sold", betterHook: "Her dog." }, { angleId: "a2", verdict: "MAYBE", reason: "Untested" }]);
    expect(requests[0].system).toBe(MANAGER_BRIEF_SYSTEM);
    expect(requests[0].output_config.format.schema.properties.angles.items.properties.angleId.enum).toEqual(["a1", "a2"]);
    expect(briefReviewSchema(["x"]).properties.angles.items.properties.verdict.enum).toEqual(["KEEP", "MAYBE", "DROP"]);
    expect(JSON.parse(requests[0].messages[0].content[0].text)).toMatchObject({ videosToMake: 6, pastResults: { note: "n" } });
    const p = { ...plan("Plan one"), scenes: [{ ...scene("One", 7000), sceneImageAssetId: "img-1", imageStatus: "READY", imagePrompt: "porch" }, scene("Two", 8000)] } as never;
    const before = { hookText: "h", voiceover: "v", ctaText: "c", scenes: [{ caption: "One", durationMs: 7000, picture: { kind: "AI_IMAGE" as const, prompt: "porch", assetId: "img-1", photoAssetId: "photo-1" } }, { caption: "Two", durationMs: 8000, picture: { kind: "PHOTO" as const, photoAssetId: "photo-1" } }] };
    const planned = await manager.reviewPlan({ product: { name: "Sign", facts: [] }, plan: p, targetDurationMs: 15_000, before, photos: [{ id: "photo-1", label: "Front" }], sceneStills: [new Uint8Array([0xff, 0xd8]), undefined] });
    expect(planned.notes.verdict).toBe("RUN");
    expect(requests[1].system).toBe(MANAGER_PLAN_SYSTEM);
    const content = requests[1].messages[0].content;
    expect(content.filter((block: any) => block.type === "image")).toHaveLength(1);
    expect(content[1].text).toBe("Scene 1 picture");
    const sent = JSON.parse(content[0].text);
    expect(sent.plan.scenes[0].picture).toContain("AI image (made) from product photo 1: porch");
    expect(sent.plan.scenes[1].picture).toBe("product photo 1 (Front)");
  });
});
