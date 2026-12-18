import { randomUUID } from "node:crypto";
import { combineAdMetrics, DomainError, HOOK_POSITIONS, MANAGER_CHECKS, VIDEO_PLAN_MOTIONS } from "@koolezt/domain";
import type {
  AdResultsReader, AdResultsRepository, AdResultsSync, BriefReview, CreativeBrief, FactCheck, FactCheckRepository, ManagerPicks, ProductLearnings, MarketingReview, MarketingReviewRepository, MetaAdMetrics, Product,
  PublishedAdVideo, ScenePicture, ScriptFix, ScriptFixRepository, ScriptScene, ScriptText, VideoAdResult, VideoManagerNotes, VideoPlan, WinnerVideo, WinnerVideoRepository
} from "@koolezt/domain";

const ZERO: MetaAdMetrics = { spend: 0, impressions: 0, linkClicks: 0, purchases: 0, purchaseValue: 0 };
/** Two paid calls' usage as one (a plan review and its fix). */
const addUsage = (a: ManagerUsage | undefined, b: ManagerUsage): ManagerUsage => (!a ? b : { model: b.model, inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, costUsd: Math.round((a.costUsd + b.costUsd) * 10000) / 10000 });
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
  fixScript?(input: Readonly<{ product: Readonly<{ name: string; facts: readonly string[]; focus?: string }>; plan: VideoPlan; targetDurationMs: number; notes: VideoManagerNotes; results?: ManagerResultsView; pastResults?: ProductLearnings; before: ScriptText; photos: readonly Readonly<{ id: string; label?: string; jpeg?: Uint8Array }>[]; sceneStills: readonly (Uint8Array | undefined)[] }>): Promise<Readonly<{ after: ScriptText; changes: readonly string[]; byHand: readonly string[]; usage: ManagerUsage }>>;
  reviewPlan?(input: Readonly<{ product: Readonly<{ name: string; facts: readonly string[]; focus?: string }>; plan: VideoPlan; targetDurationMs: number; before: ScriptText; pastResults?: ProductLearnings; photos: readonly Readonly<{ id: string; label?: string; jpeg?: Uint8Array }>[]; sceneStills: readonly (Uint8Array | undefined)[] }>): Promise<Readonly<{ notes: VideoManagerNotes; usage: ManagerUsage }>>;
  reviewBrief?(input: Readonly<{ product: Readonly<{ name: string; facts: readonly string[]; focus?: string }>; brief: CreativeBrief; videoCount: number; targetSeconds: number; pastResults?: ProductLearnings }>): Promise<Readonly<{ summary: string; angles: NonNullable<BriefReview["angles"]>; missing: readonly string[]; usage: ManagerUsage }>>;
  checkFacts?(input: Readonly<{ product: Readonly<{ name: string; description: string; facts: readonly string[] }>; photos: readonly Readonly<{ label?: string; jpeg: Uint8Array }>[]; videos: readonly Readonly<{ videoId: string; plan: VideoPlan; made: boolean }>[] }>): Promise<Readonly<{ summary: string; videos: readonly Readonly<{ videoId: string; problems: readonly string[] }>[]; usage: ManagerUsage }>>;
  choose(input: Readonly<{ product: Readonly<{ name: string }>; pickCount: number; videos: readonly Readonly<{ videoId: string; title: string; format?: string; hookType?: string; durationMs?: number; notes: VideoManagerNotes; results?: ManagerResultsView }>[] }>): Promise<Readonly<{ picks: ManagerPicks; usage: ManagerUsage }>>;
}

export const MANAGER_MAX_VIDEOS = 30;
export const MANAGER_PICK_MAX = 10;
/** Rough cost per call, for the estimate shown before asking (stills + script in, notes out). */
export const MANAGER_COST_PER_VIDEO = 0.1, MANAGER_COST_CHOICE = 0.05, MANAGER_COST_FIX = 0.15;
/** A plan review is a review of the plan plus a fix; a brief review is one short call. */
export const MANAGER_COST_PLAN = 0.2, MANAGER_COST_BRIEF = 0.05;
/** A fact check reads every plan and video once; each video needing changes then gets a fix. */
export const MANAGER_COST_FACT_CHECK = 0.15, MANAGER_FACT_FIX_MAX = 12;
const LEARNINGS_MAX = 20;

