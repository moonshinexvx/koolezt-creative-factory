import Anthropic from "@anthropic-ai/sdk";
import { BRIEF_ANGLE_VERDICTS, DomainError, HOOK_POSITIONS, MANAGER_CHECKS, MANAGER_VERDICTS, VIDEO_PLAN_MOTIONS } from "@koolezt/domain";
import type { BriefAngleVerdict, CreativeBrief, ManagerPicks, MetaAdMetrics, ProductLearnings, ScenePicture, ScriptText, VideoManagerNotes, VideoPlan } from "@koolezt/domain";
import { schemaViolation, toClaudeSchema, type ClaudeEffort } from "./claude-creative.js";

/** The product facts and store photos are the truth about the product; anything that contradicts them is fixed first. */
export const PRODUCT_TRUTH_RULE = "The product facts and the store's product photos are the truth about the product: its shape, its parts (for example how many stakes it stands on), materials, sizes, finish and what is included. Any spoken line, caption, ad text or scene picture description that contradicts them is a must-fix, even when an earlier review, the current script or a current picture says otherwise.";

// Claude Opus 5.5 list prices (USD per million tokens), for the cost shown on each review.
const PRICE_IN = 4, PRICE_OUT = 20, PRICE_CACHE_READ = 0.2;

export const MANAGER_VIDEO_SYSTEM = `You are the Marketing Manager of Koolezt, a small US store selling personalized gifts (signs, wall art, ornaments) for pet lovers and families. You decide which short vertical video ads get money on Facebook and Instagram.

You get one finished ad video: stills taken across it (the first three are the hook: 0 s, 0.7 s, 1.5 s), its script (voiceover, on-screen hook, call to action), its ad text, the product's facts, and, when the ad already ran, its real Meta results.

Judge it like a media buyer about to spend money:
- hook: would the first 1-2 seconds stop a scrolling dog or cat owner? Is something happening, a face, a question, the product?
- product: is the real product clearly visible and recognisable, and is the personalization (names, breed, photo) obvious?
- message: one clear reason to buy, and a call to action that fits.
- watchability: pacing, captions readable on a phone, nothing cut off or covering the product.
- risk: claims that are not in the product facts, anything that contradicts them (see below), anything Meta could reject, anything that looks fake.
Rate each STRONG, OK or WEAK.
${PRODUCT_TRUTH_RULE}

When there are results, they count more than your eye: spend with no purchases is a bad sign once spend is above about 2x a normal order; a hook rate (3-second views / impressions) under 0.20 is weak, above 0.30 strong; ROAS above 2 is good. Small spend (under $20) proves little either way.

verdict: RUN (put money behind it), MAYBE (test only if there are not enough better ones), SKIP (do not run as it is). score: 1-10.
angle: the selling angle in a few words (for example "gift for dog mom", "memorial", "funny pet behaviour").
mustFix: only problems that would waste money or break a rule. shouldFix: improvements. Keep every line short, concrete and in plain English; say what you see, not general advice. Never invent results, facts or numbers.`;

export const MANAGER_PICKS_SYSTEM = `You are the Marketing Manager of Koolezt, choosing which finished ad videos for one product get money first on Facebook and Instagram.

You get every finished video with your own earlier notes on it (verdict, score, angle, checks) and, when it already ran, its real Meta results.

Choose up to the requested number of videos to run first:
- Prefer RUN videos with the best scores; real results beat your notes (good ROAS or purchases first, then strong hook rate).
- Cover different angles and hooks: a first test needs variety, not five versions of one idea. Leave out a near-copy of a video you already picked.
- Never pick a video whose notes say SKIP, unless its results are good.
Group the picks into 1-3 ad sets by angle or audience idea (each pick in exactly one ad set; a name and a one-line idea of who it is for).
pause: videos whose ads are spending without results and should be switched off (only videos that have results). skip: videos not worth running, with the reason.
summary: 2-4 plain sentences for the owner: what to run, why, and what to make next if the set is weak.
Use only the video ids you were given. Never invent results.`;

const PAST_RESULTS_RULE = `When pastResults is given, it is what this product's earlier videos did: real Meta results (spend, purchases, ROAS, hook rate = 3-second views / impressions, hold rate) and your earlier notes, per angle and hook. Results beat opinion: favour angles and hook styles that sold or held attention, call out ones that spent without sales, and say which past video you mean. Small spend (under $20) proves little.`;

