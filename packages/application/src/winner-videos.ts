import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import { extname, join } from "node:path";
import { DomainError, HOOK_TYPES, planRenderFiles, recipeToRenderInput, SERVER_RENDER_WORKER_ID, META_CTA_BUTTONS, MUSIC_MOODS, REVIEW_CHECKS, sceneImagePrompt, HOOK_POSITIONS, VIDEO_CAPTION_STYLES, VIDEO_FORMATS, VIDEO_PLAN_MOTIONS, VIDEO_PLAN_STYLES, VIDEO_TRANSITIONS, VOICE_NAMES } from "@koolezt/domain";
import type { AdRenderPlace, BriefReview, ProductLearnings, GeneratedAsset, PlanRenderFile, PlanRenderJob, PlanRenderJobStore, PlanRenderRecipe, PlanRenderRecipeScene, RecipeRenderInput, CreativeBrief, CreativeDnaTranscriber, MetaAdCopy, CreativeDnaRepository, CreativeProvider, FactoryRepository, SceneImageProvider, StorageProvider, VideoPlan, VideoPlanInput, VideoPlanScene, VideoPlanStyle, VoiceProvider, WinnerJob, WinnerJobRepository, WinnerVideo, WinnerVideoBatch, WinnerVideoRepository } from "@koolezt/domain";

/** The renderer the service needs; implemented by PlanVideoRenderer in @koolezt/media. */
export interface VideoRenderer {
  probe(path: string): Promise<Readonly<{ width?: number; height?: number; durationMs?: number }>>;
  render(input: RecipeRenderInput): Promise<Readonly<{ bytes: Uint8Array; durationMs: number }>>;
  /** Joins audio files one after another with a short pause between them; returns the joined file's path. */
  joinAudio?(paths: readonly string[], outputPath: string): Promise<string>;
}

export type JobOutcome = Readonly<{ status: "COMPLETED" | "FAILED" | "PENDING"; lastError?: string; nextAttemptAt?: string }>;

