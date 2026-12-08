/* eslint-disable @typescript-eslint/no-explicit-any */
import { createSign } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { DomainError } from "@koolezt/domain";
import type { AdResearchAnalysis, AdResearchSheetRow } from "@koolezt/domain";
import { schemaViolation, toClaudeSchema, type ClaudeEffort } from "./claude-creative.js";
import { TRUTH_RULES } from "./creative-contract.js";

export type GoogleServiceAccount = Readonly<{ client_email: string; private_key: string; token_uri?: string }>;
export type SheetTab = Readonly<{ title: string; rows: readonly (readonly string[])[] }>;

/** Reads every tab of one Google Sheet with a service account; the sheet is shared with its email (Viewer). */
export class GoogleSheetsReader {
  private token?: Readonly<{ value: string; expiresAt: number }>;
  constructor(private readonly config: Readonly<{ account: GoogleServiceAccount; spreadsheetId: string; fetch?: typeof fetch; now?: () => number }>) {
    if (!config.account.client_email || !config.account.private_key) throw new DomainError("GOOGLE_CONFIGURATION_MISSING", "The Google service account key is missing its email or private key.");
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(config.spreadsheetId)) throw new DomainError("GOOGLE_CONFIGURATION_MISSING", "AD_RESEARCH_SHEET_ID is not a Google Sheet ID.");
  }

  get email() { return this.config.account.client_email; }
  private get http() { return this.config.fetch ?? fetch; }
  private now() { return (this.config.now ?? Date.now)(); }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > this.now() + 60_000) return this.token.value;
    const issued = Math.floor(this.now() / 1000);
    const tokenUri = this.config.account.token_uri ?? "https://oauth2.googleapis.com/token";
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: this.config.account.client_email, scope: "https://www.googleapis.com/auth/spreadsheets.readonly", aud: tokenUri, iat: issued, exp: issued + 3600 })}`;
    const signature = createSign("RSA-SHA256").update(unsigned).sign(this.config.account.private_key).toString("base64url");
    const response = await this.http(tokenUri, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }).toString(), signal: AbortSignal.timeout(20_000) });
    const body = await response.json().catch(() => ({})) as { access_token?: string; expires_in?: number; error_description?: string };
    if (!response.ok || !body.access_token) throw new DomainError("GOOGLE_AUTH_FAILED", `Google sign-in failed: ${body.error_description ?? `HTTP ${response.status}`}`);
    this.token = { value: body.access_token, expiresAt: this.now() + (body.expires_in ?? 3600) * 1000 };
    return body.access_token;
  }

  private async get(url: string): Promise<Record<string, any>> {
    const response = await this.http(url, { headers: { authorization: `Bearer ${await this.accessToken()}` }, signal: AbortSignal.timeout(60_000) });
    const body = await response.json().catch(() => ({})) as Record<string, any>;
    if (!response.ok) {
      const hint = response.status === 403 || response.status === 404 ? ` Share the sheet with ${this.email} as Viewer.` : "";
      throw new DomainError("GOOGLE_SHEET_UNAVAILABLE", `Google Sheets: ${body.error?.message ?? `HTTP ${response.status}`}.${hint}`.slice(0, 500));
    }
    return body;
  }

  async readTabs(): Promise<readonly SheetTab[]> {
    const base = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(this.config.spreadsheetId)}`;
    const meta = await this.get(`${base}?fields=sheets.properties.title`);
    const titles: string[] = (meta.sheets ?? []).map((sheet: any) => String(sheet.properties?.title ?? "")).filter(Boolean);
    if (!titles.length) return [];
    const ranges = titles.map((title) => `ranges=${encodeURIComponent(`'${title.replace(/'/g, "''")}'!A1:Z500`)}`).join("&");
    const values = await this.get(`${base}/values:batchGet?${ranges}&valueRenderOption=FORMATTED_VALUE`);
    return titles.map((title, index) => ({ title, rows: ((values.valueRanges?.[index]?.values ?? []) as unknown[][]).map((row) => row.map((cell) => String(cell ?? ""))) }));
  }
}

export type ResearchProduct = Readonly<{ id: string; name: string; description: string; focus?: string }>;

// Structured outputs do not enforce length or item limits, so each description states its limit in words.
const text = (description: string, maxLength: number) => ({ type: "string", description: `${description}. At most ${maxLength} characters.`, minLength: 1, maxLength });
const analysisSchema = (productIds: readonly string[]) => ({
  type: "object", additionalProperties: false,
  required: ["whyItWorks", "hook", "angle", "emotion", "audience", "productId", "productIdea", "hookLines", "primaryText", "headline", "watchOut"],
  properties: {
    whyItWorks: { type: "array", minItems: 2, maxItems: 4, description: "2 to 4 short reasons (never more than 4) this ad most likely keeps selling, each tied to something in the ad", items: text("One reason, one sentence", 220) },
    hook: text("What stops the scroll in the first seconds and why it works, in 1-2 short sentences", 260),
    angle: text("The selling angle in a few words, e.g. 'Grief comfort keepsake'", 80),
    emotion: text("The main emotion it plays on", 60),
    audience: text("Who it is aimed at", 120),
    productId: { type: "string", enum: [...productIds, "none"], description: "The Koolezt product this idea fits best, or none" },
    productIdea: text("How to use this winning idea for that Koolezt product: the scene, the hook and the offer, in 2-4 sentences, ready as a video brief", 700),
    hookLines: { type: "array", minItems: 3, maxItems: 5, description: "3 to 5 opening lines or on-screen texts (never more than 5) for our product in the same style, each at most 12 words", items: text("One hook line", 90) },
    primaryText: text("Facebook primary text for our product in the same style", 400),
    headline: text("Ad headline for our product", 40),
    watchOut: text("What not to copy: the competitor's brand, claims we cannot make, or Meta policy risks, in 1-2 short sentences", 260)
  }
});