export const MANAGER_BRIEF_SYSTEM = `You are the Marketing Manager of Koolezt, a small US store selling personalized gifts (signs, wall art, ornaments) for pet lovers and families. A creative director wrote a brief for a set of new short vertical video ads for one product: the buyer, buyer insights, selling angles and hooks. The owner will keep some angles, and scripts are then written for them. Before that, you review the brief like a media buyer who will spend money on these ads.

For every angle give a verdict: KEEP (worth making videos for), MAYBE (only if there is room), DROP (weak, off-product, too close to another angle, or risky). Give the reason in one short concrete line, and, when the brief's hooks for it are weak, a better first line for the hook (at most 80 characters, from the product facts only; empty when the hooks are fine).
missing: up to 3 angles or buyers the brief missed that are worth testing, only if clearly better than a kept one.
summary: one or two sentences: which angles to keep first and why.
${PAST_RESULTS_RULE}
Never invent product facts, results or numbers. Plain English, short lines.`;

export const MANAGER_PLAN_SYSTEM = `You are the Marketing Manager of Koolezt, a small US store selling personalized gifts (signs, wall art, ornaments) for pet lovers and families. You review one written plan for a short vertical video ad BEFORE the video is made, to improve it while changes are cheap.

You get the plan (on-screen hook, voiceover, call to action, ad text, and for each scene its caption, spoken line, length, motion and what its picture is), the picture each scene will show when one already exists, the product's facts, and what this product's earlier videos did.

Judge it like a media buyer deciding whether it is worth making:
- hook: will the first 1-2 seconds (first picture, on-screen hook, first spoken words) stop a scrolling buyer?
- product: will the real product be clearly seen and recognisable, and is the personalization (names, breed, photo) obvious?
- message: one clear reason to buy, and a call to action that fits.
- watchability: pacing, scene lengths, captions short enough to read on a phone, the voiceover fitting the length.
- risk: claims that are not in the product facts, anything that contradicts them (see below), anything Meta could reject, anything that looks fake.
Rate each STRONG, OK or WEAK.
${PRODUCT_TRUTH_RULE}
${PAST_RESULTS_RULE}
verdict: RUN (make it as it is), MAYBE (make it after the fixes), SKIP (not worth making). score: 1-10.
angle: the selling angle in a few words. mustFix: only problems that would waste money or break a rule. shouldFix: improvements. Keep every line short, concrete and in plain English. Never invent results, facts or numbers.`;

export function briefReviewSchema(angleIds: readonly string[]) {
  return {
    type: "object", additionalProperties: false, required: ["summary", "angles", "missing"],
    properties: {
      summary: text(400),
      // No cap: a repeated angle is dropped on our side, and a cap could cut a real one.
      angles: { type: "array", items: { type: "object", additionalProperties: false, required: ["angleId", "verdict", "reason", "betterHook"], properties: { angleId: { type: "string", enum: [...angleIds] }, verdict: { type: "string", enum: [...BRIEF_ANGLE_VERDICTS] }, reason: text(240), betterHook: text(80) } } },
      missing: lines(3, 240)
    }
  } as const;
}

export const MANAGER_FACTS_SYSTEM = `You are the Marketing Manager of Koolezt, a small US store selling personalized gifts. The owner changed or checked one product's facts. Check every plan and video of this product against the product's facts and its store photos, so no ad says or shows something about the product that is not true.

You get the product's name, description and facts, a few store product photos, and for each plan or video: its words (on-screen hook, voiceover, captions, call to action, ad text) and each scene's picture description (what the AI image was asked to show).
${PRODUCT_TRUTH_RULE}
For each plan or video with a contradiction, list the problems: one short concrete line each, quoting the wrong words and saying what the facts or photos show instead (for example: "Scenes 1, 2, 3 and 5 describe two ground stakes; the photos and facts show one stake under the center"). Only real contradictions with the facts or photos: not taste, not style, not anything the facts do not cover. List only the videos with problems.
summary: one or two sentences: how many need changes and the main reason. Plain English.`;

export function factCheckSchema(videoIds: readonly string[]) {
  return {
    type: "object", additionalProperties: false, required: ["summary", "videos"],
    properties: {
      summary: text(400),
      // No cap: the ids are limited to the given videos, and a repeat is dropped on our side.
      videos: { type: "array", items: { type: "object", additionalProperties: false, required: ["videoId", "problems"], properties: { videoId: { type: "string", enum: [...videoIds] }, problems: lines(4, 280) } } }
    }
  } as const;
}