const MAX_PHOTOS = 12;
const MAX_RENDER_ATTEMPTS = 4;
/** Tries the server makes at one prepared render (as the backup for the PC), counted on the render job itself. */
const MAX_SERVER_RENDER_ATTEMPTS = 3;
/** How often a queued video checks on a render the PC holds or may take. */
const RENDER_POLL_MS = 15_000;
/** The server's lease on a render it runs itself: longer than the renderer's own 10-minute limit. */
const SERVER_RENDER_LEASE_MS = 30 * 60_000;
const fileOf = (asset: GeneratedAsset, extension: string): PlanRenderFile => ({ storageKey: asset.storageKey, sha256: asset.sha256, extension, byteSize: asset.byteSize });
const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const spokenWords = (value: string) => value.toLowerCase().replace(/[’']/g, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  .map((word) => NUMBER_WORDS.includes(word) ? String(NUMBER_WORDS.indexOf(word)) : word);

/**
 * Text-to-speech models sometimes stop early and skip the last sentence (often the call to action). Compares the script
 * with what was actually heard and returns the trailing sentences that are missing, or nothing when the ending is there.
 */
export function missingVoiceEnding(script: string, heard: string): string | undefined {
  const sentences = (script.match(/[^.!?]+[.!?]*/g) ?? []).map((sentence) => sentence.trim()).filter((sentence) => spokenWords(sentence).length);
  const transcript = spokenWords(heard);
  if (sentences.length < 2 || !transcript.length) return undefined;
  const missing: string[] = [];
  let end = transcript.length;
  for (let index = sentences.length - 1; index > 0; index--) {
    const words = spokenWords(sentences[index]!);
    // The sentence should be among the last words heard (a little slack for words the transcript writes differently).
    const tail = new Set(transcript.slice(Math.max(0, end - words.length - 3), end));
    if (words.filter((word) => tail.has(word)).length / words.length >= 0.5) break;
    missing.unshift(sentences[index]!);
  }
  return missing.length ? missing.join(" ") : undefined;
}
const SCENE_IMAGE_CONCURRENCY = 4;
/** The scene without its AI image state (status, error, and the image itself). */
const plainScene = (scene: VideoPlanScene): VideoPlanScene => {
  const { sceneImageAssetId: _a, imageStatus: _s, imageError: _e, ...rest } = scene;
  void _a; void _s; void _e;
  return rest;
};
const generating = (video: WinnerVideo) => video.plan.scenes.some((scene) => scene.imageStatus === "GENERATING");
type Raw = Record<string, unknown>;
const text = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
const words = (value: string, max: number) => value.split(" ").filter(Boolean).slice(0, max).join(" ");
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | undefined => list.includes(value as T) ? value as T : undefined;
const asRaw = (value: unknown): Raw => (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Raw;
const MAX_SCENES = 7;
const MIN_SCENE_MS = 1000;

/** Optional creative fields of a scene (shot, spoken line, transition, prompts), shared by model output and owner edits. */
function sceneExtras(scene: Raw): Partial<VideoPlanScene> {
  const imagePrompt = text(scene.imagePrompt, 1500);
  const videoPrompt = text(scene.videoPrompt, 1500);
  const shotType = text(scene.shotType, 60);
  const voiceLine = text(scene.voiceLine, 300);
  const transition = oneOf(VIDEO_TRANSITIONS, scene.transition);
  // A focus point needs both coordinates inside the image; the middle (0.5, 0.5) is the default, so it is not stored.
  const fraction = (item: unknown) => { const number = typeof item === "number" || typeof item === "string" ? Number(item) : Number.NaN; return Number.isFinite(number) && number >= 0 && number <= 1 ? Math.round(number * 1000) / 1000 : undefined; };
  const focusX = fraction(scene.focusX);
  const focusY = fraction(scene.focusY);
  const focus = focusX !== undefined && focusY !== undefined && (focusX !== 0.5 || focusY !== 0.5) ? { focusX, focusY } : {};
  return { ...(imagePrompt ? { imagePrompt } : {}), ...(videoPrompt ? { videoPrompt } : {}), ...(shotType ? { shotType } : {}), ...(voiceLine ? { voiceLine } : {}), ...(transition ? { transition } : {}), ...focus, ...(scene.punch === true ? { punch: true } : {}) };
}

/**
 * One ad copy per video, the one its ad post carries: a Page post has a single text and headline, and Ads Manager's
 * "Use existing post" cannot add text options. Copy written before keeps only its first version.
 * Keeps Meta's length limits: primary text 600 characters here (Meta truncates after ~125 on screen), headline 40, description 30.
 */
export function canonicalizeAdCopy(value: unknown): MetaAdCopy | undefined {
  const raw = asRaw(value);
  const lines = (item: unknown, max: number) => typeof item === "string" ? item.replace(/\r/g, "").replace(/\\n/g, "\n").split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, max) : "";
  const primaryTexts = (Array.isArray(raw.primaryTexts) ? raw.primaryTexts : []).map((item) => lines(item, 600)).filter(Boolean).slice(0, 1);
  const headlines = (Array.isArray(raw.headlines) ? raw.headlines : []).map((item) => text(item, 40)).filter(Boolean).slice(0, 1);
  if (!primaryTexts.length || !headlines.length) return undefined;
  return { primaryTexts, headlines, description: text(raw.description, 30), callToAction: oneOf(META_CTA_BUTTONS, raw.callToAction) ?? "SHOP_NOW" };
}

/** Optional creative fields of a plan (format, angle, hook type, caption style, music, voice, review, ad copy). */
function planExtras(raw: Raw): Partial<VideoPlan> {
  const angle = text(raw.angle, 120);
  const format = oneOf(VIDEO_FORMATS, raw.format);
  const hookType = oneOf(HOOK_TYPES, raw.hookType);
  const captionStyle = oneOf(VIDEO_CAPTION_STYLES, raw.captionStyle);
  const hookPosition = oneOf(HOOK_POSITIONS, raw.hookPosition);
  const musicMood = oneOf(MUSIC_MOODS, raw.musicMood);
  const voice = oneOf(VOICE_NAMES, typeof raw.voice === "string" ? raw.voice.toLowerCase() : raw.voice);
  const voiceStyle = text(raw.voiceStyle, 200);
  const review = asRaw(raw.review);
  const checkValues = asRaw(review.checks);
  const checks = Object.fromEntries(REVIEW_CHECKS.flatMap((check) => {
    const value = text(checkValues[check], 20).toUpperCase();
    return ["STRONG", "OK", "WEAK", "VERIFIED", "FIXED"].includes(value) ? [[check, value]] : [];
  }));
  const changed = text(review.changed, 300);
  const watchOut = text(review.watchOut, 300);
  const adCopy = canonicalizeAdCopy(raw.adCopy);
  return {
    ...(angle ? { angle } : {}), ...(format ? { format } : {}), ...(hookType ? { hookType } : {}), ...(captionStyle ? { captionStyle } : {}),
    ...(hookPosition && hookPosition !== "TOP" ? { hookPosition } : {}), ...(raw.hookBand === true ? { hookBand: true } : {}),
    ...(musicMood ? { musicMood } : {}), ...(voice ? { voice } : {}), ...(voiceStyle ? { voiceStyle } : {}),
    ...(Object.keys(checks).length || changed || watchOut ? { review: { checks, changed, watchOut } } : {}),
    ...(adCopy ? { adCopy } : {})
  };
}

/**
 * The product photos are different mockups, so a video should show as many of them as it can. Claude's choice is kept
 * unless it overuses a photo (more than its fair share: once each when there are enough photos) or repeats the previous
 * scene's photo; such a scene gets the least-used other photo instead.
 */
export function spreadScenePhotos(chosen: readonly string[], photoAssetIds: readonly string[]): string[] {
  const available = [...new Set(photoAssetIds)];
  if (available.length < 2) return [...chosen];
  const limit = Math.ceil(chosen.length / available.length);
  const used = new Map<string, number>();
  const result: string[] = [];
  for (const photo of chosen) {
    const previous = result.at(-1);
    const keep = (used.get(photo) ?? 0) < limit && photo !== previous;
    // Ties go to a photo that no later scene asked for, so later choices can stay as Claude made them.
    const later = chosen.slice(result.length + 1);
    const cost = (candidate: string) => (used.get(candidate) ?? 0) * 100 + later.filter((item) => item === candidate).length;
    const next = keep ? photo : available.filter((candidate) => candidate !== previous)
      .reduce((best, candidate) => cost(candidate) < cost(best) ? candidate : best);
    used.set(next, (used.get(next) ?? 0) + 1);
    result.push(next);
  }
  return result;
}

/** Turns the model's script into something the renderer can always build; photo numbers outside the list are dropped. */
export function canonicalizeVideoPlan(value: unknown, photoAssetIds: readonly string[], targetDurationMs: number, style: VideoPlanStyle = "PHOTO_MOTION"): VideoPlan | undefined {
  const raw = asRaw(value);
  const picked = (Array.isArray(raw.scenes) ? raw.scenes : []).flatMap((item) => {
    const scene = asRaw(item);
    const photo = Number(scene.photo);
    // A shot without a usable photo number falls back to the main photo; AI scene images replace it later anyway.
    const photoAssetId = (Number.isInteger(photo) ? photoAssetIds[photo - 1] : undefined) ?? photoAssetIds[0];
    if (!photoAssetId) return [];
    const motion = oneOf(VIDEO_PLAN_MOTIONS, scene.motion) ?? "ZOOM_IN";
    const seconds = Number(scene.seconds);
    return [{ photoAssetId, motion, caption: words(text(scene.caption, 80), 9), durationMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 3000, ...sceneExtras(scene) }];
  }).slice(0, MAX_SCENES);
  const spread = spreadScenePhotos(picked.map((scene) => scene.photoAssetId), photoAssetIds);
  const scenes = picked.map((scene, index) => ({ ...scene, photoAssetId: spread[index]! }));
  const voiceover = text(raw.voiceover, 900) || text(scenes.map((scene) => scene.voiceLine ?? "").join(" "), 900);
  if (scenes.length < 2 || !voiceover) return undefined;
  const planned = scenes.reduce((sum, scene) => sum + scene.durationMs, 0);
  const scaled = scenes.map((scene) => ({ ...scene, durationMs: Math.max(MIN_SCENE_MS, Math.round((scene.durationMs / planned) * targetDurationMs)) }));
  // Rounding leftovers go to the last scene so the lengths add up to the target exactly.
  const rest = targetDurationMs - scaled.slice(0, -1).reduce((sum, scene) => sum + scene.durationMs, 0);
  if (rest >= MIN_SCENE_MS) scaled[scaled.length - 1] = { ...scaled[scaled.length - 1]!, durationMs: rest };
  return {
    title: text(raw.title, 120) || "New video", keepsFromWinner: text(raw.keepsFromWinner, 300), changes: text(raw.changes, 300),
    hookText: words(text(raw.hookText, 60), 8), voiceover, scenes: scaled, ctaText: words(text(raw.ctaText, 40), 6), style, ...planExtras(raw)
  };
}

/** Validates a plan edited by the owner. Core fields are required; creative fields are kept when valid. */
export function normalizeEditedPlan(value: unknown): VideoPlan {
  const raw = asRaw(value);
  const scenes = (Array.isArray(raw.scenes) ? raw.scenes : []).map((item) => {
    const scene = asRaw(item);
    const motion = oneOf(VIDEO_PLAN_MOTIONS, scene.motion);
    const durationMs = Number(scene.durationMs);
    if (typeof scene.photoAssetId !== "string" || !motion || !Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 15_000) throw new DomainError("VIDEO_PLAN_INVALID", "Each scene needs a photo, a motion and a length between 1 and 15 seconds.");
    const sceneImageAssetId = typeof scene.sceneImageAssetId === "string" ? scene.sceneImageAssetId : undefined;
    const sceneVideoAssetId = typeof scene.sceneVideoAssetId === "string" ? scene.sceneVideoAssetId : undefined;
    const videoDurationMs = Number(scene.videoDurationMs);
    const videoStartMs = Math.max(0, Math.min(Number.isFinite(videoDurationMs) ? videoDurationMs : 600_000, Math.round(Number(scene.videoStartMs) || 0)));
    return {
      photoAssetId: scene.photoAssetId, motion, caption: text(scene.caption, 80), durationMs, ...sceneExtras(scene), ...(sceneImageAssetId ? { sceneImageAssetId } : {}),
      ...(sceneVideoAssetId ? { sceneVideoAssetId, videoStartMs, ...(Number.isFinite(videoDurationMs) && videoDurationMs > 0 ? { videoDurationMs: Math.round(videoDurationMs) } : {}) } : {})
    };
  });
  const title = text(raw.title, 120);
  const voiceover = text(raw.voiceover, 900);
  if (!title || !voiceover) throw new DomainError("VIDEO_PLAN_INVALID", "A plan needs a title and a voiceover.");
  if (scenes.length < 2 || scenes.length > 8) throw new DomainError("VIDEO_PLAN_INVALID", "A plan needs 2 to 8 scenes.");
  const style = oneOf(VIDEO_PLAN_STYLES, raw.style) ?? "PHOTO_MOTION";
  return { title, keepsFromWinner: text(raw.keepsFromWinner, 300), changes: text(raw.changes, 300), hookText: text(raw.hookText, 60), voiceover, scenes, ctaText: text(raw.ctaText, 40), style, ...planExtras(raw) };
}

/** Keeps only well-formed parts of the director's brief. */
export function canonicalizeCreativeBrief(value: unknown): CreativeBrief | undefined {
  const raw = asRaw(value);
  const angles = (Array.isArray(raw.angles) ? raw.angles : []).flatMap((item, index) => {
    const angle = asRaw(item);
    const name = text(angle.name, 80);
    return name ? [{ id: text(angle.id, 20) || `a${index + 1}`, name, insight: text(angle.insight, 400), whyItCouldWork: text(angle.whyItCouldWork, 400) }] : [];
  }).slice(0, 8);
  // Ids must be unique because the owner picks angles by id.
  const unique = angles.map((angle, index) => angles.findIndex((other) => other.id === angle.id) === index ? angle : { ...angle, id: `a${index + 1}` });
  const hooks = (Array.isArray(raw.hooks) ? raw.hooks : []).flatMap((item) => {
    const hook = asRaw(item);
    const type = oneOf(HOOK_TYPES, hook.type);
    const line = text(hook.text, 120);
    return type && line ? [{ type, text: line }] : [];
  }).slice(0, 16);
  if (!unique.length) return undefined;
  return { audience: text(raw.audience, 600), buyerInsights: (Array.isArray(raw.buyerInsights) ? raw.buyerInsights : []).map((item) => text(item, 300)).filter(Boolean).slice(0, 8), angles: unique, hooks, directorNotes: text(raw.directorNotes, 800) };
}

const batchStyle = (batch: WinnerVideoBatch): VideoPlanStyle => VIDEO_PLAN_STYLES.includes(batch.providerMetadata.style as VideoPlanStyle) ? batch.providerMetadata.style as VideoPlanStyle : "PHOTO_MOTION";

export class WinnerVideoService {
  constructor(private readonly d: Readonly<{
    repository: FactoryRepository; dna: CreativeDnaRepository; videos: WinnerVideoRepository; jobs: WinnerJobRepository;
    provider: CreativeProvider; voice: VoiceProvider; storage: StorageProvider; renderer: VideoRenderer; sceneImages?: SceneImageProvider;
    /** Optional: listens to each voiceover so a sentence the voice model skipped at the end can be added back. */
    transcriber?: CreativeDnaTranscriber;
    /** Folder with one subfolder per music mood (upbeat, warm, emotional, calm) holding licensed tracks; videos have no music without it. */
    musicRoot?: string;
    voiceProfileId?: string; maxLoadAverage?: number; loadAverage?: () => number; now?: () => Date; id?: () => string;
    /**
     * Render jobs for a PC render worker. Without it every video is rendered here, right after its voiceover is made.
     * With it, a prepared video waits for the PC; the server renders it instead when no PC is online, when the PC has not
     * taken it within pcWaitMs, or when the PC failed it.
     */
    planRenders?: PlanRenderJobStore; desktopWorkerOnline?: () => Promise<boolean>; pcWaitMs?: number;
    /** The owner's choice: SERVER renders here at once (the PC is not given ad videos); PC waits for the PC as above. */
    adRenderPlace?: () => Promise<AdRenderPlace>;
    /** What this product's earlier videos did (MarketingManagerService.learnings), for briefs and scripts to learn from. */
    learnings?: (productId: string) => Promise<ProductLearnings | undefined>;
  }>) {}

  private now() { return (this.d.now ?? (() => new Date()))().toISOString(); }
  private id() { return (this.d.id ?? randomUUID)(); }

  private async productPhotos(productId: string, limit = MAX_PHOTOS) {
    const product = await this.d.repository.getProduct(productId);
    return { product, photos: product.assets.filter((asset) => asset.kind === "IMAGE").slice(0, limit) };
  }

  /**
   * Starts a new set of videos. With a director-capable provider, Claude first writes a creative brief and the owner
   * picks angles before scripts are written; otherwise scripts are written straight away.
   * With a winner the videos follow its style, for the winner's own product or for productId; without one they are
   * made from productId alone.
   */
  async requestPlans(input: Readonly<{ referenceId?: string; productId?: string; count: 3 | 6 | 12; durationSeconds: 15 | 30; style?: VideoPlanStyle; actor: string }>): Promise<WinnerVideoBatch> {
    const reference = input.referenceId ? await this.d.dna.getReference(input.referenceId) : undefined;
    if (reference) {
      const report = (await this.d.dna.listWinnerReports()).find((item) => item.creativeReferenceId === reference.id);
      if (!report || report.status !== "READY") throw new DomainError("WINNER_REPORT_REQUIRED", "Finish the winner's analysis report before making new videos from it.");
    }
    const productId = input.productId ?? reference?.productId;
    if (!productId) throw new DomainError("CREATIVE_REFERENCE_PRODUCT_REQUIRED", "Choose the product to make videos for.");
    const { photos } = await this.productPhotos(productId);
    if (!photos.length) throw new DomainError("PRODUCT_PHOTOS_REQUIRED", "Add at least one product photo before making videos.");
    const sameSource = (batch: WinnerVideoBatch) => reference ? batch.creativeReferenceId === reference.id : !batch.creativeReferenceId && batch.productId === productId;
    if ((await this.d.videos.listBatches(reference?.id)).some((batch) => sameSource(batch) && (batch.status === "WRITING" || batch.status === "WRITING_BRIEF"))) throw new DomainError("VIDEO_PLANS_IN_PROGRESS", reference ? "Plans for this winner are already being written." : "Plans for this product are already being written.");
    const now = this.now();
    const director = Boolean(this.d.provider.writeCreativeBrief);
    const batch: WinnerVideoBatch = { id: this.id(), ...(reference ? { creativeReferenceId: reference.id } : {}), productId, requestedCount: input.count, targetDurationMs: input.durationSeconds === 30 ? 30_000 : 15_000, status: director ? "WRITING_BRIEF" : "WRITING", providerMetadata: { style: input.style ?? "PHOTO_MOTION" }, createdBy: input.actor, createdAt: now, updatedAt: now };
    await this.d.videos.createBatch(batch);
    await this.d.jobs.enqueue({ id: this.id(), kind: director ? "WRITE_CREATIVE_BRIEF" : "WRITE_VIDEO_PLANS", targetId: batch.id, operationKey: `${director ? "brief" : "plans"}:${batch.id}`, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now });
    return batch;
  }

  /** Everything Claude needs about the winner and the product, shared by the brief, script and review steps. */
  private async planInput(batch: WinnerVideoBatch): Promise<Readonly<{ input: VideoPlanInput; photoIds: readonly string[] }>> {
    const [{ product, photos }, winner] = await Promise.all([this.productPhotos(batch.productId), batch.creativeReferenceId ? this.winnerInput(batch.creativeReferenceId, batch.productId) : undefined]);
    const photoPayload = await Promise.all(photos.map(async (photo, index) => ({ index: index + 1, label: photo.label, mimeType: photo.mimeType, bytesBase64: Buffer.from(await this.d.storage.read(photo.storageKey)).toString("base64") })));
    const pastResults = await this.d.learnings?.(batch.productId).catch(() => undefined);
    const briefReview = batch.providerMetadata.briefReview as BriefReview | undefined;
    const kept = new Set((batch.providerMetadata.approvedAngleIds as string[] | undefined) ?? []);
    const managerBriefNotes = briefReview?.status === "READY" && kept.size
      ? { ...(briefReview.summary ? { summary: briefReview.summary } : {}), angles: (briefReview.angles ?? []).filter((angle) => kept.has(angle.angleId)) }
      : undefined;
    return {
      photoIds: photos.map((photo) => photo.id),
      input: {
        requestedCount: batch.requestedCount, targetDurationMs: batch.targetDurationMs, style: batchStyle(batch),
        product: { name: product.name, description: product.description, facts: product.claims.map((claim) => claim.text), ...(product.personalizationVisualAuthority ? { lookRules: product.personalizationVisualAuthority } : {}), ...(product.creativeNotes?.trim() ? { focus: product.creativeNotes.trim() } : {}) },
        photos: photoPayload,
        ...(winner ? { winner } : {}), ...(pastResults ? { pastResults } : {}), ...(managerBriefNotes ? { managerBriefNotes } : {})
      }
    };
  }

  /** The winner's analysis; when the videos are for another product, the winner's own product is named so Claude borrows only its style. */
  private async winnerInput(referenceId: string, productId: string): Promise<NonNullable<VideoPlanInput["winner"]>> {
    const reference = await this.d.dna.getReference(referenceId);
    const [reports, references, links] = await Promise.all([this.d.dna.listWinnerReports(), this.d.dna.listReferences(), this.d.dna.listMetaLinks()]);
    const report = reports.find((item) => item.creativeReferenceId === reference.id);
    const revisions = references.find((entry) => entry.reference.id === reference.id)?.revisions ?? [];
    const dna = revisions.find((revision) => revision.id === reference.approvedRevisionId) ?? revisions.at(-1);
    const metrics = links.find((link) => link.creativeReferenceId === reference.id)?.metrics;
    const otherProduct = reference.productId === productId ? undefined : reference.productId ? await this.d.repository.getProduct(reference.productId).then((item) => item.name, () => "another product") : "another product";
    return { name: reference.displayName, ...(otherProduct ? { madeForOtherProduct: otherProduct } : {}), ...(report?.report ? { report: report.report } : {}), ...(dna ? { dna: { preserveTraits: dna.preserveTraits, safeToVaryTraits: dna.safeToVaryTraits, avoidTraits: dna.avoidTraits, openingPattern: dna.openingPattern, pacingPattern: dna.pacingPattern, ctaPattern: dna.ctaPattern } } : {}), ...(report?.measurements ? { measurements: { durationMs: report.measurements.durationMs, shotCount: report.measurements.shotCount, wordsPerMinute: report.measurements.wordsPerMinute, transcriptText: report.measurements.transcriptText } } : {}), ...(metrics ? { metaResults: metrics } : {}) };
  }

  /** A paid request is never repeated automatically: any failure ends this batch and the owner can start a new one. */
  private async failBatch(batch: WinnerVideoBatch, error: unknown, fallback: string): Promise<JobOutcome> {
    const message = error instanceof Error ? error.message : fallback;
    await this.d.videos.updateBatch({ ...batch, status: "FAILED", failureMessage: message.slice(0, 500), updatedAt: this.now() });
    return { status: "FAILED", lastError: message };
  }

  /** Step 1, the marketing director: audience, insights, angles and hooks. The owner then picks angles. */
  async writeBrief(job: WinnerJob): Promise<JobOutcome> {
    const batch = await this.d.videos.getBatch(job.targetId);
    if (batch.status !== "WRITING_BRIEF") return { status: "COMPLETED" };
    try {
      if (!this.d.provider.writeCreativeBrief) throw new DomainError("VIDEO_PLANS_UNAVAILABLE", "The AI provider cannot write a creative brief.");
      const { input } = await this.planInput(batch);
      const { brief, submission } = await this.d.provider.writeCreativeBrief(input, { operationKey: `brief:${batch.id}`, projectId: batch.productId, targetId: batch.id });
      const canonical = canonicalizeCreativeBrief(brief);
      if (!canonical) throw new DomainError("CREATIVE_BRIEF_INVALID", "The AI did not return a usable creative brief. Try again.");
      await this.d.videos.updateBatch({ ...batch, status: "BRIEF_READY", providerMetadata: { ...batch.providerMetadata, brief: canonical, briefModel: submission.model, briefUsage: submission.metadata }, updatedAt: this.now() });
      return { status: "COMPLETED" };
    } catch (error) {
      return this.failBatch(batch, error, "Writing the creative brief failed.");
    }
  }

  /** The owner keeps the angles they like (and may change the brief's wording), then scripts are written. */
  async approveBrief(batchId: string, angleIds: readonly string[]): Promise<WinnerVideoBatch> {
    const batch = await this.d.videos.getBatch(batchId);
    if (batch.status !== "BRIEF_READY") throw new DomainError("CREATIVE_BRIEF_NOT_READY", "This brief is not waiting for approval.");
    const brief = batch.providerMetadata.brief as CreativeBrief;
    const kept = brief.angles.filter((angle) => angleIds.includes(angle.id));
    if (!kept.length) throw new DomainError("CREATIVE_BRIEF_ANGLES_REQUIRED", "Keep at least one angle.");
    const now = this.now();
    const updated: WinnerVideoBatch = { ...batch, status: "WRITING", providerMetadata: { ...batch.providerMetadata, approvedAngleIds: kept.map((angle) => angle.id) }, updatedAt: now };
    await this.d.videos.updateBatch(updated);
    await this.d.jobs.enqueue({ id: this.id(), kind: "WRITE_VIDEO_PLANS", targetId: batch.id, operationKey: `plans:${batch.id}`, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now });
    return updated;
  }

  async discardBrief(batchId: string): Promise<WinnerVideoBatch> {
    const batch = await this.d.videos.getBatch(batchId);
    if (batch.status !== "BRIEF_READY") throw new DomainError("CREATIVE_BRIEF_NOT_READY", "This brief is not waiting for approval.");
    const updated: WinnerVideoBatch = { ...batch, status: "FAILED", failureMessage: "Discarded by the owner.", updatedAt: this.now() };
    await this.d.videos.updateBatch(updated);
    return updated;
  }

  /** Steps 2 and 3: the scriptwriter writes every script, then the critic scores and rewrites weak ones. */
  async writePlans(job: WinnerJob): Promise<JobOutcome> {
    const batch = await this.d.videos.getBatch(job.targetId);
    if (batch.status !== "WRITING") return { status: "COMPLETED" };
    try {
      if (!this.d.provider.planWinnerVideos) throw new DomainError("VIDEO_PLANS_UNAVAILABLE", "The AI provider cannot write video plans.");
      const { input: base, photoIds } = await this.planInput(batch);
      const fullBrief = batch.providerMetadata.brief as CreativeBrief | undefined;
      const approved = batch.providerMetadata.approvedAngleIds as readonly string[] | undefined;
      const brief = fullBrief ? { ...fullBrief, angles: fullBrief.angles.filter((angle) => !approved || approved.includes(angle.id)) } : undefined;
      const input: VideoPlanInput = { ...base, ...(brief ? { brief } : {}) };
      const context = { operationKey: `plans:${batch.id}`, projectId: batch.productId, targetId: batch.id };
      const draft = await this.d.provider.planWinnerVideos(input, context);
      let plans = draft.plans;
      let review: Record<string, unknown> = {};
      if (this.d.provider.reviewVideoPlans) {
        try {
          const reviewed = await this.d.provider.reviewVideoPlans({ ...input, plans }, { ...context, operationKey: `review:${batch.id}` });
          // The review only replaces the drafts when it returns a usable set of the same size.
          if (reviewed.plans.filter((value) => canonicalizeVideoPlan(value, photoIds, batch.targetDurationMs, input.style)).length >= Math.min(plans.length, batch.requestedCount)) plans = reviewed.plans;
          review = { reviewModel: reviewed.submission.model, reviewUsage: reviewed.submission.metadata };
        } catch (error) {
          // The drafts are still good scripts; record why the review was skipped instead of failing the set.
          review = { reviewError: (error instanceof Error ? error.message : "Review failed.").slice(0, 300) };
        }
      }
      const now = this.now();
      const videos: WinnerVideo[] = plans.flatMap((value) => { const plan = canonicalizeVideoPlan(value, photoIds, batch.targetDurationMs, input.style); return plan ? [plan] : []; }).slice(0, batch.requestedCount)
        .map((plan, index) => ({ id: this.id(), batchId: batch.id, ordinal: index + 1, plan, status: "PLANNED" as const, createdAt: now, updatedAt: now }));
      if (!videos.length) throw new DomainError("VIDEO_PLANS_INVALID", "The AI did not return any usable video plans. Try again.");
      await this.d.videos.saveVideos(videos);
      await this.d.videos.updateBatch({ ...batch, status: "READY", providerMetadata: { ...batch.providerMetadata, provider: draft.submission.provider, model: draft.submission.model, ...draft.submission.metadata, ...review }, updatedAt: now });
      return { status: "COMPLETED" };
    } catch (error) {
      return this.failBatch(batch, error, "Writing plans failed.");
    }
  }

  /** Saves the owner's changes to a plan (photos, captions, scene order, voiceover). A made video goes back to "Plan" until it is made again. */
  async editPlan(videoId: string, value: unknown): Promise<WinnerVideo> {
    const plan = normalizeEditedPlan(value);
    const video = await this.d.videos.getVideo(videoId);
    if (video.status === "QUEUED" || video.status === "RENDERING") throw new DomainError("VIDEO_BUSY", "This video is being made. Edit it after it finishes.");
    if (generating(video)) throw new DomainError("SCENE_IMAGES_IN_PROGRESS", "AI scene images are being made for this plan. Edit it after they finish.");
    const batch = await this.d.videos.getBatch(video.batchId);
    const { photos } = await this.productPhotos(batch.productId, Number.POSITIVE_INFINITY);
    // A photo the plan already uses may stay even if it was later removed from the product; new choices must be current photos.
    const inUse = new Set(video.plan.scenes.map((scene) => scene.photoAssetId));
    if (plan.scenes.some((scene) => !inUse.has(scene.photoAssetId) && !photos.some((photo) => photo.id === scene.photoAssetId))) throw new DomainError("VIDEO_PHOTO_MISSING", "Choose each scene's photo from this product's photos.");
    const { failureMessage: _f, ...rest } = video;
    void _f;
    // Only images this plan already made may be kept; anything else falls back to the product photo.
    const known = new Set(video.plan.scenes.flatMap((scene) => scene.sceneImageAssetId ? [scene.sceneImageAssetId] : []));
    const clips = new Set([...(video.plan.uploadedClipIds ?? []), ...video.plan.scenes.flatMap((scene) => scene.sceneVideoAssetId ? [scene.sceneVideoAssetId] : [])]);
    const scenes = plan.scenes.map((edited) => {
      const { sceneVideoAssetId, videoStartMs: _start, videoDurationMs: _length, ...rest } = edited;
      void _start; void _length;
      const scene = sceneVideoAssetId && clips.has(sceneVideoAssetId) ? edited : rest;
      return scene.sceneImageAssetId && known.has(scene.sceneImageAssetId) ? { ...plainScene(scene), sceneImageAssetId: scene.sceneImageAssetId, imageStatus: "READY" as const } : plainScene(scene);
    });
    const adCopy = plan.adCopy ?? video.plan.adCopy;
    const edited: WinnerVideo = { ...rest, plan: { ...plan, scenes, ...(adCopy ? { adCopy } : {}), ...(video.plan.uploadedClipIds ? { uploadedClipIds: video.plan.uploadedClipIds } : {}) }, status: "PLANNED", updatedAt: this.now() };
    await this.d.videos.updateVideo(edited);
    return edited;
  }

  /** Every media file a plan created: the made video, AI scene images and uploaded clips (never product photos). */
  private ownedMedia(video: WinnerVideo): string[] {
    return [...new Set([
      ...(video.outputAssetId ? [video.outputAssetId] : []),
      ...video.plan.scenes.flatMap((scene) => [scene.sceneImageAssetId, scene.sceneVideoAssetId].filter((id): id is string => Boolean(id))),
      ...(video.plan.uploadedClipIds ?? [])
    ])];
  }

  private assertIdle(videos: readonly WinnerVideo[]) {
    if (videos.some((video) => video.status === "QUEUED" || video.status === "RENDERING" || generating(video))) throw new DomainError("VIDEO_BUSY", "A video or AI image here is still being made. Delete it after it finishes.");
  }

  /** Deletes one plan with its made video, AI images and clips. */
  async deleteVideo(videoId: string): Promise<void> {
    const video = await this.d.videos.getVideo(videoId);
    this.assertIdle([video]);
    await this.d.videos.remove({ videoIds: [video.id], mediaAssetIds: this.ownedMedia(video) });
  }

  /** Deletes a whole set of plans (or a brief) with everything its plans created. */
  async deleteBatch(batchId: string): Promise<void> {
    const batch = await this.d.videos.getBatch(batchId);
    if (batch.status === "WRITING" || batch.status === "WRITING_BRIEF") throw new DomainError("VIDEO_PLANS_IN_PROGRESS", "Claude is still writing this set. Delete it after it finishes.");
    const videos = await this.d.videos.listVideos(batch.id);
    this.assertIdle(videos);
    await this.d.videos.remove({ batchId: batch.id, videoIds: videos.map((video) => video.id), mediaAssetIds: videos.flatMap((video) => this.ownedMedia(video)) });
  }

  /** Writes (or rewrites) the Meta ad copy for one plan. It does not change the video, so a made video stays ready. */
  async writeAdCopy(videoId: string): Promise<WinnerVideo> {
    if (!this.d.provider.writeAdCopy) throw new DomainError("AD_COPY_UNAVAILABLE", "The AI provider cannot write ad copy.");
    const video = await this.d.videos.getVideo(videoId);
    const batch = await this.d.videos.getBatch(video.batchId);
    const { input } = await this.planInput(batch);
    const { photos: _photos, ...rest } = input;
    void _photos;
    const { plan } = video;
    const script = { title: plan.title, angle: plan.angle, format: plan.format, hookType: plan.hookType, hookText: plan.hookText, voiceover: plan.voiceover, ctaText: plan.ctaText, scenes: plan.scenes.map((scene) => ({ caption: scene.caption, shotType: scene.shotType, voiceLine: scene.voiceLine })) };
    const { adCopy } = await this.d.provider.writeAdCopy({ ...rest, plan: script }, { operationKey: `ad-copy:${video.id}:${randomUUID()}`, projectId: batch.productId, targetId: video.id });
    const canonical = canonicalizeAdCopy(adCopy);
    if (!canonical) throw new DomainError("AD_COPY_INVALID", "The AI did not return usable ad copy. Try again.");
    return this.saveAdCopy(videoId, canonical);
  }

  /** Saves edited ad copy without touching the video itself. */
  async saveAdCopy(videoId: string, value: unknown): Promise<WinnerVideo> {
    const adCopy = canonicalizeAdCopy(value);
    if (!adCopy) throw new DomainError("AD_COPY_INVALID", "Ad copy needs at least one primary text and one headline.");
    const latest = await this.d.videos.getVideo(videoId);
    const updated: WinnerVideo = { ...latest, plan: { ...latest.plan, adCopy }, updatedAt: this.now() };
    await this.d.videos.updateVideo(updated);
    return updated;
  }

  /** Stores a clip the owner made elsewhere (for example in the Kling app) so a scene can use it; the editor then picks the scene and start time. */
  /** The product a video's clips are stored under; refuses while the video is being made. */
  async sceneClipTarget(videoId: string): Promise<Readonly<{ productId: string }>> {
    const video = await this.d.videos.getVideo(videoId);
    if (video.status === "QUEUED" || video.status === "RENDERING") throw new DomainError("VIDEO_BUSY", "This video is being made. Upload clips after it finishes.");
    return { productId: (await this.d.videos.getBatch(video.batchId)).productId };
  }

  /** Length of a clip in ms; refuses files that are not a playable video of at least half a second. */
  private async clipDuration(bytes: Uint8Array, extension: string): Promise<number> {
    const root = await mkdtemp(join(tmpdir(), "koolezt-clip-"));
    try {
      const path = join(root, `clip.${extension}`);
      await writeFile(path, bytes);
      const probed = await this.d.renderer.probe(path).catch(() => ({} as Readonly<{ width?: number; durationMs?: number }>));
      if (!probed.width || !probed.durationMs || probed.durationMs < 500) throw new DomainError("SCENE_CLIP_INVALID", "This file is not a playable video of at least half a second.");
      return probed.durationMs;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  private async recordClip(videoId: string, assetId: string) {
    const latest = await this.d.videos.getVideo(videoId);
    await this.d.videos.updateVideo({ ...latest, plan: { ...latest.plan, uploadedClipIds: [...(latest.plan.uploadedClipIds ?? []), assetId] }, updatedAt: this.now() });
  }

  /** Clip sent through the app server (local storage, or when direct upload is not available). */
  async uploadSceneClip(videoId: string, file: Readonly<{ bytes: Uint8Array; mimeType: string; extension: string; filename: string }>): Promise<Readonly<{ assetId: string; durationMs: number }>> {
    const { productId } = await this.sceneClipTarget(videoId);
    const durationMs = await this.clipDuration(file.bytes, file.extension);
    const asset = await this.d.storage.put(`scene-videos/${videoId}/${randomUUID()}.${file.extension}`, { bytes: file.bytes, mimeType: file.mimeType, extension: file.extension, metadata: { projectId: productId, purpose: "SCENE_VIDEO", originalFilename: file.filename.slice(0, 255) } });
    await this.recordClip(videoId, asset.id);
    return { assetId: asset.id, durationMs };
  }

  /** Clip the browser uploaded straight to storage: checked to be this product's scene video and a playable file. */
  async attachSceneClip(videoId: string, assetId: string): Promise<Readonly<{ assetId: string; durationMs: number }>> {
    const { productId } = await this.sceneClipTarget(videoId);
    const asset = await this.d.storage.getAsset(assetId);
    const purpose = asset.purpose ?? asset.metadata?.purpose;
    const owner = asset.projectId === productId || asset.metadata?.projectId === productId || asset.storageKey.includes(`/${productId}/`);
    if (purpose !== "SCENE_VIDEO" || !owner) throw new DomainError("SCENE_CLIP_INVALID", "This upload does not belong to this video.");
    const bytes = await this.d.storage.read(asset.storageKey);
    const extension = asset.storageKey.split(".").at(-1) ?? "mp4";
    const signature = extension === "webm" ? bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 : String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp";
    if (!signature) throw new DomainError("INVALID_MEDIA_SIGNATURE", "File content does not match its declared media type.");
    const durationMs = await this.clipDuration(bytes, extension);
    await this.recordClip(videoId, asset.id);
    return { assetId: asset.id, durationMs };
  }

  /** Starts making AI scene images (OpenAI, from each scene's image prompt and the main product photo). One paid image per scene; never retried automatically. */
  async requestSceneImages(videoId: string, sceneIndexes?: readonly number[]): Promise<WinnerVideo> {
    if (!this.d.sceneImages) throw new DomainError("SCENE_IMAGES_UNAVAILABLE", "AI scene images need OPENAI_API_KEY on the server.");
    const video = await this.d.videos.getVideo(videoId);
    if (video.status === "QUEUED" || video.status === "RENDERING") throw new DomainError("VIDEO_BUSY", "This video is being made. Try again after it finishes.");
    if (generating(video)) throw new DomainError("SCENE_IMAGES_IN_PROGRESS", "AI scene images are already being made for this plan.");
    const wanted = new Set(sceneIndexes?.length ? sceneIndexes : video.plan.scenes.map((_, index) => index));
    const missing = video.plan.scenes.findIndex((scene, index) => wanted.has(index) && !scene.imagePrompt?.trim());
    if (missing >= 0) throw new DomainError("SCENE_IMAGE_PROMPT_REQUIRED", `Scene ${missing + 1} has no image prompt. Add one with Edit first.`);
    if (![...wanted].some((index) => index >= 0 && index < video.plan.scenes.length)) throw new DomainError("SCENE_IMAGE_PROMPT_REQUIRED", "Choose at least one scene.");
    const scenes = video.plan.scenes.map((scene, index) => wanted.has(index) ? { ...plainScene(scene), ...(scene.sceneImageAssetId ? { sceneImageAssetId: scene.sceneImageAssetId } : {}), imageStatus: "GENERATING" as const } : scene);
    const now = this.now();
    const updated: WinnerVideo = { ...video, plan: { ...video.plan, scenes }, updatedAt: now };
    await this.d.videos.updateVideo(updated);
    await this.d.jobs.enqueue({ id: this.id(), kind: "GENERATE_SCENE_IMAGES", targetId: video.id, operationKey: `scene-images:${video.id}:${randomUUID()}`, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now });
    return updated;
  }

  async generateSceneImages(job: WinnerJob): Promise<JobOutcome> {
    const video = await this.d.videos.getVideo(job.targetId);
    if (!generating(video)) return { status: "COMPLETED" };
    const batch = await this.d.videos.getBatch(video.batchId);
    // Each scene is made from the product photo (mockup) its script chose, so different scenes show different mockups.
    const { photos } = await this.productPhotos(batch.productId, Number.POSITIVE_INFINITY);
    const references = new Map<string, Promise<Readonly<{ bytes: Uint8Array; mimeType: string }>>>();
    const referenceFor = (photoAssetId: string) => {
      const photo = photos.find((item) => item.id === photoAssetId) ?? photos[0];
      if (!photo) return undefined;
      if (!references.has(photo.id)) references.set(photo.id, this.d.storage.read(photo.storageKey).then((bytes) => ({ bytes, mimeType: photo.mimeType })));
      return references.get(photo.id)!;
    };
    const scenes = [...video.plan.scenes];
    const make = async (index: number) => {
      const scene = plainScene(scenes[index]!);
      try {
        if (!this.d.sceneImages) throw new DomainError("SCENE_IMAGES_UNAVAILABLE", "AI scene images need OPENAI_API_KEY on the server.");
        const reference = referenceFor(scene.photoAssetId);
        if (!reference) throw new DomainError("PRODUCT_PHOTOS_REQUIRED", "Add a product photo first.");
        const image = await this.d.sceneImages.generate({ prompt: sceneImagePrompt(scene.imagePrompt ?? ""), referenceImages: [await reference] });
        const asset = await this.d.storage.put(`scene-images/${video.id}/${index + 1}-${randomUUID()}.${image.extension}`, { bytes: image.bytes, mimeType: image.mimeType, extension: image.extension, metadata: { projectId: batch.productId, purpose: "SCENE_IMAGE", model: image.model, originalFilename: `scene-${index + 1}.${image.extension}` } });
        scenes[index] = { ...scene, sceneImageAssetId: asset.id, imageStatus: "READY" };
      } catch (error) {
        scenes[index] = { ...scene, imageStatus: "FAILED", imageError: (error instanceof Error ? error.message : "The image could not be made.").slice(0, 300) };
      }
    };
    const pending = scenes.flatMap((scene, index) => scene.imageStatus === "GENERATING" ? [index] : []);
    for (let start = 0; start < pending.length; start += SCENE_IMAGE_CONCURRENCY) await Promise.all(pending.slice(start, start + SCENE_IMAGE_CONCURRENCY).map(make));
    await this.d.videos.updateVideo({ ...video, plan: { ...video.plan, scenes }, updatedAt: this.now() });
    const failed = scenes.filter((scene) => scene.imageStatus === "FAILED").length;
    // Paid requests are never repeated automatically; failed scenes show why and can be made again by hand.
    return failed ? { status: "FAILED", lastError: `${failed} scene image(s) failed.` } : { status: "COMPLETED" };
  }

  /** Queues the chosen plans for rendering; each video is voiced and rendered on the server one at a time. */
  async makeVideos(batchId: string, videoIds: readonly string[]): Promise<readonly WinnerVideo[]> {
    const videos = await this.d.videos.listVideos(batchId);
    const chosen = videos.filter((video) => videoIds.includes(video.id) && (video.status === "PLANNED" || video.status === "FAILED"));
    if (!chosen.length) throw new DomainError("NO_VIDEOS_SELECTED", "Choose at least one plan that hasn't been made yet.");
    if (chosen.some(generating)) throw new DomainError("SCENE_IMAGES_IN_PROGRESS", "Wait until the AI scene images are finished, then make the video.");
    const now = this.now();
    for (const video of chosen) {
      const { failureMessage: _f, ...rest } = video;
      void _f;
      await this.d.videos.updateVideo({ ...rest, status: "QUEUED", updatedAt: now });
      await this.d.jobs.enqueue({ id: this.id(), kind: "RENDER_VIDEO", targetId: video.id, operationKey: `render:${video.id}:${randomUUID()}`, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now });
    }
    return this.d.videos.listVideos(batchId);
  }

  async renderVideo(job: WinnerJob): Promise<JobOutcome> {
    const video = await this.d.videos.getVideo(job.targetId);
    if (video.status === "READY") return { status: "COMPLETED" };
    const planRenders = this.d.planRenders;
    const operationKey = `plan:${job.operationKey}`;
    const prepared = planRenders ? await planRenders.findByOperationKey(operationKey) : undefined;
    if (prepared) return this.routeRender(video, prepared);
    // Without a PC worker the whole render runs here, so it waits for a quiet server before the voiceover is made.
    if (!planRenders) { const busy = this.serverBusy(); if (busy) return busy; }
    await this.d.videos.updateVideo({ ...video, status: "RENDERING", updatedAt: this.now() });
    let recipe: PlanRenderRecipe;
    try {
      recipe = await this.prepareRecipe(video, job);
    } catch (error) {
      return this.renderFailed(video, error, job.attempts >= MAX_RENDER_ATTEMPTS, 30_000 * job.attempts);
    }
    if (!planRenders) {
      try {
        const output = await this.renderHere(recipe, `winner-videos/${video.batchId}/${video.id}.mp4`, video);
        await this.d.videos.updateVideo({ ...video, status: "READY", outputAssetId: output.asset.id, durationMs: output.durationMs, updatedAt: this.now() });
        return { status: "COMPLETED" };
      } catch (error) {
        return this.renderFailed(video, error, job.attempts >= MAX_RENDER_ATTEMPTS, 30_000 * job.attempts);
      }
    }
    // The voiceover is made and stored once; from here on a retry only renders again.
    return this.routeRender(video, await planRenders.ensure({ videoId: video.id, operationKey, recipe }));
  }

  /** Server too busy to render (for example the Art Generator is running): try again in a minute. */
  private serverBusy(): JobOutcome | undefined {
    const load = (this.d.loadAverage ?? (() => loadavg()[0] ?? 0))();
    return load > (this.d.maxLoadAverage ?? 2.5) ? { status: "PENDING", lastError: `Server busy (load ${load.toFixed(2)}); waiting.`, nextAttemptAt: new Date(Date.now() + 60_000).toISOString() } : undefined;
  }

  private async renderFailed(video: WinnerVideo, error: unknown, outOfTries: boolean, retryInMs: number): Promise<JobOutcome> {
    const message = error instanceof Error ? error.message : "Rendering failed.";
    const giveUp = error instanceof DomainError || outOfTries;
    const current = await this.d.videos.getVideo(video.id).catch(() => video);
    await this.d.videos.updateVideo({ ...current, status: giveUp ? "FAILED" : "QUEUED", ...(giveUp ? { failureMessage: message.slice(0, 500) } : {}), updatedAt: this.now() });
    return giveUp ? { status: "FAILED", lastError: message } : { status: "PENDING", lastError: message, nextAttemptAt: new Date(Date.now() + Math.max(30_000, retryInMs)).toISOString() };
  }

  /** Decides who renders a prepared video: wait for the PC, or render it here as the backup. */
  private async routeRender(video: WinnerVideo, planJob: PlanRenderJob): Promise<JobOutcome> {
    const wait = (lastError: string): JobOutcome => ({ status: "PENDING", lastError, nextAttemptAt: new Date(Date.now() + RENDER_POLL_MS).toISOString() });
    if (planJob.state === "SUCCEEDED" && planJob.outputAssetId) {
      const current = await this.d.videos.getVideo(video.id);
      const { failureMessage: _f, ...rest } = current;
      void _f;
      await this.d.videos.updateVideo({ ...rest, status: "READY", outputAssetId: planJob.outputAssetId, ...(planJob.outputDurationMs ? { durationMs: planJob.outputDurationMs } : {}), updatedAt: this.now() });
      return { status: "COMPLETED" };
    }
    const byServer = planJob.workerId === SERVER_RENDER_WORKER_ID;
    if (planJob.state === "FAILED") {
      if (byServer || planJob.serverAttempts >= MAX_SERVER_RENDER_ATTEMPTS) return this.renderFailed(video, new DomainError("VIDEO_RENDER_FAILED", planJob.failureMessage ?? "Rendering failed."), true, 0);
      return this.renderOnServer(video, planJob);
    }
    if (planJob.state === "WAITING") {
      if ((await this.d.adRenderPlace?.().catch(() => "SERVER" as const)) === "SERVER") return this.renderOnServer(video, planJob);
      const online = this.d.desktopWorkerOnline ? await this.d.desktopWorkerOnline().catch(() => false) : false;
      const waitedMs = Date.parse(this.now()) - Date.parse(planJob.createdAt);
      return online && waitedMs < (this.d.pcWaitMs ?? 10 * 60_000) ? wait("Waiting for the PC to render.") : this.renderOnServer(video, planJob);
    }
    // Claimed: the server's own claim here means its render was cut off (a restart); a PC whose lease ran out has gone away.
    const leaseOver = !planJob.leaseExpiresAt || Date.parse(planJob.leaseExpiresAt) < Date.parse(this.now());
    if (byServer) return this.renderOnServer(video, planJob);
    if (leaseOver) {
      const online = this.d.desktopWorkerOnline ? await this.d.desktopWorkerOnline().catch(() => false) : false;
      return online ? wait("The PC stopped answering; waiting for it to pick the video up again.") : this.renderOnServer(video, planJob);
    }
    return wait(`Rendering on the PC${planJob.progressPercent !== undefined ? ` (${planJob.progressPercent}%)` : ""}.`);
  }

  /** The backup: renders a prepared video on this server at low priority. */
  private async renderOnServer(video: WinnerVideo, planJob: PlanRenderJob): Promise<JobOutcome> {
    const planRenders = this.d.planRenders!;
    const busy = this.serverBusy();
    if (busy) return busy;
    const claim = await planRenders.claimForServer(planJob.id, SERVER_RENDER_LEASE_MS);
    // Someone else (the PC) took it in the meantime.
    if (!claim) return { status: "PENDING", lastError: "Rendering on the PC.", nextAttemptAt: new Date(Date.now() + RENDER_POLL_MS).toISOString() };
    const { job, leaseToken } = claim;
    await this.d.videos.updateVideo({ ...(await this.d.videos.getVideo(video.id)), status: "RENDERING", updatedAt: this.now() });
    try {
      await planRenders.progress(job.id, SERVER_RENDER_WORKER_ID, leaseToken, "Rendering on the server");
      const output = await this.renderHere(job.recipe, `winner-videos/${video.batchId}/${video.id}-${job.id.slice(0, 8)}-${job.serverAttempts}.mp4`, video);
      await planRenders.succeed(job.id, SERVER_RENDER_WORKER_ID, leaseToken, { assetId: output.asset.id, sha256: output.asset.sha256, durationMs: output.durationMs });
      return this.routeRender(video, await planRenders.get(job.id));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Rendering failed.";
      const outOfTries = job.serverAttempts >= MAX_SERVER_RENDER_ATTEMPTS;
      if (error instanceof DomainError || outOfTries) await planRenders.fail(job.id, SERVER_RENDER_WORKER_ID, leaseToken, error instanceof DomainError ? error.code : "VIDEO_RENDER_FAILED", message).catch(() => undefined);
      else await planRenders.release(job.id, SERVER_RENDER_WORKER_ID, leaseToken, message).catch(() => undefined);
      return this.renderFailed(video, error, outOfTries, 30_000 * job.serverAttempts);
    }
  }

  /** Renders a recipe on this machine from its stored files and stores the MP4. */
  private async renderHere(recipe: PlanRenderRecipe, key: string, video: WinnerVideo): Promise<Readonly<{ asset: GeneratedAsset; durationMs: number }>> {
    const root = await mkdtemp(join(tmpdir(), "koolezt-video-render-"));
    try {
      const paths: Record<string, string> = {};
      for (const file of planRenderFiles(recipe)) {
        const path = join(root, `${file.sha256}.${file.extension}`);
        await writeFile(path, await this.d.storage.read(file.storageKey));
        paths[file.sha256] = path;
      }
      const rendered = await this.d.renderer.render(recipeToRenderInput(recipe, paths));
      const batch = await this.d.videos.getBatch(video.batchId);
      const asset = await this.d.storage.put(key, { bytes: rendered.bytes, mimeType: "video/mp4", extension: "mp4", metadata: { projectId: batch.productId, purpose: "WINNER_VIDEO", originalFilename: `${recipe.title.slice(0, 80)}.mp4` } });
      return { asset, durationMs: rendered.durationMs };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  /**
   * Makes the voiceover (the paid step, once per render job) and stores it with the music, then lists every scene's
   * stored file and size: everything a renderer anywhere needs.
   */
  private async prepareRecipe(video: WinnerVideo, job: WinnerJob): Promise<PlanRenderRecipe> {
    const batch = await this.d.videos.getBatch(video.batchId);
    const root = await mkdtemp(join(tmpdir(), "koolezt-video-job-"));
    try {
      const { product } = await this.productPhotos(batch.productId);
      const voicePath = join(root, "voice");
      const submission = await this.d.voice.submit({ voiceProfileId: video.plan.voice ?? this.d.voiceProfileId ?? "default", script: video.plan.voiceover, ...(video.plan.voiceStyle ? { instructions: `${video.plan.voiceStyle}. Natural social-media ad read.` } : {}) }, { operationKey: `voice:${video.id}:${job.id}`, projectId: batch.productId, targetId: video.id });
      const voiceResult = await this.d.voice.getStatus(submission.providerTaskId);
      if (voiceResult.state !== "SUCCEEDED") throw new DomainError("VIDEO_VOICE_FAILED", voiceResult.state === "FAILED" ? voiceResult.message : "The voiceover is not ready.");
      let voiceFile = `${voicePath}.${voiceResult.result.extension}`;
      let voiceExtension = voiceResult.result.extension;
      let voiceMime = voiceResult.result.mimeType;
      await writeFile(voiceFile, voiceResult.result.bytes);
      const ending = await this.skippedEnding(video.plan.voiceover, voiceResult.result);
      if (ending && this.d.renderer.joinAudio) {
        // Only the missing sentence is spoken again, with the same voice and delivery, and added to the end.
        const extra = await this.d.voice.submit({ voiceProfileId: video.plan.voice ?? this.d.voiceProfileId ?? "default", script: ending, ...(video.plan.voiceStyle ? { instructions: `${video.plan.voiceStyle}. Natural social-media ad read.` } : {}) }, { operationKey: `voice-ending:${video.id}:${job.id}`, projectId: batch.productId, targetId: video.id });
        const extraResult = await this.d.voice.getStatus(extra.providerTaskId);
        if (extraResult.state === "SUCCEEDED") {
          const extraFile = join(root, `voice-ending.${extraResult.result.extension}`);
          await writeFile(extraFile, extraResult.result.bytes);
          voiceFile = await this.d.renderer.joinAudio([voiceFile, extraFile], join(root, "voice-full.wav"));
          voiceExtension = "wav";
          voiceMime = "audio/wav";
          console.log("voiceover ending was skipped by the voice model; added it back", { videoId: video.id, words: ending.split(/\s+/).length });
        }
      }
      const voiceDurationMs = (await this.d.renderer.probe(voiceFile)).durationMs ?? 0;
      const folder = `winner-videos/${batch.id}/${video.id}/${job.id}`;
      const metadata = { projectId: batch.productId, purpose: "WINNER_VIDEO_SOURCE" };
      const voiceAsset = await this.d.storage.put(`${folder}/voice.${voiceExtension}`, { bytes: new Uint8Array(await readFile(voiceFile)), mimeType: voiceMime, extension: voiceExtension, metadata });
      const musicPath = await this.musicFor(video);
      const musicExtension = musicPath ? (extname(musicPath).slice(1).toLowerCase() || "mp3") : "";
      const musicAsset = musicPath ? await this.d.storage.put(`${folder}/music.${musicExtension}`, { bytes: new Uint8Array(await readFile(musicPath)), mimeType: musicExtension === "wav" ? "audio/wav" : musicExtension === "m4a" || musicExtension === "aac" ? "audio/aac" : musicExtension === "ogg" ? "audio/ogg" : "audio/mpeg", extension: musicExtension, metadata }) : undefined;
      const scenes: PlanRenderRecipeScene[] = [];
      for (const [index, scene] of video.plan.scenes.entries()) {
        const common = { motion: scene.motion, caption: scene.caption, durationMs: scene.durationMs, ...(scene.transition ? { transition: scene.transition } : {}) };
        // An uploaded clip wins, then a finished AI scene image (both full frame); otherwise the product photo sits on its blurred copy.
        if (scene.sceneVideoAssetId) {
          const clip = await this.d.storage.getAsset(scene.sceneVideoAssetId);
          const extension = clip.mimeType.includes("webm") ? "webm" : clip.mimeType.includes("quicktime") ? "mov" : "mp4";
          scenes.push({ ...common, file: fileOf(clip, extension), width: 1080, height: 1920, fullFrame: true, clipStartMs: scene.videoStartMs ?? 0 });
          continue;
        }
        const sceneImage = scene.sceneImageAssetId && scene.imageStatus === "READY" ? await this.d.storage.getAsset(scene.sceneImageAssetId) : undefined;
        const photo = sceneImage ?? product.assets.find((item) => item.id === scene.photoAssetId);
        if (!photo) throw new DomainError("VIDEO_PHOTO_MISSING", "A product photo used by this plan was removed. Choose another photo with Edit.");
        const extension = photo.mimeType.split("/")[1] ?? "jpg";
        const bytes = await this.d.storage.read(photo.storageKey);
        const photoPath = join(root, `photo-${index}.${extension}`);
        await writeFile(photoPath, bytes);
        const size = await this.d.renderer.probe(photoPath);
        // Product photos are not always catalogued media, so their checksum is taken from the bytes themselves.
        const file: PlanRenderFile = { storageKey: photo.storageKey, sha256: createHash("sha256").update(bytes).digest("hex"), extension, byteSize: bytes.byteLength };
        scenes.push({ ...common, file, width: size.width ?? 1080, height: size.height ?? 1080, ...(sceneImage ? { fullFrame: true } : {}),
          ...(scene.focusX !== undefined && scene.focusY !== undefined ? { focusX: scene.focusX, focusY: scene.focusY } : {}), ...(scene.punch ? { punch: true } : {}) });
      }
      return {
        version: 1, title: video.plan.title, scenes, voice: { file: fileOf(voiceAsset, voiceExtension), durationMs: voiceDurationMs }, ...(musicAsset ? { music: { file: fileOf(musicAsset, musicExtension) } } : {}),
        hookText: video.plan.hookText, ctaText: video.plan.ctaText, targetDurationMs: batch.targetDurationMs, style: video.plan.style ?? "PHOTO_MOTION", ...(video.plan.hookPosition ? { hookPosition: video.plan.hookPosition } : {}), ...(video.plan.hookBand ? { hookBand: true } : {}), ...(video.plan.captionStyle ? { captionStyle: video.plan.captionStyle } : {})
      };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  /** Picks a track from the plan's mood folder; the same video always gets the same track. */
  private async musicFor(video: WinnerVideo): Promise<string | undefined> {
    const mood = video.plan.musicMood;
    if (!this.d.musicRoot || !mood || mood === "NONE") return undefined;
    const folder = join(this.d.musicRoot, mood.toLowerCase());
    const tracks = (await readdir(folder).catch(() => [] as string[])).filter((name) => /\.(mp3|m4a|aac|wav|ogg)$/i.test(name)).sort();
    if (!tracks.length) return undefined;
    const pick = [...video.id].reduce((sum, char) => sum + char.charCodeAt(0), 0) % tracks.length;
    return join(folder, tracks[pick]!);
  }

  /** What the voice model skipped at the end of the script, if anything; any transcription problem means no check. */
  private async skippedEnding(script: string, audio: Readonly<{ bytes: Uint8Array; mimeType: string; extension: string }>): Promise<string | undefined> {
    if (!this.d.transcriber || audio.mimeType !== "audio/mpeg") return undefined;
    try {
      const heard = await this.d.transcriber.transcribe({ bytes: audio.bytes, mimeType: "audio/mpeg", fileName: `voice.${audio.extension}`, durationMs: 0 });
      return missingVoiceEnding(script, heard.text);
    } catch (error) {
      console.warn("voiceover check skipped", { errorName: error instanceof Error ? error.name : "UnknownError" });
      return undefined;
    }
  }

  /** Sets for one winner, or (with productId) the sets made from that product alone, or all sets. */
  async list(referenceId?: string, productId?: string) {
    const batches = (await this.d.videos.listBatches(referenceId)).filter((batch) => !productId || (batch.productId === productId && !batch.creativeReferenceId));
    return Promise.all(batches.map(async (batch) => ({ batch, videos: await this.d.videos.listVideos(batch.id) })));
  }
}

/** Runs queued jobs one at a time. Each handler records its own domain state and returns how the job ended. */
export class WinnerJobRunner {
  private running = false;
  constructor(private readonly d: Readonly<{ jobs: WinnerJobRepository; handlers: Readonly<Record<WinnerJob["kind"], (job: WinnerJob) => Promise<JobOutcome>>>; staleAfterMs?: number; now?: () => Date }>) {}

  /**
   * Called once when the worker starts: a video render that was RUNNING was cut off by the restart, so it starts again
   * right away instead of waiting to go stale. Paid AI jobs (analysis, briefs, scripts, AI images) are left alone.
   */
  async resumeInterruptedRenders(): Promise<number> {
    return this.d.jobs.releaseRunning(["RENDER_VIDEO"], (this.d.now ?? (() => new Date()))().toISOString());
  }

  /** Returns true when a job was processed, so the caller can loop until the queue is empty. */
  async runOnce(): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    try {
      const now = (this.d.now ?? (() => new Date()))().toISOString();
      const job = await this.d.jobs.claimNext(now, this.d.staleAfterMs ?? 20 * 60_000);
      if (!job) return false;
      let outcome: JobOutcome;
      try { outcome = await this.d.handlers[job.kind](job); }
      catch (error) { outcome = { status: "FAILED", lastError: error instanceof Error ? error.message : "Job failed." }; }
      await this.d.jobs.finish(job.id, outcome, (this.d.now ?? (() => new Date()))().toISOString());
      return true;
    } finally {
      this.running = false;
    }
  }
}