/** Shortens note text that only a person reads: at the last sentence end that keeps at least half of it, else at a word, with an ellipsis. */
export function shortenNote(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  const window = trimmed.slice(0, maxLength);
  const sentenceEnd = Math.max(...[". ", "! ", "? "].map((mark) => window.lastIndexOf(mark)));
  if (sentenceEnd >= maxLength * 0.5) return window.slice(0, sentenceEnd + 1);
  const cut = trimmed.slice(0, maxLength - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space >= maxLength * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}\u2026`;
}

// Notes a person reads are shortened and extra list items dropped; ad-ready text (headline, primaryText, each hook line) is never cut.
const NOTE_LIMITS = { hook: 260, angle: 80, emotion: 60, audience: 120, productIdea: 700, watchOut: 260 } as const;

/** Brings Claude's notes within the limits where that loses nothing important; whatever is left is still checked strictly. */
export function fitResearchNotes(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  const notes: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  for (const [field, limit] of Object.entries(NOTE_LIMITS)) if (typeof notes[field] === "string") notes[field] = shortenNote(notes[field] as string, limit);
  if (Array.isArray(notes.whyItWorks)) notes.whyItWorks = notes.whyItWorks.slice(0, 4).map((reason) => (typeof reason === "string" ? shortenNote(reason, 220) : reason));
  if (Array.isArray(notes.hookLines)) notes.hookLines = notes.hookLines.slice(0, 5);
  return notes;
}

const SYSTEM = `You are a performance-marketing analyst for Koolezt, a US online shop. You study competitor ads that are still running in the US Meta Ad Library: an ad that keeps running for months is almost always profitable, and "Ad copies" above 1 means the advertiser is scaling it.
You get one researched ad (what our researcher saw; the video itself is not available, so the hook text may be thin) and the list of Koolezt products.
Explain why the ad most likely works, using only what is given. Never invent numbers, sales, likes or results.
Then adapt the winning idea, not the words, to the Koolezt product it fits best: write hook lines, a primary text and a headline in the same style for our product. If no product fits, use "none" and give the general lesson.
Rules for everything you write for Koolezt: never copy the competitor's text, brand or product names; ${TRUTH_RULES} The product list is the only source of facts about our products.`;

/** Claude's marketing notes for one researched ad: one paid call, never repeated automatically. */
export class ClaudeAdResearchAnalyst {
  private readonly client: Anthropic;
  constructor(private readonly config: Readonly<{ apiKey: string; model: string; effort?: ClaudeEffort; timeoutMs?: number }>, client?: Anthropic) {
    if (!config.apiKey) throw new DomainError("CLAUDE_CONFIGURATION_MISSING", "ANTHROPIC_API_KEY is required for Ad Research.");
    this.client = client ?? new Anthropic({ apiKey: config.apiKey, maxRetries: 0 });
  }

  async analyze(ad: AdResearchSheetRow, products: readonly ResearchProduct[]): Promise<AdResearchAnalysis> {
    const schema = analysisSchema(products.map((product) => product.id));
    const payload = {
      ad: { niche: ad.niche, advertiser: ad.advertiser, product: ad.product, runningSince: ad.runningSince, monthsRunning: ad.monthsRunning, adCopies: ad.adCopies, format: ad.videoLength, hookSeen: ad.hook, headline: ad.headline, primaryText: ad.mainText, landingPage: ad.landingPage, platforms: ad.platforms },
      kooleztProducts: products.map((product) => ({ id: product.id, name: product.name, facts: product.description.slice(0, 1500), ...(product.focus ? { focus: product.focus.slice(0, 500) } : {}) }))
    };
    const message = await this.client.beta.messages.create({
      model: this.config.model,
      max_tokens: 4000,
      system: SYSTEM,
      messages: [{ role: "user", content: JSON.stringify(payload) }],
      output_config: { effort: this.config.effort ?? "low", format: { type: "json_schema" as const, schema: toClaudeSchema(schema) } }
    }, { timeout: this.config.timeoutMs ?? 120_000 });
    if (message.stop_reason === "refusal") throw new DomainError("CLAUDE_REFUSED", "Claude declined to analyze this ad.");
    if (message.stop_reason === "max_tokens") throw new DomainError("AD_RESEARCH_INVALID", "Claude stopped before finishing the notes.");
    const output = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
    let parsed: unknown;
    try { parsed = JSON.parse(output); } catch { throw new DomainError("AD_RESEARCH_INVALID", "Claude returned notes that could not be read."); }
    parsed = fitResearchNotes(parsed);
    const violation = schemaViolation(parsed, schema);
    if (violation) throw new DomainError("AD_RESEARCH_INVALID", `Claude's notes were outside the allowed format: ${violation}.`);
    return parsed as AdResearchAnalysis;
  }
}