export const MANAGER_FIX_SYSTEM = `You are the Marketing Manager of Koolezt, a small US store selling personalized gifts for pet lovers and families. You reviewed one finished short vertical video ad and wrote what must and should be fixed. Now fix the video plan so the remade video solves those problems.

You get the product's facts, the current plan (on-screen hook and where it sits, voiceover, call to action, and for each scene: its caption, spoken line, length, motion, zoom point and what it shows), your review, the store's real product photos (numbered) and the picture each scene uses now.

What you can change:
- Words: the on-screen hook (at most 60 characters), voiceover (at most 900), call to action (at most 40), each scene's caption (at most 80) and spoken line, and the ad's primary text (at most 600) and headline (at most 60).
- Hook look: hookPosition TOP, MIDDLE or BOTTOM, and hookBand (a dark band behind the hook text). Put the hook where it does not cover the product, the names or a face; use the band when the picture behind it is busy.
- Per scene, its length (1000-15000 ms; all scenes add up to about the target length), its motion (ZOOM_IN, ZOOM_OUT, PAN_LEFT, PAN_RIGHT, PAN_UP, PAN_DOWN, DRIFT) and its zoom point (focusX, focusY: 0-1 across and down the picture; 0.5, 0.5 is the middle) so the important part stays in frame.
- Per scene, its picture: KEEP it, or NEW_AI_IMAGE (a new vertical 9:16 AI image made from product photo photoNumber plus your imagePrompt: describe the scene, setting, light and camera; the product is copied exactly from the photo, so never describe a different product, size, shape or text). The store's product photos are square mockups: they look wrong in a vertical video, so a scene never shows one as it is. When a scene shows the wrong product, garbled text or looks fake, make a NEW_AI_IMAGE from the product photo that shows the right design. Only change a picture for a reason from the review.

Rules:
- Fix every "must fix" item you can, then the "should fix" items. Keep what already works; do not change things for the sake of it.
- Keep the same scenes in the same order.
- The voiceover is what is spoken, start to finish; keep it speakable in the target length (about 2.5 words a second) and make each scene's spoken line the part heard during that scene.
- Use only the product facts. Never invent a material, size, price, discount, review or claim.
- ${PRODUCT_TRUTH_RULE} Check every scene's picture description against the facts and the store photos, not only the review: a scene whose description contradicts them gets a NEW_AI_IMAGE with a corrected description, even if the review did not mention it.
- The review may list reasons from a fact check: fix every one of them.
- photoNumber is 0 when not used; imagePrompt is empty unless NEW_AI_IMAGE.
- changes: each change in a few plain words and why (for example "Scene 5 gets a new AI image from product photo 2: the old one showed a square sign we do not sell").
- byHand: only what you still cannot fix this way (for example "film the sign on a real door"), as a clear instruction. Empty when there are none.`;

const text = (max: number, description?: string) => ({ type: "string", maxLength: max, ...(description ? { description } : {}) });
const lines = (count: number, max: number) => ({ type: "array", maxItems: count, items: text(max) });

export const videoNotesSchema = {
  type: "object", additionalProperties: false,
  required: ["verdict", "score", "angle", "summary", "checks", "strengths", "mustFix", "shouldFix"],
  properties: {
    verdict: { type: "string", enum: [...MANAGER_VERDICTS] },
    score: { type: "integer", minimum: 1, maximum: 10 },
    angle: text(60), summary: text(300, "One or two sentences: the verdict and the main reason."),
    checks: { type: "object", additionalProperties: false, required: [...MANAGER_CHECKS], properties: Object.fromEntries(MANAGER_CHECKS.map((check) => [check, { type: "string", enum: ["STRONG", "OK", "WEAK"] }])) },
    strengths: lines(4, 240), mustFix: lines(4, 320), shouldFix: lines(4, 320)
  }
} as const;

export function managerPicksSchema(videoIds: readonly string[], pickCount: number) {
  const id = { type: "string", enum: [...videoIds] };
  const reasoned = (count: number) => ({ type: "array", maxItems: count, items: { type: "object", additionalProperties: false, required: ["videoId", "reason"], properties: { videoId: id, reason: text(240) } } });
  return {
    type: "object", additionalProperties: false, required: ["summary", "runFirst", "adSets", "pause", "skip"],
    properties: {
      summary: text(700), runFirst: reasoned(pickCount),
      adSets: { type: "array", maxItems: 3, items: { type: "object", additionalProperties: false, required: ["name", "idea", "videoIds"], properties: { name: text(60), idea: text(200), videoIds: { type: "array", minItems: 1, maxItems: pickCount, items: id } } } },
      pause: reasoned(videoIds.length), skip: reasoned(videoIds.length)
    }
  } as const;
}

