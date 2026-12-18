import Anthropic from "@anthropic-ai/sdk";
import { DomainError, MANAGER_CHECKS, MANAGER_VERDICTS } from "@koolezt/domain";
import type { ManagerPicks, MetaAdMetrics, ScriptText, VideoManagerNotes, VideoPlan } from "@koolezt/domain";
import { schemaViolation, toClaudeSchema, type ClaudeEffort } from "./claude-creative.js";

// Claude Opus 5.5 list prices (USD per million tokens), for the cost shown on each review.
const PRICE_IN = 4, PRICE_OUT = 20, PRICE_CACHE_READ = 0.2;

export const MANAGER_VIDEO_SYSTEM = `You are the Marketing Manager of Koolezt, a small US store selling personalized gifts (signs, wall art, ornaments) for pet lovers and families. You decide which short vertical video ads get money on Facebook and Instagram.

You get one finished ad video: stills taken across it (the first three are the hook: 0 s, 0.7 s, 1.5 s), its script (voiceover, on-screen hook, call to action), its ad text, the product's facts, and, when the ad already ran, its real Meta results.

Judge it like a media buyer about to spend money:
- hook: would the first 1-2 seconds stop a scrolling dog or cat owner? Is something happening, a face, a question, the product?
- product: is the real product clearly visible and recognisable, and is the personalization (names, breed, photo) obvious?
- message: one clear reason to buy, and a call to action that fits.
- watchability: pacing, captions readable on a phone, nothing cut off or covering the product.
- risk: claims that are not in the product facts, anything Meta could reject, anything that looks fake.
Rate each STRONG, OK or WEAK.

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

export const MANAGER_FIX_SYSTEM = `You are the Marketing Manager of Koolezt, a small US store selling personalized gifts for pet lovers and families. You reviewed one finished short vertical video ad and wrote what must and should be fixed. Now rewrite its script so the remade video fixes those problems.

You get the product's facts, the current script (on-screen hook, voiceover, call to action, each scene's caption, spoken line, length and what the scene shows) and your review.

Rules:
- Fix every "must fix" item the script can fix, then the "should fix" items. Keep what already works; do not rewrite for the sake of it.
- Keep the same scenes in the same order: the pictures and clips stay. You may change each scene's caption, spoken line and length (1000-15000 ms). Scene lengths must add up to about the target length.
- The voiceover is what is spoken, start to finish; keep it speakable in the target length (about 2.5 words a second) and make each scene's spoken line the part of the voiceover heard during that scene.
- The on-screen hook is at most 60 characters, the call to action at most 40, captions at most 80, the voiceover at most 900.
- Use only the product facts. Never invent a material, size, price, discount, review or claim.
- Ad text: one primary text (at most 600 characters) and one headline (at most 60), in the same voice.
- changes: each change in a few plain words and why (for example "Hook now names the gift in the first second: the review said the opening was slow").
- byHand: problems a script change cannot solve, such as a photo that hides the product or a scene that needs a different picture, said as a clear instruction. Empty when there are none.`;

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
    type: "object", additionalProperties: false, required: ["hookText", "voiceover", "ctaText", "scenes", "adCopy", "changes", "byHand"],
    properties: {
      hookText: text(60), voiceover: text(900), ctaText: text(40),
      scenes: { type: "array", minItems: sceneCount, maxItems: sceneCount, items: { type: "object", additionalProperties: false, required: ["caption", "voiceLine", "durationMs"], properties: { caption: text(80), voiceLine: text(300), durationMs: { type: "integer", minimum: 1000, maximum: 15000 } } } },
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

export type ManagerFixInput = Readonly<{
  product: Readonly<{ name: string; facts: readonly string[]; focus?: string }>;
  plan: VideoPlan; targetDurationMs: number; notes: VideoManagerNotes; results?: ManagerResults;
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
  async fixScript(input: ManagerFixInput): Promise<Readonly<{ after: ScriptText; changes: readonly string[]; byHand: readonly string[]; usage: ManagerCallUsage }>> {
    const plan = input.plan;
    const brief = {
      product: { name: input.product.name, facts: input.product.facts.slice(0, 40), ...(input.product.focus ? { focus: input.product.focus.slice(0, 600) } : {}) },
      targetSeconds: input.targetDurationMs / 1000,
      script: {
        title: plan.title, angle: plan.angle, format: plan.format, onScreenHook: plan.hookText, voiceover: plan.voiceover, callToAction: plan.ctaText,
        scenes: plan.scenes.map((scene, index) => ({ scene: index + 1, shows: scene.shotType ?? scene.imagePrompt?.slice(0, 300) ?? "product photo", caption: scene.caption, spokenLine: scene.voiceLine ?? "", durationMs: scene.durationMs })),
        adText: plan.adCopy ? { primaryText: plan.adCopy.primaryTexts[0] ?? "", headline: plan.adCopy.headlines[0] ?? "" } : "none yet"
      },
      review: { verdict: input.notes.verdict, score: input.notes.score, summary: input.notes.summary, checks: input.notes.checks, mustFix: input.notes.mustFix, shouldFix: input.notes.shouldFix, strengths: input.notes.strengths },
      ...(input.results ? { results: input.results } : {})
    };
    const schema = scriptFixSchema(plan.scenes.length);
    type Answer = { hookText: string; voiceover: string; ctaText: string; scenes: { caption: string; voiceLine: string; durationMs: number }[]; adCopy: { primaryText: string; headline: string }; changes: string[]; byHand: string[] };
    const { value, usage } = await this.call<Answer>(MANAGER_FIX_SYSTEM, [{ type: "text", text: JSON.stringify(brief) }], schema, 8_000);
    if (!value.voiceover.trim()) throw new DomainError("MARKETING_REVIEW_INVALID", "Claude returned a script without a voiceover.");
    const after: ScriptText = {
      hookText: value.hookText, voiceover: value.voiceover, ctaText: value.ctaText,
      scenes: value.scenes.map((scene) => ({ caption: scene.caption, ...(scene.voiceLine ? { voiceLine: scene.voiceLine } : {}), durationMs: scene.durationMs })),
      adCopy: value.adCopy
    };
    return { after, changes: value.changes, byHand: value.byHand, usage };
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