/** The parts of a plan a script fix may change. */
export function scriptTextOf(plan: VideoPlan): ScriptText {
  const pictureOf = (scene: VideoPlan["scenes"][number]): ScenePicture => scene.sceneVideoAssetId ? { kind: "CLIP", assetId: scene.sceneVideoAssetId }
    : scene.sceneImageAssetId && scene.imageStatus === "READY" ? { kind: "AI_IMAGE", prompt: scene.imagePrompt ?? "", assetId: scene.sceneImageAssetId, photoAssetId: scene.photoAssetId }
    : { kind: "PHOTO", photoAssetId: scene.photoAssetId };
  return {
    hookText: plan.hookText, voiceover: plan.voiceover, ctaText: plan.ctaText,
    ...(plan.hookPosition && plan.hookPosition !== "TOP" ? { hookPosition: plan.hookPosition } : {}), ...(plan.hookBand ? { hookBand: true } : {}),
    scenes: plan.scenes.map((scene) => ({
      caption: scene.caption, ...(scene.voiceLine ? { voiceLine: scene.voiceLine } : {}), durationMs: scene.durationMs, motion: scene.motion,
      ...(scene.focusX !== undefined && scene.focusY !== undefined ? { focusX: scene.focusX, focusY: scene.focusY } : {}), picture: pictureOf(scene)
    })),
    ...(plan.adCopy ? { adCopy: { primaryText: plan.adCopy.primaryTexts[0] ?? "", headline: plan.adCopy.headlines[0] ?? "" } } : {})
  };
}