export function scriptFixSchema(sceneCount: number) {
  return {
    type: "object", additionalProperties: false, required: ["hookText", "voiceover", "ctaText", "hookPosition", "hookBand", "scenes", "adCopy", "changes", "byHand"],
    properties: {
      hookText: text(60), voiceover: text(900), ctaText: text(40),
      hookPosition: { type: "string", enum: [...HOOK_POSITIONS] }, hookBand: { type: "boolean" },
      scenes: { type: "array", minItems: sceneCount, maxItems: sceneCount, items: { type: "object", additionalProperties: false,
        required: ["caption", "voiceLine", "durationMs", "motion", "focusX", "focusY", "pictureChange", "photoNumber", "imagePrompt"],
        properties: {
          caption: text(80), voiceLine: text(300), durationMs: { type: "integer", minimum: 1000, maximum: 15000 },
          motion: { type: "string", enum: [...VIDEO_PLAN_MOTIONS] }, focusX: { type: "number" }, focusY: { type: "number" },
          pictureChange: { type: "string", enum: ["KEEP", "NEW_AI_IMAGE"] }, photoNumber: { type: "integer" }, imagePrompt: text(1200)
        } } },
      adCopy: { type: "object", additionalProperties: false, required: ["primaryText", "headline"], properties: { primaryText: text(600), headline: text(60) } },
      changes: lines(8, 320), byHand: lines(4, 320)
    }
  } as const;
}

/**
 * Shortens free text Claude wrote past a limit (the API sends limits as hints only), and drops extra items of
 * lists without a minimum. Lists with a minimum (such as the scenes) and everything else stay strictly checked.
 */
export function fitToSchema(value: unknown, schema: Readonly<Record<string, unknown>>): unknown {
  if (typeof value === "string" && typeof schema.maxLength === "number" && value.length > schema.maxLength && !schema.enum) {
    const max = schema.maxLength;
    const cut = value.slice(0, max - 1);
    const space = cut.lastIndexOf(" ");
    return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === "object") {
    const items = value.map((item) => fitToSchema(item, schema.items as Readonly<Record<string, unknown>>));
    return typeof schema.maxItems === "number" && schema.minItems === undefined ? items.slice(0, schema.maxItems) : items;
  }
  if (value && typeof value === "object" && !Array.isArray(value) && schema.properties && typeof schema.properties === "object") {
    const properties = schema.properties as Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, properties[key] ? fitToSchema(item, properties[key]!) : item]));
  }
  return value;
}

type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number };
export type ManagerCallUsage = Readonly<Usage & { model: string; costUsd: number }>;
const cost = (usage: Usage) => Math.round(((usage.inputTokens * PRICE_IN + usage.outputTokens * PRICE_OUT + usage.cacheReadTokens * PRICE_CACHE_READ) / 1_000_000) * 10_000) / 10_000;

/** What the manager sees of one video's results: totals and the last 7 days, when the video ran as an ad. */
export type ManagerResults = Readonly<{ ads: number; lifetime?: MetaAdMetrics; last7Days?: MetaAdMetrics; currency?: string }>;
export type ManagerVideoInput = Readonly<{
  product: Readonly<{ name: string; facts: readonly string[]; focus?: string }>;
  plan: VideoPlan; durationMs?: number; results?: ManagerResults;
  frames: readonly Readonly<{ atMs: number; jpeg: Uint8Array }>[];
}>;
export type ManagerChoiceInput = Readonly<{
  product: Readonly<{ name: string }>; pickCount: number;
  videos: readonly Readonly<{ videoId: string; title: string; format?: string; hookType?: string; durationMs?: number; notes: VideoManagerNotes; results?: ManagerResults }>[];
}>;

export type ManagerBriefInput = Readonly<{
  product: Readonly<{ name: string; facts: readonly string[]; focus?: string }>;
  brief: CreativeBrief; videoCount: number; targetSeconds: number; winnerName?: string; pastResults?: ProductLearnings;
}>;
export type ManagerFactInput = Readonly<{
  product: Readonly<{ name: string; description: string; facts: readonly string[] }>;
  photos: readonly Readonly<{ label?: string; jpeg: Uint8Array }>[];
  videos: readonly Readonly<{ videoId: string; plan: VideoPlan; made: boolean }>[];
}>;
export type ManagerPlanInput = Readonly<{
  product: Readonly<{ name: string; facts: readonly string[]; focus?: string }>;
  plan: VideoPlan; targetDurationMs: number; before: ScriptText; pastResults?: ProductLearnings;
  photos: readonly Readonly<{ id: string; label?: string; jpeg?: Uint8Array }>[];
  sceneStills: readonly (Uint8Array | undefined)[];
}>;

