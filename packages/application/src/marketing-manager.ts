import { randomUUID } from "node:crypto";
import { combineAdMetrics, DomainError } from "@koolezt/domain";
import type {
  AdResultsReader, AdResultsRepository, AdResultsSync, ManagerPicks, MarketingReview, MarketingReviewRepository, MetaAdMetrics, Product,
  PublishedAdVideo, ScriptFix, ScriptFixRepository, ScriptText, VideoAdResult, VideoManagerNotes, VideoPlan, WinnerVideo, WinnerVideoRepository
} from "@koolezt/domain";

const ZERO: MetaAdMetrics = { spend: 0, impressions: 0, linkClicks: 0, purchases: 0, purchaseValue: 0 };
const message = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong.").slice(0, 500);

/** One video's ad results, all its ads added up. */
export type VideoResults = Readonly<{ ads: readonly VideoAdResult[]; lifetime?: MetaAdMetrics; last7Days?: MetaAdMetrics; currency?: string }>;

/**
 * Meta results of the ads that run Creative Factory videos. Publisher says which Facebook video each Creative Factory
 * video became; the hidden video's Page post is what an ad made from it points to. Read-only: nothing is changed on Meta.
 */
export class AdResultsService {
  constructor(private readonly d: Readonly<{
    store: AdResultsRepository;
    reader?: AdResultsReader;
    /** Creative Factory videos Publisher posted as hidden Page videos. */
    publishedVideos?: () => Promise<readonly PublishedAdVideo[]>;
    now?: () => Date;
  }>) {}

  private now() { return (this.d.now ?? (() => new Date()))().toISOString(); }
  get configured() { return Boolean(this.d.reader && this.d.publishedVideos); }
  lastSync() { return this.d.store.lastSync(); }

  /** Reads the results of every ad that uses a Creative Factory video; a failure is recorded, not thrown. */
  async sync(): Promise<AdResultsSync> {
    const reader = this.d.reader, published = this.d.publishedVideos;
    if (!reader || !published) throw new DomainError("AD_RESULTS_NOT_CONFIGURED", "Ad results need the Meta ads token and Publisher.");
    const syncedAt = this.now();
    try {
      const known = await this.d.store.storyIds();
      const videoOfStory = new Map<string, string>();
      for (const video of await published()) {
        let story = known.get(video.facebookVideoId);
        if (!story) {
          story = await reader.videoStoryId(video.facebookVideoId).catch(() => undefined);
          if (story) await this.d.store.saveStoryId(video.facebookVideoId, video.videoId, story);
        }
        if (story) videoOfStory.set(story, video.videoId);
      }
      const results: VideoAdResult[] = [];
      for (const accountId of reader.accountIds) {
        const ads = await reader.adsForPosts(accountId, new Set(videoOfStory.keys()));
        if (!ads.length) continue;
        const ids = ads.map((ad) => ad.adId);
        const lifetime = new Map((await reader.adTotals(accountId, ids, "LIFETIME")).map((row) => [row.adId, row]));
        const recent = new Map((await reader.adTotals(accountId, ids, "LAST_7_DAYS")).map((row) => [row.adId, row]));
        for (const ad of ads) {
          const life = lifetime.get(ad.adId), last7 = recent.get(ad.adId);
          results.push({
            adId: ad.adId, videoId: videoOfStory.get(ad.storyId)!, accountId, adName: ad.adName,
            ...(ad.campaignName ? { campaignName: ad.campaignName } : {}), ...(ad.adsetName ? { adsetName: ad.adsetName } : {}), ...(ad.status ? { status: ad.status } : {}),
            ...(life?.currency ? { currency: life.currency } : {}), lifetime: life?.metrics ?? ZERO, ...(last7 ? { last7Days: last7.metrics } : {}),
            ...(life?.dateStart ? { dateStart: life.dateStart } : {}), ...(life?.dateEnd ? { dateEnd: life.dateEnd } : {}), syncedAt
          });
        }
      }
      await this.d.store.saveResults(results);
      const sync = { syncedAt, ok: true, ads: results.length, videos: new Set(results.map((result) => result.videoId)).size };
      await this.d.store.saveSync(sync);
      return sync;
    } catch (error) {
      const sync = { syncedAt, ok: false, error: message(error), ads: 0, videos: 0 };
      await this.d.store.saveSync(sync).catch(() => undefined);
      return sync;
    }
  }