/** Checks script text sent back by the page (the owner may have edited it): same scene count, lengths and durations in range. */
export function normalizeScriptText(value: unknown, sceneCount: number, photoIds?: ReadonlySet<string>): ScriptText {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const text = (item: unknown, max: number) => (typeof item === "string" ? item.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const scenes = Array.isArray(raw.scenes) ? raw.scenes : [];
  if (scenes.length !== sceneCount) throw new DomainError("SCRIPT_FIX_INVALID", "The fixed script must keep the same scenes.");
  const voiceover = text(raw.voiceover, 900);
  if (!voiceover) throw new DomainError("SCRIPT_FIX_INVALID", "The voiceover cannot be empty.");
  const ad = (raw.adCopy && typeof raw.adCopy === "object" ? raw.adCopy : undefined) as Record<string, unknown> | undefined;
  const primaryText = text(ad?.primaryText, 2000), headline = text(ad?.headline, 255);
  const hookPosition = HOOK_POSITIONS.find((position) => position === raw.hookPosition);
  const fraction = (item: unknown) => { const number = Number(item); return Number.isFinite(number) && number >= 0 && number <= 1 ? Math.round(number * 1000) / 1000 : undefined; };
  const photo = (id: unknown) => {
    if (typeof id !== "string" || !id) throw new DomainError("SCRIPT_FIX_INVALID", "Each scene picture needs a product photo.");
    if (photoIds && !photoIds.has(id)) throw new DomainError("VIDEO_PHOTO_MISSING", "Choose each scene's photo from this product's photos.");
    return id;
  };
  const pictureOf = (item: unknown): ScenePicture | undefined => {
    const picture = (item && typeof item === "object" ? item : undefined) as Record<string, unknown> | undefined;
    if (!picture) return undefined;
    if (picture.kind === "PHOTO") return { kind: "PHOTO", photoAssetId: photo(picture.photoAssetId) };
    if (picture.kind === "CLIP" && typeof picture.assetId === "string") return { kind: "CLIP", assetId: picture.assetId };
    if (picture.kind === "AI_IMAGE") {
      const prompt = text(picture.prompt, 1500);
      if (!prompt && typeof picture.assetId !== "string") throw new DomainError("SCRIPT_FIX_INVALID", "A new AI image needs a description.");
      return { kind: "AI_IMAGE", prompt, photoAssetId: photo(picture.photoAssetId), ...(typeof picture.assetId === "string" ? { assetId: picture.assetId } : {}) };
    }
    throw new DomainError("SCRIPT_FIX_INVALID", "A scene picture is not valid.");
  };
  return {
    hookText: text(raw.hookText, 60), voiceover, ctaText: text(raw.ctaText, 40),
    ...(hookPosition && hookPosition !== "TOP" ? { hookPosition } : {}), ...(raw.hookBand === true ? { hookBand: true } : {}),
    scenes: scenes.map((item): ScriptScene => {
      const scene = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const durationMs = Number(scene.durationMs);
      if (!Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 15_000) throw new DomainError("SCRIPT_FIX_INVALID", "Each scene lasts 1 to 15 seconds.");
      const voiceLine = text(scene.voiceLine, 300);
      const motion = VIDEO_PLAN_MOTIONS.find((value) => value === scene.motion);
      const focusX = fraction(scene.focusX), focusY = fraction(scene.focusY);
      const picture = pictureOf(scene.picture);
      return {
        caption: text(scene.caption, 80), ...(voiceLine ? { voiceLine } : {}), durationMs, ...(motion ? { motion } : {}),
        ...(focusX !== undefined && focusY !== undefined && (focusX !== 0.5 || focusY !== 0.5) ? { focusX, focusY } : {}), ...(picture ? { picture } : {})
      };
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
    factChecks?: FactCheckRepository;
    plans?: Readonly<{
      editPlan(videoId: string, plan: unknown): Promise<WinnerVideo>;
      saveAdCopy(videoId: string, adCopy: unknown): Promise<WinnerVideo>;
      makeVideo(batchId: string, videoId: string): Promise<unknown>;
      requestSceneImages(videoId: string, sceneIndexes: readonly number[]): Promise<unknown>;
    }>;
    /** A small JPEG still of a stored image or clip, for Claude to look at. */
    still?: (assetId: string, known?: Readonly<{ storageKey: string; mimeType: string }>) => Promise<Uint8Array>;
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
    return reviews + (await this.d.fixes?.failInterrupted(this.now()) ?? 0) + (await this.failInterruptedBriefReviews()) + (await this.d.factChecks?.failInterrupted(this.now()) ?? 0);
  }

  private fixStore() {
    if (!this.d.fixes || !this.d.plans || !this.d.agent?.fixScript) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "Script fixes are not set up on this server.");
    return this.d.fixes;
  }

  fixesFor(videoIds: readonly string[]) { return this.d.fixes ? this.d.fixes.latestForVideos(videoIds) : Promise.resolve([]); }

  /** Asks Claude (in the worker; paid) to rewrite a reviewed video's script from the review's notes. Nothing changes until the owner approves. */
  async requestFix(videoId: string, requestedBy: string, reasons?: readonly string[]): Promise<ScriptFix> {
    const fixes = this.fixStore();
    const video = await this.d.videos.getVideo(videoId);
    if (video.status === "QUEUED" || video.status === "RENDERING") throw new DomainError("VIDEO_BUSY", "This video is being made. Ask for a fix after it finishes.");
    // A plan not made yet, or a video file not reviewed yet (for example a remake), is reviewed together with its fix;
    // a fix asked by a fact check starts from the fact check's reasons instead.
    if (!reasons?.length && video.outputAssetId && !this.d.frames && !(await this.d.store.notesFor(video.id, video.outputAssetId))) throw new DomainError("SCRIPT_FIX_NO_REVIEW", "Ask the Marketing Manager to review this video first.");
    if (!reasons?.length && !video.outputAssetId && !this.d.agent?.reviewPlan) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "Plan reviews are not set up on this server.");
    const [latest] = await fixes.latestForVideos([videoId]);
    if (latest && (latest.status === "PENDING" || latest.status === "RUNNING")) throw new DomainError("SCRIPT_FIX_BUSY", "Claude is already rewriting this script.");
    const timestamp = this.now();
    if (latest?.status === "PROPOSED") await fixes.save({ ...latest, status: "DISCARDED", updatedAt: timestamp });
    return fixes.create({ id: (this.d.id ?? randomUUID)(), videoId, status: "PENDING", basedOn: video.updatedAt, before: scriptTextOf(video.plan), ...(reasons?.length ? { reasons: [...reasons] } : {}), requestedBy, createdAt: timestamp, updatedAt: timestamp });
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
      const planOnly = !video.outputAssetId;
      const stored = video.outputAssetId ? await this.d.store.notesFor(video.id, video.outputAssetId) : undefined;
      const batch = await this.d.videos.getBatch(video.batchId);
      const product = await this.d.products.getProduct(batch.productId);
      const found = (await this.d.results?.([video.id]).catch(() => ({} as Readonly<Record<string, VideoResults>>)))?.[video.id];
      const before = scriptTextOf(video.plan);
      const still = this.d.still;
      const productFiles = new Map(product.assets.map((asset) => [asset.id, { storageKey: asset.storageKey, mimeType: asset.mimeType }]));
      const look = (assetId: string) => still ? still(assetId, productFiles.get(assetId)).catch(() => undefined) : Promise.resolve(undefined);
      const photos = [];
      for (const asset of product.assets.filter((item) => item.kind === "IMAGE").slice(0, 10)) photos.push({ id: asset.id, ...(asset.label ? { label: asset.label } : {}), ...(await look(asset.id).then((jpeg) => (jpeg ? { jpeg } : {}))) });
      const sceneStills = [];
      for (const scene of before.scenes) {
        const picture = scene.picture;
        sceneStills.push(!picture ? undefined : await look(picture.kind === "PHOTO" ? picture.photoAssetId : picture.kind === "CLIP" ? picture.assetId : picture.assetId ?? picture.photoAssetId));
      }
      const facts = { name: product.name, facts: product.claims.map((claim) => claim.text), ...(product.creativeNotes ? { focus: product.creativeNotes } : {}) };
      const pastResults = await this.learnings(batch.productId, video.id).catch(() => undefined);
      let notes = stored, reviewUsage: ManagerUsage | undefined;
      if (fix.reasons?.length) {
        // From a fact check: its reasons come first; no extra review is paid for.
        notes = stored
          ? { ...stored, mustFix: [...fix.reasons, ...stored.mustFix].slice(0, 8) }
          : { verdict: "MAYBE", score: 5, angle: video.plan.angle ?? "", summary: "This plan or video no longer matches the product's facts or photos.", checks: Object.fromEntries(MANAGER_CHECKS.map((check) => [check, "OK"])) as VideoManagerNotes["checks"], strengths: [], mustFix: [...fix.reasons], shouldFix: [] };
      }
      const resultsView = found?.ads.length ? { ads: found.ads.length, ...(found.lifetime ? { lifetime: found.lifetime } : {}), ...(found.last7Days ? { last7Days: found.last7Days } : {}), ...(found.currency ? { currency: found.currency } : {}) } : undefined;
      if (!notes && !planOnly) {
        // A finished video file with no review yet (a remake): review it first, as "Ask again" would, and keep the notes for it.
        if (!this.d.frames) throw new DomainError("SCRIPT_FIX_NO_REVIEW", "Ask the Marketing Manager to review this video first.");
        const reviewed = await agent.reviewVideo({ product: facts, plan: video.plan, ...(video.durationMs ? { durationMs: video.durationMs } : {}), ...(resultsView ? { results: resultsView } : {}), frames: await this.d.frames(video) });
        notes = reviewed.notes; reviewUsage = reviewed.usage;
        await this.d.store.saveNotes(video.id, video.outputAssetId!, reviewed.notes, agent.model, this.now());
        await fixes.save({ ...fix, notes, usage: reviewed.usage, updatedAt: this.now() });
      }
      if (!notes) {
        if (!agent.reviewPlan) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "Plan reviews are not set up on this server.");
        const reviewed = await agent.reviewPlan({ product: facts, plan: video.plan, targetDurationMs: batch.targetDurationMs, before, photos, sceneStills, ...(pastResults ? { pastResults } : {}) });
        notes = reviewed.notes; reviewUsage = reviewed.usage;
        // The review is kept even if the rewrite then fails: it is paid for.
        await fixes.save({ ...fix, notes, usage: reviewed.usage, updatedAt: this.now() });
      }
      const written = await agent.fixScript({
        product: facts, plan: video.plan, targetDurationMs: batch.targetDurationMs, notes, before, photos, sceneStills, ...(pastResults ? { pastResults } : {}),
        ...(found?.ads.length ? { results: { ads: found.ads.length, ...(found.lifetime ? { lifetime: found.lifetime } : {}), ...(found.currency ? { currency: found.currency } : {}) } } : {})
      });
      await fixes.save({ ...fix, status: "PROPOSED", ...(planOnly || reviewUsage || fix.reasons?.length ? { notes } : {}), after: written.after, changes: written.changes, byHand: written.byHand, usage: addUsage(reviewUsage, written.usage), updatedAt: this.now() });
    } catch (error) {
      const latest = await fixes.get(fix.id).catch(() => fix);
      await fixes.save({ ...latest, status: "FAILED", error: message(error), updatedAt: this.now() });
    }
    return true;
  }

  /**
   * The owner's approval: puts the (possibly edited) script, pictures and hook look into the plan, and remakes the video
   * when asked. Scenes given a new AI image get it made first (paid, as when asked by hand); the remake then waits for them.
   */
  async applyFix(fixId: string, value: unknown, remake: boolean): Promise<ScriptFix> {
    const fixes = this.fixStore(), plans = this.d.plans!;
    const fix = await fixes.get(fixId);
    if (fix.status !== "PROPOSED") throw new DomainError("SCRIPT_FIX_NOT_READY", "This fix is not waiting for approval.");
    const video = await this.d.videos.getVideo(fix.videoId);
    if (video.updatedAt !== fix.basedOn) throw new DomainError("SCRIPT_FIX_OUTDATED", "The plan was changed after this fix was written. Ask for a new fix.");
    const batch = await this.d.videos.getBatch(video.batchId);
    const product = await this.d.products.getProduct(batch.productId);
    // The product's photos, plus any a scene already uses (a photo later removed from the product may stay where it is).
    const photoIds = new Set([...product.assets.filter((asset) => asset.kind === "IMAGE").map((asset) => asset.id), ...video.plan.scenes.map((scene) => scene.photoAssetId)]);
    const after = normalizeScriptText(value ?? fix.after, video.plan.scenes.length, photoIds);
    const newImages: number[] = [];
    const scenes = video.plan.scenes.map((scene, index) => {
      const changed = after.scenes[index]!;
      const { voiceLine: _line, focusX: _x, focusY: _y, ...kept } = scene;
      void _line; void _x; void _y;
      let next: Record<string, unknown> = {
        ...kept, caption: changed.caption, durationMs: changed.durationMs, ...(changed.motion ? { motion: changed.motion } : {}),
        ...(changed.voiceLine ? { voiceLine: changed.voiceLine } : {}),
        ...(changed.focusX !== undefined && changed.focusY !== undefined ? { focusX: changed.focusX, focusY: changed.focusY } : {})
      };
      const picture = changed.picture;
      const withoutMedia = () => { const { sceneImageAssetId: _i, imageStatus: _s, imageError: _e, sceneVideoAssetId: _v, videoStartMs: _vs, videoDurationMs: _vd, ...rest } = next; void _i; void _s; void _e; void _v; void _vs; void _vd; return rest; };
      if (picture?.kind === "PHOTO" && (scene.sceneImageAssetId || scene.sceneVideoAssetId || picture.photoAssetId !== scene.photoAssetId)) next = { ...withoutMedia(), photoAssetId: picture.photoAssetId };
      else if (picture?.kind === "AI_IMAGE" && picture.assetId !== scene.sceneImageAssetId) {
        next = { ...withoutMedia(), photoAssetId: picture.photoAssetId, imagePrompt: picture.prompt };
        newImages.push(index);
      }
      return next;
    });
    const { hookPosition: _p, hookBand: _b, ...planRest } = video.plan;
    void _p; void _b;
    const plan = {
      ...planRest, hookText: after.hookText, voiceover: after.voiceover, ctaText: after.ctaText, scenes,
      ...(after.hookPosition ? { hookPosition: after.hookPosition } : {}), ...(after.hookBand ? { hookBand: true } : {})
    };
    await plans.editPlan(video.id, plan);
    if (after.adCopy) {
      const old = video.plan.adCopy;
      await plans.saveAdCopy(video.id, { primaryTexts: [after.adCopy.primaryText], headlines: [after.adCopy.headline], description: old?.description ?? "", callToAction: old?.callToAction ?? "SHOP_NOW" });
    }
    if (newImages.length) await plans.requestSceneImages(video.id, newImages);
    const applied = await fixes.save({ ...fix, status: "APPLIED", after, ...(remake && newImages.length ? { remakeWhenReady: true } : {}), updatedAt: this.now() });
    if (remake && !newImages.length) await plans.makeVideo(video.batchId, video.id);
    return applied;
  }

  /** Remakes videos whose approved fix was waiting for new AI images, once they are made; a failed image stops it for a hand fix. */
  async remakeWhenImagesReady(): Promise<number> {
    const fixes = this.d.fixes, plans = this.d.plans;
    if (!fixes || !plans) return 0;
    let started = 0;
    for (const fix of await fixes.waitingRemakes()) {
      const video = await this.d.videos.getVideo(fix.videoId).catch(() => undefined);
      if (video?.plan.scenes.some((scene) => scene.imageStatus === "GENERATING")) continue;
      const failed = video?.plan.scenes.some((scene) => scene.imageStatus === "FAILED");
      if (video && !failed && (video.status === "PLANNED" || video.status === "FAILED")) {
        try { await plans.makeVideo(video.batchId, video.id); started++; await fixes.save({ ...fix, remakeWhenReady: false, updatedAt: this.now() }); }
        catch (error) { await fixes.save({ ...fix, remakeWhenReady: false, error: `The remake could not start: ${message(error)}`, updatedAt: this.now() }); }
      } else {
        await fixes.save({ ...fix, remakeWhenReady: false, ...(failed ? { error: "A new AI image failed, so the video was not remade. Open the plan, fix that scene, then click Make video." } : {}), updatedAt: this.now() });
      }
    }
    return started;
  }

  /** A set's plan reviews for the page: what asking would cover, and the latest fix (with its review) per plan. */
  async planReviewState(batchId: string) {
    const videos = await this.d.videos.listVideos(batchId);
    return { configured: Boolean(this.d.agent?.reviewPlan && this.d.fixes && this.d.plans), ...(await this.planReviewEstimate(batchId)), fixes: await this.fixesFor(videos.map((video) => video.id)) };
  }

  /** Plans in a set not made into videos yet, and what reviewing them would cost. */
  async planReviewEstimate(batchId: string) {
    const plans = await this.reviewablePlans(batchId);
    return { plans: plans.length, costUsd: Math.round(plans.length * MANAGER_COST_PLAN * 100) / 100 };
  }

  private async reviewablePlans(batchId: string) {
    const videos = (await this.d.videos.listVideos(batchId)).filter((video) => !video.outputAssetId && video.status !== "QUEUED" && video.status !== "RENDERING");
    const latest = new Map((await this.fixesFor(videos.map((video) => video.id))).map((fix) => [fix.videoId, fix]));
    // A plan already waiting for (or holding) a suggestion made from its current version is skipped.
    return videos.filter((video) => { const fix = latest.get(video.id); return !fix || !(fix.status === "PENDING" || fix.status === "RUNNING" || (fix.status === "PROPOSED" && fix.basedOn === video.updatedAt)); });
  }

  /** Asks the Marketing Manager (in the worker; paid) to review every written plan in a set before its video is made, each with a suggested fix. */
  async requestPlanReviews(batchId: string, requestedBy: string): Promise<Readonly<{ requested: number; costUsd: number }>> {
    this.fixStore();
    if (!this.d.agent?.reviewPlan) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "Plan reviews are not set up on this server.");
    const plans = await this.reviewablePlans(batchId);
    if (!plans.length) throw new DomainError("PLAN_REVIEW_NOTHING", "Every plan here is made, being made or already has a suggestion.");
    for (const plan of plans) await this.requestFix(plan.id, requestedBy);
    return { requested: plans.length, costUsd: Math.round(plans.length * MANAGER_COST_PLAN * 100) / 100 };
  }

  /**
   * What this product's earlier videos did, for new briefs, plans and reviews to learn from: real Meta results and the
   * Marketing Manager's notes per angle and hook. Undefined when there is nothing yet.
   */
  async learnings(productId: string, exceptVideoId?: string): Promise<ProductLearnings | undefined> {
    const videos = (await this.productVideos(productId)).filter((video) => video.outputAssetId && video.id !== exceptVideoId);
    if (!videos.length) return undefined;
    const results = (await this.d.results?.(videos.map((video) => video.id)).catch(() => ({} as Readonly<Record<string, VideoResults>>))) ?? {};
    const rows = [];
    for (const video of videos) {
      const found = results[video.id], metrics = found?.lifetime;
      const notes = await this.d.store.notesFor(video.id, video.outputAssetId!);
      if (!metrics && !notes) continue;
      const plan = video.plan, round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
      rows.push({
        title: plan.title.slice(0, 120), ...(plan.angle ? { angle: plan.angle.slice(0, 120) } : {}), ...(plan.format ? { format: plan.format } : {}), ...(plan.hookType ? { hookType: plan.hookType } : {}),
        onScreenHook: plan.hookText.slice(0, 120), firstSpokenWords: plan.voiceover.split(/\s+/).slice(0, 14).join(" "),
        ...(metrics ? { results: { spend: round(metrics.spend), purchases: metrics.purchases, ...(metrics.roas !== undefined ? { roas: round(metrics.roas) } : {}), ...(metrics.hookRate !== undefined ? { hookRate: round(metrics.hookRate, 3) } : {}), ...(metrics.holdRate !== undefined ? { holdRate: round(metrics.holdRate, 3) } : {}), ...(metrics.linkCtr !== undefined ? { linkCtr: round(metrics.linkCtr, 4) } : {}), ...(found?.currency ? { currency: found.currency } : {}) } } : {}),
        ...(notes ? { managerNotes: { verdict: notes.verdict, score: notes.score, angle: notes.angle, mustFix: notes.mustFix.slice(0, 2), strengths: notes.strengths.slice(0, 2) } } : {})
      });
    }
    if (!rows.length) return undefined;
    rows.sort((a, b) => (b.results?.spend ?? -1) - (a.results?.spend ?? -1));
    return { videos: rows.slice(0, LEARNINGS_MAX), note: "This product's earlier videos with real Meta results (lifetime) and/or the Marketing Manager's notes, most spend first." };
  }

  /** Asks the Marketing Manager (in the worker; paid) to comment on a brief's angles and hooks before the owner keeps angles. */
  async requestBriefReview(batchId: string, requestedBy: string): Promise<BriefReview> {
    if (!this.d.agent?.reviewBrief) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "Brief reviews are not set up on this server.");
    const batch = await this.d.videos.getBatch(batchId);
    if (batch.status !== "BRIEF_READY") throw new DomainError("CREATIVE_BRIEF_NOT_READY", "This brief is not waiting for approval.");
    const old = batch.providerMetadata.briefReview as BriefReview | undefined;
    if (old?.status === "PENDING" || old?.status === "RUNNING") throw new DomainError("BRIEF_REVIEW_BUSY", "The Marketing Manager is already reviewing this brief.");
    const timestamp = this.now();
    const review: BriefReview = { status: "PENDING", requestedBy, requestedAt: timestamp, updatedAt: timestamp };
    await this.d.videos.updateBatch({ ...batch, providerMetadata: { ...batch.providerMetadata, briefReview: review }, updatedAt: timestamp });
    return review;
  }

  /** Saves a brief review onto the batch as it is now (the owner may have kept angles meanwhile). */
  private async saveBriefReview(batchId: string, review: BriefReview) {
    const batch = await this.d.videos.getBatch(batchId);
    await this.d.videos.updateBatch({ ...batch, providerMetadata: { ...batch.providerMetadata, briefReview: review } });
  }

  /** Runs the oldest waiting brief review; false when none waits. A failure is recorded, never repeated by itself. */
  async runNextBriefReview(): Promise<boolean> {
    const agent = this.d.agent;
    const waiting = (await this.d.videos.listBatches()).filter((batch) => (batch.providerMetadata.briefReview as BriefReview | undefined)?.status === "PENDING")
      .sort((a, b) => String((a.providerMetadata.briefReview as BriefReview).requestedAt).localeCompare(String((b.providerMetadata.briefReview as BriefReview).requestedAt)))[0];
    if (!waiting) return false;
    const asked = waiting.providerMetadata.briefReview as BriefReview;
    await this.saveBriefReview(waiting.id, { ...asked, status: "RUNNING", updatedAt: this.now() });
    try {
      if (!agent?.reviewBrief) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "Brief reviews are not set up on this server.");
      const brief = waiting.providerMetadata.brief as CreativeBrief | undefined;
      if (!brief) throw new DomainError("CREATIVE_BRIEF_INVALID", "This set has no brief to review.");
      const product = await this.d.products.getProduct(waiting.productId);
      const pastResults = await this.learnings(waiting.productId).catch(() => undefined);
      const answer = await agent.reviewBrief({
        product: { name: product.name, facts: product.claims.map((claim) => claim.text), ...(product.creativeNotes ? { focus: product.creativeNotes } : {}) },
        brief, videoCount: waiting.requestedCount, targetSeconds: waiting.targetDurationMs / 1000, ...(pastResults ? { pastResults } : {})
      });
      await this.saveBriefReview(waiting.id, { ...asked, status: "READY", summary: answer.summary, angles: answer.angles, missing: answer.missing, usage: answer.usage, updatedAt: this.now() });
    } catch (error) {
      await this.saveBriefReview(waiting.id, { ...asked, status: "FAILED", error: message(error).slice(0, 500), updatedAt: this.now() });
    }
    return true;
  }

  /** Brief reviews cut off by a restart become FAILED (never repeated: they are paid calls). */
  private async failInterruptedBriefReviews() {
    let count = 0;
    for (const batch of await this.d.videos.listBatches()) {
      const review = batch.providerMetadata.briefReview as BriefReview | undefined;
      if (review?.status !== "RUNNING") continue;
      await this.saveBriefReview(batch.id, { ...review, status: "FAILED", error: "The server restarted during this review. Ask again.", updatedAt: this.now() });
      count++;
    }
    return count;
  }

  /** The latest fact check of a product, for the page. */
  latestFactCheck(productId: string) { return this.d.factChecks ? this.d.factChecks.latestForProduct(productId) : Promise.resolve(undefined); }

  /** The plans and videos a fact check reads: all of the product's, newest first, except ones being made. */
  private async factCheckVideos(productId: string) {
    return (await this.productVideos(productId)).filter((video) => video.status !== "QUEUED" && video.status !== "RENDERING")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MANAGER_MAX_VIDEOS);
  }

  /**
   * Asks the Marketing Manager (in the worker; paid) to check every plan and video of a product against its facts and
   * photos, for example after the owner corrected the description. Each one that no longer matches gets a fix to approve.
   */
  async requestFactCheck(productId: string, requestedBy: string): Promise<FactCheck> {
    const checks = this.d.factChecks;
    if (!checks || !this.d.agent?.checkFacts || !this.d.fixes || !this.d.plans) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "Fact checks are not set up on this server.");
    await this.d.products.getProduct(productId);
    const latest = await checks.latestForProduct(productId);
    if (latest && (latest.status === "PENDING" || latest.status === "RUNNING")) throw new DomainError("FACT_CHECK_BUSY", "The Marketing Manager is already checking this product.");
    const videos = await this.factCheckVideos(productId);
    if (!videos.length) throw new DomainError("FACT_CHECK_NOTHING", "This product has no plans or videos to check.");
    const timestamp = this.now();
    return checks.create({ id: (this.d.id ?? randomUUID)(), productId, status: "PENDING", videoIds: videos.map((video) => video.id), requestedBy, createdAt: timestamp, updatedAt: timestamp });
  }

  /** Runs the oldest waiting fact check, then asks a fix for each video with problems; false when none waits. Never repeated. */
  async runNextFactCheck(): Promise<boolean> {
    const checks = this.d.factChecks;
    if (!checks) return false;
    const check = await checks.claimNext(this.now());
    if (!check) return false;
    try {
      const agent = this.d.agent;
      if (!agent?.checkFacts) throw new DomainError("MARKETING_MANAGER_NOT_CONFIGURED", "Fact checks are not set up on this server.");
      const product = await this.d.products.getProduct(check.productId);
      const videos = (await Promise.all(check.videoIds.map((id) => this.d.videos.getVideo(id).catch(() => undefined)))).filter((video): video is WinnerVideo => Boolean(video));
      if (!videos.length) throw new DomainError("FACT_CHECK_NOTHING", "This product has no plans or videos to check.");
      const photos = [];
      for (const asset of product.assets.filter((item) => item.kind === "IMAGE").slice(0, 4)) {
        const jpeg = this.d.still ? await this.d.still(asset.id, { storageKey: asset.storageKey, mimeType: asset.mimeType }).catch(() => undefined) : undefined;
        if (jpeg) photos.push({ ...(asset.label ? { label: asset.label } : {}), jpeg });
      }
      const answer = await agent.checkFacts({
        product: { name: product.name, description: product.description, facts: product.claims.map((claim) => claim.text) }, photos,
        videos: videos.map((video) => ({ videoId: video.id, plan: video.plan, made: Boolean(video.outputAssetId) }))
      });
      // The check is paid for: keep it before asking the fixes.
      const found = answer.videos.slice(0, MANAGER_FACT_FIX_MAX);
      const result: Array<{ videoId: string; problems: readonly string[]; fixId?: string; skipped?: string }> = [];
      for (const item of found) {
        try { const fix = await this.requestFix(item.videoId, check.requestedBy, item.problems); result.push({ ...item, fixId: fix.id }); }
        catch (error) { result.push({ ...item, skipped: message(error) }); }
      }
      for (const item of answer.videos.slice(MANAGER_FACT_FIX_MAX)) result.push({ ...item, skipped: `Only ${MANAGER_FACT_FIX_MAX} fixes are asked at once: check again after these.` });
      await checks.save({ ...check, status: "READY", result: { summary: answer.summary, videos: result }, usage: answer.usage, updatedAt: this.now() });
    } catch (error) {
      await checks.save({ ...check, status: "FAILED", error: message(error), updatedAt: this.now() });
    }
    return true;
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