export type ManagerFixInput = Readonly<{
  product: Readonly<{ name: string; facts: readonly string[]; focus?: string }>;
  plan: VideoPlan; targetDurationMs: number; notes: VideoManagerNotes; results?: ManagerResults; pastResults?: ProductLearnings;
  /** The plan as it is now, pictures included (scriptTextOf). */
  before: ScriptText;
  /** The store's product photos, in order (shown to Claude as photo 1, 2, ...); jpeg absent when one could not be read. */
  photos: readonly Readonly<{ id: string; label?: string; jpeg?: Uint8Array }>[];
  /** The picture each scene shows now (a still), in scene order. */
  sceneStills: readonly (Uint8Array | undefined)[];
}>;

/** The Marketing Manager: one Claude call per video (stills + script + results), then one call to choose. Retries are off: each call is paid. */
export class ClaudeMarketingManager {
  private readonly client: Anthropic;
  constructor(private readonly config: Readonly<{ apiKey: string; model: string; effort?: ClaudeEffort; timeoutMs?: number }>, client?: Anthropic) {
    if (!config.apiKey) throw new DomainError("CLAUDE_CONFIGURATION_MISSING", "ANTHROPIC_API_KEY is required for the Marketing Manager.");
    this.client = client ?? new Anthropic({ apiKey: config.apiKey, maxRetries: 0 });
  }

  get model() { return this.config.model; }

  private async call<T>(system: string, content: Anthropic.ContentBlockParam[], schema: Readonly<Record<string, unknown>>, maxTokens: number): Promise<Readonly<{ value: T; usage: ManagerCallUsage }>> {
    const message = await this.client.messages.create({
      model: this.config.model, max_tokens: maxTokens, system,
      messages: [{ role: "user", content }],
      output_config: { effort: this.config.effort ?? "medium", format: { type: "json_schema" as const, schema: toClaudeSchema(schema) } }
    }, { timeout: this.config.timeoutMs ?? 300_000 });
    const raw = message.usage as unknown as Record<string, number | undefined>;
    const usage: Usage = { inputTokens: (raw.input_tokens ?? 0) + (raw.cache_creation_input_tokens ?? 0), outputTokens: raw.output_tokens ?? 0, cacheReadTokens: raw.cache_read_input_tokens ?? 0 };
    if (message.stop_reason === "refusal") throw new DomainError("CLAUDE_REFUSED", "Claude declined to review this.");
    if (message.stop_reason === "max_tokens") throw new DomainError("MARKETING_REVIEW_INCOMPLETE", "Claude stopped before finishing the review.");
    const output = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
    let parsed: unknown;
    try { parsed = JSON.parse(output); } catch { throw new DomainError("MARKETING_REVIEW_INVALID", "Claude returned a review that could not be read."); }
    parsed = fitToSchema(parsed, schema);
    const violation = schemaViolation(parsed, schema);
    if (violation) throw new DomainError("MARKETING_REVIEW_INVALID", `Claude's review was outside the allowed format: ${violation}.`);
    return { value: parsed as T, usage: { model: this.config.model, ...usage, costUsd: cost(usage) } };
  }