  /** Each video's ads with their totals added up. */
  async byVideo(videoIds: readonly string[]): Promise<Readonly<Record<string, VideoResults>>> {
    const out: Record<string, VideoResults> = {};
    const all = await this.d.store.resultsForVideos(videoIds);
    for (const videoId of new Set(all.map((result) => result.videoId))) {
      const ads = all.filter((result) => result.videoId === videoId);
      const lifetime = combineAdMetrics(ads.map((ad) => ad.lifetime));
      const last7Days = combineAdMetrics(ads.flatMap((ad) => (ad.last7Days ? [ad.last7Days] : [])));
      const currency = ads.find((ad) => ad.currency)?.currency;
      out[videoId] = { ads, ...(lifetime ? { lifetime } : {}), ...(last7Days ? { last7Days } : {}), ...(currency ? { currency } : {}) };
    }
    return out;
  }
}

/** The results the manager sees for one video. */
export type ManagerResultsView = Readonly<{ ads: number; lifetime?: MetaAdMetrics; last7Days?: MetaAdMetrics; currency?: string }>;
export type ManagerUsage = Readonly<{ model: string; inputTokens: number; outputTokens: number; costUsd: number }>;
export interface MarketingManagerAgent {
  readonly model: string;
  reviewVideo(input: Readonly<{ product: Readonly<{ name: string; facts: readonly string[]; focus?: string }>; plan: VideoPlan; durationMs?: number; results?: ManagerResultsView; frames: readonly Readonly<{ atMs: number; jpeg: Uint8Array }>[] }>): Promise<Readonly<{ notes: VideoManagerNotes; usage: ManagerUsage }>>;
  fixScript?(input: Readonly<{ product: Readonly<{ name: string; facts: readonly string[]; focus?: string }>; plan: VideoPlan; targetDurationMs: number; notes: VideoManagerNotes; results?: ManagerResultsView }>): Promise<Readonly<{ after: ScriptText; changes: readonly string[]; byHand: readonly string[]; usage: ManagerUsage }>>;
  choose(input: Readonly<{ product: Readonly<{ name: string }>; pickCount: number; videos: readonly Readonly<{ videoId: string; title: string; format?: string; hookType?: string; durationMs?: number; notes: VideoManagerNotes; results?: ManagerResultsView }>[] }>): Promise<Readonly<{ picks: ManagerPicks; usage: ManagerUsage }>>;
}

export const MANAGER_MAX_VIDEOS = 30;
export const MANAGER_PICK_MAX = 10;
/** Rough cost per call, for the estimate shown before asking (stills + script in, notes out). */
export const MANAGER_COST_PER_VIDEO = 0.1, MANAGER_COST_CHOICE = 0.05, MANAGER_COST_FIX = 0.08;

/** The parts of a plan a script fix may change. */
export function scriptTextOf(plan: VideoPlan): ScriptText {
  return {
    hookText: plan.hookText, voiceover: plan.voiceover, ctaText: plan.ctaText,
    scenes: plan.scenes.map((scene) => ({ caption: scene.caption, ...(scene.voiceLine ? { voiceLine: scene.voiceLine } : {}), durationMs: scene.durationMs })),
    ...(plan.adCopy ? { adCopy: { primaryText: plan.adCopy.primaryTexts[0] ?? "", headline: plan.adCopy.headlines[0] ?? "" } } : {})
  };
}

