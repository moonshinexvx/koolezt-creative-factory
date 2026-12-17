import Anthropic from "@anthropic-ai/sdk";
import { DomainError, MANAGER_CHECKS, MANAGER_VERDICTS } from "@koolezt/domain";
import type { ManagerPicks, MetaAdMetrics, VideoManagerNotes, VideoPlan } from "@koolezt/domain";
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
    strengths: lines(4, 160), mustFix: lines(4, 200), shouldFix: lines(4, 200)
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