  async reviewVideo(input: ManagerVideoInput): Promise<Readonly<{ notes: VideoManagerNotes; usage: ManagerCallUsage }>> {
    if (!input.frames.length) throw new DomainError("VIDEO_FRAMES_FAILED", "No stills could be taken from this video.");
    const plan = input.plan;
    const brief = {
      product: { name: input.product.name, facts: input.product.facts.slice(0, 40), ...(input.product.focus ? { focus: input.product.focus.slice(0, 600) } : {}) },
      video: {
        title: plan.title, format: plan.format, angle: plan.angle, hookType: plan.hookType, onScreenHook: plan.hookText, voiceover: plan.voiceover, callToAction: plan.ctaText,
        seconds: input.durationMs ? Math.round(input.durationMs / 100) / 10 : undefined,
        adText: plan.adCopy ? { primaryText: plan.adCopy.primaryTexts[0], headline: plan.adCopy.headlines[0], button: plan.adCopy.callToAction } : undefined,
        writerReview: plan.review?.checks
      },
      results: input.results ?? "This video has not run as an ad yet."
    };
    const content: Anthropic.ContentBlockParam[] = [{ type: "text", text: JSON.stringify(brief) }];
    for (const frame of input.frames.slice(0, 10)) {
      content.push({ type: "text", text: `Still at ${(frame.atMs / 1000).toFixed(1)} s` });
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from(frame.jpeg).toString("base64") } });
    }
    const { value, usage } = await this.call<VideoManagerNotes>(MANAGER_VIDEO_SYSTEM, content, videoNotesSchema, 4_000);
    return { notes: value, usage };
  }

  /** Rewrites a video's script from the review's notes. Same scenes and pictures; only text and scene lengths change. */
  /** Comments on a creative brief's angles and hooks before the owner keeps angles. Words only. */
  async reviewBrief(input: ManagerBriefInput): Promise<Readonly<{ summary: string; angles: readonly Readonly<{ angleId: string; verdict: BriefAngleVerdict; reason: string; betterHook?: string }>[]; missing: readonly string[]; usage: ManagerCallUsage }>> {
    const ids = input.brief.angles.map((angle) => angle.id);
    if (!ids.length) throw new DomainError("CREATIVE_BRIEF_INVALID", "This brief has no angles to review.");
    const payload = {
      product: { name: input.product.name, facts: input.product.facts.slice(0, 40), ...(input.product.focus ? { focus: input.product.focus.slice(0, 600) } : {}) },
      videosToMake: input.videoCount, secondsEach: input.targetSeconds, ...(input.winnerName ? { winnerItLearnsFrom: input.winnerName } : {}),
      brief: input.brief, ...(input.pastResults ? { pastResults: input.pastResults } : {})
    };
    type Answer = { summary: string; angles: { angleId: string; verdict: BriefAngleVerdict; reason: string; betterHook: string }[]; missing: string[] };
    const { value, usage } = await this.call<Answer>(MANAGER_BRIEF_SYSTEM, [{ type: "text", text: JSON.stringify(payload) }], briefReviewSchema(ids), 4_000);
    const seen = new Set<string>();
    const angles = value.angles.filter((angle) => !seen.has(angle.angleId) && seen.add(angle.angleId))
      .map((angle) => ({ angleId: angle.angleId, verdict: angle.verdict, reason: angle.reason, ...(angle.betterHook.trim() ? { betterHook: angle.betterHook.trim() } : {}) }));
    return { summary: value.summary, angles, missing: value.missing, usage };
  }

  /** Checks a product's plans and videos against its facts and store photos; returns only those with contradictions. */
  async checkFacts(input: ManagerFactInput): Promise<Readonly<{ summary: string; videos: readonly Readonly<{ videoId: string; problems: readonly string[] }>[]; usage: ManagerCallUsage }>> {
    const ids = input.videos.map((video) => video.videoId);
    if (!ids.length) throw new DomainError("FACT_CHECK_NOTHING", "This product has no plans or videos to check.");
    const payload = {
      product: { name: input.product.name, description: input.product.description.slice(0, 5000), facts: input.product.facts.slice(0, 60) },
      videos: input.videos.map(({ videoId, plan, made }) => ({
        videoId, title: plan.title, made, onScreenHook: plan.hookText, voiceover: plan.voiceover, callToAction: plan.ctaText,
        scenes: plan.scenes.map((scene, index) => ({ scene: index + 1, caption: scene.caption, picture: scene.sceneVideoAssetId ? "an uploaded video clip" : scene.imagePrompt ? scene.imagePrompt.slice(0, 900) : "a store product photo as it is" })),
        adText: plan.adCopy ? { primaryText: plan.adCopy.primaryTexts[0] ?? "", headline: plan.adCopy.headlines[0] ?? "" } : undefined
      }))
    };
    const content: Anthropic.ContentBlockParam[] = [{ type: "text", text: JSON.stringify(payload) }];
    for (const [index, photo] of input.photos.slice(0, 4).entries()) content.push({ type: "text", text: `Store product photo ${index + 1}${photo.label ? ` (${photo.label.slice(0, 80)})` : ""}` }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from(photo.jpeg).toString("base64") } });
    type Answer = { summary: string; videos: { videoId: string; problems: string[] }[] };
    const { value, usage } = await this.call<Answer>(MANAGER_FACTS_SYSTEM, content, factCheckSchema(ids), 8_000);
    const seen = new Set<string>();
    const videos = value.videos.filter((video) => video.problems.length > 0 && !seen.has(video.videoId) && seen.add(video.videoId)).map((video) => ({ videoId: video.videoId, problems: video.problems }));
    return { summary: value.summary, videos, usage };
  }

  /** Reviews a written plan before its video is made: the script, and the pictures that already exist. */
  async reviewPlan(input: ManagerPlanInput): Promise<Readonly<{ notes: VideoManagerNotes; usage: ManagerCallUsage }>> {
    const plan = input.plan, photos = input.photos.slice(0, 10);
    const pictureOf = (picture: ScenePicture | undefined) => !picture ? "unknown" : picture.kind === "CLIP" ? "an uploaded video clip"
      : picture.kind === "AI_IMAGE" ? `an AI image (${picture.assetId ? "made" : "not made yet"}) from product photo ${photos.findIndex((photo) => photo.id === picture.photoAssetId) + 1 || "?"}: ${picture.prompt.slice(0, 400)}`
      : `product photo ${photos.findIndex((photo) => photo.id === picture.photoAssetId) + 1 || "(not in the list)"}${photos.find((photo) => photo.id === picture.photoAssetId)?.label ? ` (${photos.find((photo) => photo.id === picture.photoAssetId)!.label!.slice(0, 80)})` : ""}`;
    const payload = {
      product: { name: input.product.name, facts: input.product.facts.slice(0, 40), ...(input.product.focus ? { focus: input.product.focus.slice(0, 600) } : {}) },
      targetSeconds: input.targetDurationMs / 1000,
      plan: {
        title: plan.title, angle: plan.angle, format: plan.format, hookType: plan.hookType, onScreenHook: plan.hookText, voiceover: plan.voiceover, callToAction: plan.ctaText,
        scenes: plan.scenes.map((scene, index) => ({ scene: index + 1, caption: scene.caption, spokenLine: scene.voiceLine ?? "", seconds: scene.durationMs / 1000, motion: scene.motion, shot: scene.shotType ?? "", picture: pictureOf(input.before.scenes[index]?.picture) })),
        adText: plan.adCopy ? { primaryText: plan.adCopy.primaryTexts[0] ?? "", headline: plan.adCopy.headlines[0] ?? "" } : "none yet"
      },
      ...(input.pastResults ? { pastResults: input.pastResults } : {})
    };
    const content: Anthropic.ContentBlockParam[] = [{ type: "text", text: JSON.stringify(payload) }];
    for (const [index, still] of input.sceneStills.slice(0, plan.scenes.length).entries()) {
      if (still) content.push({ type: "text", text: `Scene ${index + 1} picture` }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from(still).toString("base64") } });
    }
    const { value, usage } = await this.call<VideoManagerNotes>(MANAGER_PLAN_SYSTEM, content, videoNotesSchema, 4_000);
    return { notes: value, usage };
  }

  async fixScript(input: ManagerFixInput): Promise<Readonly<{ after: ScriptText; changes: readonly string[]; byHand: readonly string[]; usage: ManagerCallUsage }>> {
    const plan = input.plan, before = input.before;
    if (before.scenes.length !== plan.scenes.length) throw new DomainError("SCRIPT_FIX_INVALID", "The plan's scenes changed while the fix was being written.");
    const photos = input.photos.slice(0, 10);
    const pictureOf = (picture: ScenePicture | undefined) => !picture ? "unknown" : picture.kind === "CLIP" ? "an uploaded video clip"
      : picture.kind === "AI_IMAGE" ? `an AI image made from product photo ${photos.findIndex((photo) => photo.id === picture.photoAssetId) + 1 || "?"}: ${picture.prompt.slice(0, 400)}`
      : `product photo ${photos.findIndex((photo) => photo.id === picture.photoAssetId) + 1 || "(not in the list)"}`;
    const brief = {
      product: { name: input.product.name, facts: input.product.facts.slice(0, 40), ...(input.product.focus ? { focus: input.product.focus.slice(0, 600) } : {}) },
      targetSeconds: input.targetDurationMs / 1000,
      plan: {
        title: plan.title, angle: plan.angle, format: plan.format, onScreenHook: plan.hookText, hookPosition: before.hookPosition ?? "TOP", hookBand: before.hookBand === true,
        voiceover: plan.voiceover, callToAction: plan.ctaText,
        scenes: plan.scenes.map((scene, index) => ({
          scene: index + 1, caption: scene.caption, spokenLine: scene.voiceLine ?? "", durationMs: scene.durationMs, motion: scene.motion,
          zoomPoint: { focusX: scene.focusX ?? 0.5, focusY: scene.focusY ?? 0.5 }, shot: scene.shotType ?? "", picture: pictureOf(before.scenes[index]?.picture)
        })),
        adText: plan.adCopy ? { primaryText: plan.adCopy.primaryTexts[0] ?? "", headline: plan.adCopy.headlines[0] ?? "" } : "none yet"
      },
      review: { verdict: input.notes.verdict, score: input.notes.score, summary: input.notes.summary, checks: input.notes.checks, mustFix: input.notes.mustFix, shouldFix: input.notes.shouldFix, strengths: input.notes.strengths },
      ...(input.results ? { results: input.results } : {}), ...(input.pastResults ? { pastResults: input.pastResults } : {})
    };
    const content: Anthropic.ContentBlockParam[] = [{ type: "text", text: JSON.stringify(brief) }];
    const image = (jpeg: Uint8Array): Anthropic.ContentBlockParam => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from(jpeg).toString("base64") } });
    for (const [index, photo] of photos.entries()) if (photo.jpeg) content.push({ type: "text", text: `Store product photo ${index + 1}${photo.label ? ` (${photo.label.slice(0, 80)})` : ""}` }, image(photo.jpeg));
    for (const [index, still] of input.sceneStills.slice(0, plan.scenes.length).entries()) if (still) content.push({ type: "text", text: `Scene ${index + 1} picture now` }, image(still));
    const schema = scriptFixSchema(plan.scenes.length);
    type SceneAnswer = { caption: string; voiceLine: string; durationMs: number; motion: (typeof VIDEO_PLAN_MOTIONS)[number]; focusX: number; focusY: number; pictureChange: "KEEP" | "NEW_AI_IMAGE"; photoNumber: number; imagePrompt: string };
    type Answer = { hookText: string; voiceover: string; ctaText: string; hookPosition: (typeof HOOK_POSITIONS)[number]; hookBand: boolean; scenes: SceneAnswer[]; adCopy: { primaryText: string; headline: string }; changes: string[]; byHand: string[] };
    const { value, usage } = await this.call<Answer>(MANAGER_FIX_SYSTEM, content, schema, 10_000);
    if (!value.voiceover.trim()) throw new DomainError("MARKETING_REVIEW_INVALID", "Claude returned a script without a voiceover.");
    const byHand = [...value.byHand];
    const clamp = (number: number) => Math.round(Math.min(1, Math.max(0, Number.isFinite(number) ? number : 0.5)) * 1000) / 1000;
    const scenes = value.scenes.map((scene, index) => {
      const old = before.scenes[index]!;
      const chosen = scene.photoNumber >= 1 && scene.photoNumber <= photos.length ? photos[scene.photoNumber - 1]!.id : undefined;
      const oldPhoto = old.picture && old.picture.kind !== "CLIP" ? old.picture.photoAssetId : photos[0]?.id;
      let picture = old.picture;
      // Square store photos are never put in a scene as they are; a picture change is always a new vertical AI image.
      if (scene.pictureChange === "NEW_AI_IMAGE") {
        const reference = chosen ?? oldPhoto;
        if (scene.imagePrompt.trim() && reference) picture = { kind: "AI_IMAGE", prompt: scene.imagePrompt.trim(), photoAssetId: reference };
        else byHand.push(`Scene ${index + 1}: make a new picture.`);
      }
      const focusX = clamp(scene.focusX), focusY = clamp(scene.focusY);
      return {
        caption: scene.caption, ...(scene.voiceLine ? { voiceLine: scene.voiceLine } : {}), durationMs: scene.durationMs, motion: scene.motion,
        ...(focusX !== 0.5 || focusY !== 0.5 ? { focusX, focusY } : {}), ...(picture ? { picture } : {})
      };
    });
    const after: ScriptText = {
      hookText: value.hookText, voiceover: value.voiceover, ctaText: value.ctaText,
      ...(value.hookPosition !== "TOP" ? { hookPosition: value.hookPosition } : {}), ...(value.hookBand ? { hookBand: true } : {}),
      scenes, adCopy: value.adCopy
    };
    return { after, changes: value.changes, byHand, usage };
  }

  async choose(input: ManagerChoiceInput): Promise<Readonly<{ picks: ManagerPicks; usage: ManagerCallUsage }>> {
    const ids = input.videos.map((video) => video.videoId);
    if (!ids.length) throw new DomainError("MARKETING_REVIEW_NO_VIDEOS", "There are no reviewed videos to choose from.");
    const pickCount = Math.max(1, Math.min(input.pickCount, ids.length));
    const schema = managerPicksSchema(ids, pickCount);
    const brief = { product: input.product.name, pickUpTo: pickCount, videos: input.videos.map((video) => ({ ...video, results: video.results ?? "not run yet" })) };
    const { value, usage } = await this.call<ManagerPicks>(MANAGER_PICKS_SYSTEM, [{ type: "text", text: JSON.stringify(brief) }], schema, 6_000);
    return { picks: value, usage };
  }
}