/** Checks script text sent back by the page (the owner may have edited it): same scene count, lengths and durations in range. */
export function normalizeScriptText(value: unknown, sceneCount: number): ScriptText {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const text = (item: unknown, max: number) => (typeof item === "string" ? item.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const scenes = Array.isArray(raw.scenes) ? raw.scenes : [];
  if (scenes.length !== sceneCount) throw new DomainError("SCRIPT_FIX_INVALID", "The fixed script must keep the same scenes.");
  const voiceover = text(raw.voiceover, 900);
  if (!voiceover) throw new DomainError("SCRIPT_FIX_INVALID", "The voiceover cannot be empty.");
  const ad = (raw.adCopy && typeof raw.adCopy === "object" ? raw.adCopy : undefined) as Record<string, unknown> | undefined;
  const primaryText = text(ad?.primaryText, 2000), headline = text(ad?.headline, 255);
  return {
    hookText: text(raw.hookText, 60), voiceover, ctaText: text(raw.ctaText, 40),
    scenes: scenes.map((item) => {
      const scene = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const durationMs = Number(scene.durationMs);
      if (!Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 15_000) throw new DomainError("SCRIPT_FIX_INVALID", "Each scene lasts 1 to 15 seconds.");
      const voiceLine = text(scene.voiceLine, 300);
      return { caption: text(scene.caption, 80), ...(voiceLine ? { voiceLine } : {}), durationMs };
    }),
    ...(primaryText && headline ? { adCopy: { primaryText, headline } } : {})
  };
}

/**
 * The Marketing Manager reviews a product's finished ad videos (stills, script, ad text, results) and picks the ones to
 * run first. It only recommends: nothing is posted or sent. Each video's notes are kept per video file, so asking again
 * pays only for new or remade videos. A paid step is never repeated by itself; a review cut off by a restart fails.
 */
export class MarketingManagerService {
  constructor(private readonly d: Readonly<{
    store: MarketingReviewRepository;
    videos: WinnerVideoRepository;
    products: Readonly<{ getProduct(id: string): Promise<Product> }>;
    agent?: MarketingManagerAgent;
    /** Stills of a finished video (the hook first). */
    frames?: (video: WinnerVideo) => Promise<readonly Readonly<{ atMs: number; jpeg: Uint8Array }>[]>;
    results?: (videoIds: readonly string[]) => Promise<Readonly<Record<string, VideoResults>>>;
    /** Script fixes: where they are kept, and the video editor that applies an approved one (the same checks as a hand edit). */
    fixes?: ScriptFixRepository;
    plans?: Readonly<{
      editPlan(videoId: string, plan: unknown): Promise<WinnerVideo>;
      saveAdCopy(videoId: string, adCopy: unknown): Promise<WinnerVideo>;
      makeVideo(batchId: string, videoId: string): Promise<unknown>;
    }>;
    now?: () => Date; id?: () => string;
  }>) {}

  private now() { return (this.d.now ?? (() => new Date()))().toISOString(); }
  get configured() { return Boolean(this.d.agent && this.d.frames); }

  /** The product's finished videos, newest first (at most MANAGER_MAX_VIDEOS). */
  async productVideos(productId: string): Promise<readonly WinnerVideo[]> {
    const batches = (await this.d.videos.listBatches()).filter((batch) => batch.productId === productId);
    return (await Promise.all(batches.map((batch) => this.d.videos.listVideos(batch.id)))).flat();
  }

  async readyVideos(productId: string): Promise<readonly WinnerVideo[]> {
    const videos = (await this.productVideos(productId)).filter((video) => video.status === "READY" && video.outputAssetId);
    return videos.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MANAGER_MAX_VIDEOS);
  }

  /** What asking would cover now: how many videos, how many need new notes, and a rough cost. */
  async estimate(productId: string) {
    const videos = await this.readyVideos(productId);
    let toReview = 0;
    for (const video of videos) if (!(await this.d.store.notesFor(video.id, video.outputAssetId!))) toReview++;
    return { videos: videos.length, toReview, costUsd: videos.length ? Math.round((toReview * MANAGER_COST_PER_VIDEO + MANAGER_COST_CHOICE) * 100) / 100 : 0 };
  }

  list(productId: string) { return this.d.store.listForProduct(productId, 5); }

  async request(productId: string, pickCount: number, requestedBy: string): Promise<MarketingReview> {
    if (!this.configured) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "The Marketing Manager needs ANTHROPIC_API_KEY and FFmpeg on the server.");
    if (!Number.isInteger(pickCount) || pickCount < 1 || pickCount > MANAGER_PICK_MAX) throw new DomainError("MARKETING_REVIEW_INVALID", `Choose between 1 and ${MANAGER_PICK_MAX} videos.`);
    await this.d.products.getProduct(productId);
    const busy = (await this.d.store.listForProduct(productId, 5)).find((review) => review.status === "PENDING" || review.status === "RUNNING");
    if (busy) throw new DomainError("MARKETING_REVIEW_BUSY", "The Marketing Manager is already reviewing this product's videos.");
    const videos = await this.readyVideos(productId);
    if (!videos.length) throw new DomainError("MARKETING_REVIEW_NO_VIDEOS", "This product has no finished videos yet.");
    const timestamp = this.now();
    return this.d.store.create({ id: (this.d.id ?? randomUUID)(), productId, status: "PENDING", pickCount, videoIds: videos.map((video) => video.id), requestedBy, createdAt: timestamp, updatedAt: timestamp });
  }

  async failInterrupted() {
    const reviews = await this.d.store.failInterrupted(this.now());
    return reviews + (await this.d.fixes?.failInterrupted(this.now()) ?? 0);
  }

  private fixStore() {
    if (!this.d.fixes || !this.d.plans || !this.d.agent?.fixScript) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "Script fixes are not set up on this server.");
    return this.d.fixes;
  }

  fixesFor(videoIds: readonly string[]) { return this.d.fixes ? this.d.fixes.latestForVideos(videoIds) : Promise.resolve([]); }

  /** Asks Claude (in the worker; paid) to rewrite a reviewed video's script from the review's notes. Nothing changes until the owner approves. */
  async requestFix(videoId: string, requestedBy: string): Promise<ScriptFix> {
    const fixes = this.fixStore();
    const video = await this.d.videos.getVideo(videoId);
    if (video.status === "QUEUED" || video.status === "RENDERING") throw new DomainError("VIDEO_BUSY", "This video is being made. Ask for a fix after it finishes.");
    if (!video.outputAssetId || !(await this.d.store.notesFor(video.id, video.outputAssetId))) throw new DomainError("SCRIPT_FIX_NO_REVIEW", "Ask the Marketing Manager to review this video first.");
    const [latest] = await fixes.latestForVideos([videoId]);
    if (latest && (latest.status === "PENDING" || latest.status === "RUNNING")) throw new DomainError("SCRIPT_FIX_BUSY", "Claude is already rewriting this script.");
    const timestamp = this.now();
    if (latest?.status === "PROPOSED") await fixes.save({ ...latest, status: "DISCARDED", updatedAt: timestamp });
    return fixes.create({ id: (this.d.id ?? randomUUID)(), videoId, status: "PENDING", basedOn: video.updatedAt, before: scriptTextOf(video.plan), requestedBy, createdAt: timestamp, updatedAt: timestamp });
  }

  /** Writes the oldest waiting fix; false when none waits. A failure is recorded, never repeated by itself. */
  async runNextFix(): Promise<boolean> {
    const fixes = this.d.fixes;
    if (!fixes) return false;
    const fix = await fixes.claimNext(this.now());
    if (!fix) return false;
    try {
      const agent = this.d.agent;
      if (!agent?.fixScript) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "Script fixes are not set up on this server.");
      const video = await this.d.videos.getVideo(fix.videoId);
      const notes = video.outputAssetId ? await this.d.store.notesFor(video.id, video.outputAssetId) : undefined;
      if (!notes) throw new DomainError("SCRIPT_FIX_NO_REVIEW", "This video's review is gone. Ask the Marketing Manager again.");
      const batch = await this.d.videos.getBatch(video.batchId);
      const product = await this.d.products.getProduct(batch.productId);
      const found = (await this.d.results?.([video.id]).catch(() => ({} as Readonly<Record<string, VideoResults>>)))?.[video.id];
      const written = await agent.fixScript({
        product: { name: product.name, facts: product.claims.map((claim) => claim.text), ...(product.creativeNotes ? { focus: product.creativeNotes } : {}) },
        plan: video.plan, targetDurationMs: batch.targetDurationMs, notes,
        ...(found?.ads.length ? { results: { ads: found.ads.length, ...(found.lifetime ? { lifetime: found.lifetime } : {}), ...(found.currency ? { currency: found.currency } : {}) } } : {})
      });
      await fixes.save({ ...fix, status: "PROPOSED", after: written.after, changes: written.changes, byHand: written.byHand, usage: written.usage, updatedAt: this.now() });
    } catch (error) {
      await fixes.save({ ...fix, status: "FAILED", error: message(error), updatedAt: this.now() });
    }
    return true;
  }

  /** The owner's approval: puts the (possibly edited) script into the plan, and remakes the video when asked. */
  async applyFix(fixId: string, value: unknown, remake: boolean): Promise<ScriptFix> {
    const fixes = this.fixStore(), plans = this.d.plans!;
    const fix = await fixes.get(fixId);
    if (fix.status !== "PROPOSED") throw new DomainError("SCRIPT_FIX_NOT_READY", "This fix is not waiting for approval.");
    const video = await this.d.videos.getVideo(fix.videoId);
    if (video.updatedAt !== fix.basedOn) throw new DomainError("SCRIPT_FIX_OUTDATED", "The plan was changed after this fix was written. Ask for a new fix.");
    const after = normalizeScriptText(value ?? fix.after, video.plan.scenes.length);
    const plan = {
      ...video.plan, hookText: after.hookText, voiceover: after.voiceover, ctaText: after.ctaText,
      scenes: video.plan.scenes.map((scene, index) => {
        const changed = after.scenes[index]!;
        const { voiceLine: _old, ...rest } = scene;
        void _old;
        return { ...rest, caption: changed.caption, durationMs: changed.durationMs, ...(changed.voiceLine ? { voiceLine: changed.voiceLine } : {}) };
      })
    };
    await plans.editPlan(video.id, plan);
    if (after.adCopy) {
      const old = video.plan.adCopy;
      await plans.saveAdCopy(video.id, { primaryTexts: [after.adCopy.primaryText], headlines: [after.adCopy.headline], description: old?.description ?? "", callToAction: old?.callToAction ?? "SHOP_NOW" });
    }
    const applied = await fixes.save({ ...fix, status: "APPLIED", after, updatedAt: this.now() });
    if (remake) await plans.makeVideo(video.batchId, video.id);
    return applied;
  }

  async discardFix(fixId: string): Promise<ScriptFix> {
    const fixes = this.fixStore();
    const fix = await fixes.get(fixId);
    if (fix.status !== "PROPOSED" && fix.status !== "FAILED") throw new DomainError("SCRIPT_FIX_NOT_READY", "This fix is not waiting for approval.");
    return fixes.save({ ...fix, status: "DISCARDED", updatedAt: this.now() });
  }

  /** Runs the oldest waiting review; false when none waits. */
  async runNext(): Promise<boolean> {
    const review = await this.d.store.claimNext(this.now());
    if (!review) return false;
    const agent = this.d.agent, frames = this.d.frames;
    const usage = { model: agent?.model ?? "", inputTokens: 0, outputTokens: 0, costUsd: 0, videosReviewed: 0, videosReused: 0 };
    const add = (part: ManagerUsage) => { usage.inputTokens += part.inputTokens; usage.outputTokens += part.outputTokens; usage.costUsd = Math.round((usage.costUsd + part.costUsd) * 10_000) / 10_000; };
    const notes: Record<string, VideoManagerNotes> = {};
    try {
      if (!agent || !frames) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "The Marketing Manager is not set up on this server.");
      const product = await this.d.products.getProduct(review.productId);
      const videos = (await Promise.all(review.videoIds.map((id) => this.d.videos.getVideo(id).catch(() => undefined))))
        .filter((video): video is WinnerVideo => Boolean(video && video.status === "READY" && video.outputAssetId));
      if (!videos.length) throw new DomainError("MARKETING_REVIEW_NO_VIDEOS", "These videos are no longer there.");
      const results = await (this.d.results?.(videos.map((video) => video.id)) ?? Promise.resolve({} as Readonly<Record<string, VideoResults>>)).catch(() => ({} as Readonly<Record<string, VideoResults>>));
      const view = (id: string): ManagerResultsView | undefined => {
        const found = results[id];
        return found?.ads.length ? { ads: found.ads.length, ...(found.lifetime ? { lifetime: found.lifetime } : {}), ...(found.last7Days ? { last7Days: found.last7Days } : {}), ...(found.currency ? { currency: found.currency } : {}) } : undefined;
      };
      const facts = { name: product.name, facts: product.claims.map((claim) => claim.text), ...(product.creativeNotes ? { focus: product.creativeNotes } : {}) };
      for (const video of videos) {
        const kept = await this.d.store.notesFor(video.id, video.outputAssetId!);
        if (kept) { notes[video.id] = kept; usage.videosReused++; continue; }
        const reviewed = await agent.reviewVideo({ product: facts, plan: video.plan, ...(video.durationMs ? { durationMs: video.durationMs } : {}), ...(view(video.id) ? { results: view(video.id)! } : {}), frames: await frames(video) });
        add(reviewed.usage);
        usage.videosReviewed++;
        notes[video.id] = reviewed.notes;
        await this.d.store.saveNotes(video.id, video.outputAssetId!, reviewed.notes, agent.model, this.now());
        // Saved after each video, so the page shows progress and a failure keeps what was paid for.
        await this.d.store.save({ ...review, status: "RUNNING", notes: { ...notes }, usage: { ...usage }, updatedAt: this.now() });
      }
      const chosen = await agent.choose({
        product: { name: product.name }, pickCount: review.pickCount,
        videos: videos.map((video) => ({ videoId: video.id, title: video.plan.title, ...(video.plan.format ? { format: video.plan.format } : {}), ...(video.plan.hookType ? { hookType: video.plan.hookType } : {}), ...(video.durationMs ? { durationMs: video.durationMs } : {}), notes: notes[video.id]!, ...(view(video.id) ? { results: view(video.id)! } : {}) }))
      });
      add(chosen.usage);
      await this.d.store.save({ ...review, status: "READY", notes, picks: chosen.picks, usage, updatedAt: this.now() });
    } catch (error) {
      await this.d.store.save({ ...review, status: "FAILED", notes, usage, error: message(error), updatedAt: this.now() });
    }
    return true;
  }
}
