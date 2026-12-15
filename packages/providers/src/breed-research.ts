import Anthropic from "@anthropic-ai/sdk";
import { BREED_FACT_TOPICS, DomainError } from "@koolezt/domain";
import type { BreedResearchDraft, BreedResearchUsage, BreedSource, BreedSpecies, FreePhoto, IdeaPlan } from "@koolezt/domain";
import { schemaViolation, toClaudeSchema, type ClaudeEffort } from "./claude-creative.js";
import { TRUTH_RULES } from "./creative-contract.js";

export type BreedResearchProduct = Readonly<{ id: string; name: string; description: string }>;

/** A failed research run still reports what it used, so the app can show what was spent. */
export class BreedResearchError extends DomainError {
  constructor(code: string, message: string, public readonly usage: BreedResearchUsage) { super(code, message); }
}

const animal = (species: BreedSpecies) => (species === "DOG" ? "dog" : "cat");
/** Finds free-licence photos (Wikimedia Commons); see CommonsPhotoFinder. */
export type FreePhotoFinder = Readonly<{ find(terms: readonly string[]): Promise<readonly FreePhoto[]> }>;
const MAX_SOURCES = 60;
const MAX_NOTES = 40_000;
const MAX_PAUSES = 3;

export const BREED_RESEARCH_SYSTEM = `You are the Marketing Agent for Koolezt, a US online shop of pet-themed gifts. You research one breed for three 15-second fact videos that people will share, so every fact must be right and there must be enough of them for three videos.
Use web_search and web_fetch. Good sources: breed registries and clubs (AKC, The Kennel Club, FCI, CFA, TICA), veterinary schools and vet hospitals, and encyclopedias. Pet blogs and animal fact sites often contradict themselves: use them only to find leads and confirm the fact on a good source.
Cover these topics: origin, history, size and weight, lifespan, coat, temperament, care, health, and several surprising fun facts. Confirm each claim on two different websites where you can.
Write notes in your own words, topic by topic, and after each claim the URL of every page that states it. Write numbers exactly as each page gives them, with units. Where pages disagree, say so and give each version with its URL.
Never fill a gap from memory: a claim without a page you found or opened does not count. Health: say what the breed is prone to; never diagnose or promise. Do not copy sentences from the pages.`;

export const BREED_SHEET_SYSTEM = `You turn the Marketing Agent's research notes on one breed into a fact sheet and three 15-second video scripts.
Facts: 12 to 20 facts across the topics, each one short sentence in your own words, with an id f1, f2, ... For sourceUrls give only pages from the list whose notes support that fact.
agreement: AGREE only when pages on two different websites state the same thing (numbers must overlap); DISAGREE when the pages conflict (give each version in note); ONE_SOURCE otherwise. Never mark AGREE on hope: a later check rejects it.
Three scripts, one video each, about 15 seconds (35 spoken words) each. Together they should cover the breed, so each has its own angle (for example where they come from, what living with one is like, surprising facts) and never repeats a fact another script uses. The most surprising facts go first.
- angle: what this video is about, in a few words;
- hook: a question or tease that stops the scroll, at most 10 words, with no fact claims;
- beats: 3 or 4 lines, one fact each, at most 12 words, and factIds lists the AGREE facts the line uses; never use a DISAGREE or ONE_SOURCE fact, and never a fact another script uses;
- ending: at most 10 words, inviting a comment or a follow. Only when a Koolezt product clearly suits owners of this breed, point to it softly and give its productId; otherwise productId is "none".
${TRUTH_RULES} The product list is the only source of facts about Koolezt products; breed facts come only from the notes.`;

export const IDEA_PLAN_SYSTEM = `You are the Marketing Agent of Koolezt, a small online shop that also runs social pages (pets, farm life, local history and more). The owner gives you an idea for a short video series. Plan it before any research is paid for.
Write a plan the owner can approve or edit:
- title: a short name for the series (at most 60 characters);
- summary: what the series is about and why people will watch and share it, in 1 or 2 sentences;
- audience: who it is for;
- language: the language of the videos, as the owner asked; English when the owner did not say;
- tone: how it should feel (for example warm and fun, calm and respectful);
- videos: 1 to 5 videos of about 15 to 20 seconds each (3 when the owner did not say), each with its own angle and one sentence on what it shows, never overlapping;
- research: 3 to 8 questions the web research must answer so every line of every video is a checked fact;
- sources: the kinds of websites to trust for this topic (for example universities, government and extension services, museums, encyclopedias, established newspapers) and what to avoid;
- photos: true only when real photos would help and free-licence ones are likely to exist (real places, history, nature, farming, animals); false for abstract topics;
- voice: how the voice-over should sound, in one sentence.
The videos are papercut animations: paper scenes, with free-licence photos in paper frames when photos is true. Never plan claims about Koolezt products beyond the product list. Do not plan anything unsafe, hateful or misleading.`;

export const IDEA_RESEARCH_SYSTEM = `You are the Marketing Agent of Koolezt. You research the topic of an approved plan for a short video series that people will share, so every fact must be right and there must be enough of them for every planned video.
Use web_search and web_fetch. Trust the kinds of sources the plan names; blogs, forums and content farms only give leads: confirm the fact on a good source. Search in the local language as well as English when the topic is local.
Answer the plan's research questions and find facts for every planned video. Confirm each claim on two different websites where you can.
Write notes in your own words, topic by topic, and after each claim the URL of every page that states it. Write numbers and dates exactly as each page gives them, with units. Where pages disagree, say so and give each version with its URL. Never fill a gap from memory. Health, money and safety: state what sources say; never diagnose, advise or promise. War and politics: neutral words, no praise or blame, no graphic detail.
When the plan asks for photos, end the notes with one line that starts "COMMONS SEARCH:" followed by up to 6 short English search terms separated by " | " for finding free photos of the topic on Wikimedia Commons (places with their English spelling, events with their years, animals, objects), for example "COMMONS SEARCH: Haiphong 1967 | dairy cows grazing | Operation End Sweep".`;

export const IDEA_SHEET_SYSTEM = `You turn the Marketing Agent's research notes into a fact sheet and the short video scripts of an approved plan, in the plan's language.
Facts: 12 to 20 facts, each one short sentence in your own words, with an id f1, f2, ... and a topic of 1 to 3 words. For sourceUrls give only pages from the list whose notes support that fact.
agreement: AGREE only when pages on two different websites state the same thing (numbers and dates must match); DISAGREE when the pages conflict (give each version in note); ONE_SOURCE otherwise. Never mark AGREE on hope: a later check rejects it.
Scripts: exactly one per planned video, in the plan's order, on that video's angle and in the plan's tone, never repeating a fact another script uses. About 15 to 20 seconds each.
- angle: the planned angle, in a few words;
- hook: a question or tease that stops the scroll, at most 10 words, with no fact claims;
- beats: 3 or 4 lines, one fact each, at most 16 words, and factIds lists the AGREE facts the line uses; never use a DISAGREE or ONE_SOURCE fact, and never a fact another script uses;
- photo: the id of one photo from the photo list that truly shows what the line talks about, judged only from the photo's description and date; otherwise "none". Never let a photo suggest it shows something it does not. Each photo at most once in all scripts;
- photoCaption: when a photo is chosen, what, where and when from that photo's own description and date, at most 50 characters (for example "Hải Phòng port from the air, 1967"); otherwise an empty string;
- ending: at most 10 words, inviting a comment or a follow. Only when a Koolezt product clearly suits the audience, point to it softly and give its productId; otherwise productId is "none".
${TRUTH_RULES} Facts about the topic come only from the notes; facts about Koolezt products only from the product list.`;

const text = (description: string, maxLength: number) => ({ type: "string", description: `${description}. At most ${maxLength} characters.`, maxLength });
const scriptSchema = (productIds: readonly string[], photoIds?: readonly string[]) => ({
  type: "object", additionalProperties: false, required: ["angle", "hook", "beats", "ending", "productId"],
  properties: {
    angle: text("What this video is about, a few words", 60),
    hook: text("At most 10 words, no fact claims", 80),
    beats: {
      type: "array", minItems: 3, maxItems: 4, description: "3 or 4 lines",
      items: photoIds
        ? { type: "object", additionalProperties: false, required: ["text", "factIds", "photo", "photoCaption"], properties: { text: text("One fact, at most 16 words", 130), factIds: { type: "array", minItems: 1, maxItems: 3, items: { type: "string" } }, photo: { type: "string", enum: [...photoIds, "none"] }, photoCaption: text("Place and year from the photo's description and date, or empty", 60) } }
        : { type: "object", additionalProperties: false, required: ["text", "factIds"], properties: { text: text("One fact, at most 12 words", 100), factIds: { type: "array", minItems: 1, maxItems: 3, items: { type: "string" } } } }
    },
    ending: text("At most 10 words", 90),
    productId: { type: "string", enum: [...productIds, "none"] }
  }
});
export const breedSheetSchema = (sourceUrls: readonly string[], productIds: readonly string[], idea?: Readonly<{ photoIds: readonly string[]; videos: number }>) => ({
  type: "object", additionalProperties: false, required: ["facts", "scripts"],
  properties: {
    facts: {
      type: "array", minItems: 12, maxItems: 20, description: "12 to 20 facts",
      items: {
        type: "object", additionalProperties: false, required: ["id", "topic", "fact", "sourceUrls", "agreement", "note"],
        properties: {
          id: text("f1, f2, ...", 6), topic: idea ? text("1 to 3 words", 24) : { type: "string", enum: [...BREED_FACT_TOPICS] }, fact: text("One short sentence in your own words", 200),
          sourceUrls: { type: "array", minItems: 1, maxItems: 4, description: "Pages that support it (1 to 4)", items: { type: "string", enum: [...sourceUrls] } },
          agreement: { type: "string", enum: ["AGREE", "DISAGREE", "ONE_SOURCE"] },
          note: text("For DISAGREE each version and where; otherwise an empty string", 240)
        }
      }
    },
    scripts: idea
      ? { type: "array", minItems: 1, maxItems: idea.videos, description: `Exactly ${idea.videos} script${idea.videos === 1 ? "" : "s"}, one per planned video, each on different facts`, items: scriptSchema(productIds, idea.photoIds) }
      : { type: "array", minItems: 3, maxItems: 3, description: "Exactly 3 scripts, each on different facts", items: scriptSchema(productIds) }
  }
});

export const ideaPlanSchema = {
  type: "object", additionalProperties: false, required: ["title", "summary", "audience", "language", "tone", "videos", "research", "sources", "photos", "voice"],
  properties: {
    title: text("A short name for the series", 60), summary: text("1 or 2 sentences", 400), audience: text("Who it is for", 200), language: text("The language of the videos", 30), tone: text("How it should feel", 120),
    videos: { type: "array", minItems: 1, maxItems: 5, description: "1 to 5 videos", items: { type: "object", additionalProperties: false, required: ["angle", "idea"], properties: { angle: text("The video's angle, a few words", 60), idea: text("One sentence on what it shows", 300) } } },
    research: { type: "array", minItems: 3, maxItems: 8, description: "3 to 8 research questions", items: text("One question", 200) },
    sources: text("Kinds of websites to trust, and what to avoid", 400), photos: { type: "boolean" }, voice: text("How the voice should sound, one sentence", 200)
  }
};
/** The plan as the agent reads it (no approval fields). */
const planForAgent = (plan: IdeaPlan) => { const copy: Record<string, unknown> = { ...plan }; delete copy.approvedAt; delete copy.approvedBy; return copy; };

type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; webSearches: number; webFetches: number };
const addUsage = (total: Usage, usage: Anthropic.Usage | undefined) => {
  if (!usage) return;
  total.inputTokens += (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  total.outputTokens += usage.output_tokens ?? 0;
  total.cacheReadTokens += usage.cache_read_input_tokens ?? 0;
  total.webSearches += usage.server_tool_use?.web_search_requests ?? 0;
  total.webFetches += usage.server_tool_use?.web_fetch_requests ?? 0;
};

/** The Commons search terms from the notes' last "COMMONS SEARCH:" line (at most 6, each at most 60 characters). */
export function commonsSearchTerms(notes: string): string[] {
  const line = [...notes.matchAll(/COMMONS SEARCH:\s*(.+)/gi)].at(-1)?.[1] ?? "";
  return [...new Set(line.split("|").map((term) => term.replace(/["*`]/g, "").trim()).filter((term) => term.length >= 3 && term.length <= 60))].slice(0, 6);
}

/** Every page the research really found: search results and fetched pages, never a URL Claude only wrote. */
export function breedSourcesOf(content: readonly Anthropic.ContentBlock[]): BreedSource[] {
  const found = new Map<string, BreedSource>();
  const add = (url: string, title: string | null | undefined) => { if (/^https:\/\//i.test(url) && url.length <= 600 && !found.has(url)) found.set(url, { url, title: (title || url).replace(/\s+/g, " ").trim().slice(0, 200) }); };
  for (const block of content) {
    if (block.type === "web_search_tool_result" && Array.isArray(block.content)) for (const result of block.content) add(result.url, result.title);
    if (block.type === "web_fetch_tool_result" && block.content.type === "web_fetch_result") add(block.content.url, block.content.content.title);
  }
  return [...found.values()];
}

/**
 * The Marketing Agent's research for one breed: Claude searches and reads the web (first call), then a second call
 * without tools turns the notes into facts tied to the pages actually found, and a short script. Never retried automatically.
 */
export class ClaudeBreedResearcher {
  private readonly client: Anthropic;
  constructor(private readonly config: Readonly<{ apiKey: string; model: string; effort?: ClaudeEffort; maxSearches?: number; maxFetches?: number; timeoutMs?: number; photos?: FreePhotoFinder }>, client?: Anthropic) {
    if (!config.apiKey) throw new DomainError("CLAUDE_CONFIGURATION_MISSING", "ANTHROPIC_API_KEY is required for breed research.");
    this.client = client ?? new Anthropic({ apiKey: config.apiKey, maxRetries: 0 });
  }

  get model() { return this.config.model; }

  /** Ideas: one call without tools that plans the series from the owner's brief (no web search). */
  async plan(input: Readonly<{ brief: string; products: readonly BreedResearchProduct[] }>): Promise<Readonly<{ plan: IdeaPlan; usage: BreedResearchUsage }>> {
    const total: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, webSearches: 0, webFetches: 0 };
    const usage = (): BreedResearchUsage => ({ model: this.config.model, ...total });
    const fail = (code: string, message: string) => new BreedResearchError(code, message, usage());
    const schema = ideaPlanSchema;
    const message = await this.client.messages.create({
      model: this.config.model, max_tokens: 6_000, system: IDEA_PLAN_SYSTEM,
      messages: [{ role: "user", content: JSON.stringify({ idea: input.brief, kooleztProducts: input.products.slice(0, 40).map((product) => ({ name: product.name, facts: product.description.slice(0, 200) })) }) }],
      output_config: { effort: "low", format: { type: "json_schema" as const, schema: toClaudeSchema(schema) } }
    }, { timeout: 180_000 }).catch((error: unknown) => { throw fail("IDEA_PLAN_FAILED", `Claude could not plan the idea: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`); });
    addUsage(total, message.usage);
    if (message.stop_reason === "refusal") throw fail("CLAUDE_REFUSED", "Claude declined to plan this idea.");
    if (message.stop_reason === "max_tokens") throw fail("IDEA_PLAN_INCOMPLETE", "Claude stopped before finishing the plan.");
    let parsed: unknown;
    try { parsed = JSON.parse(message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")); }
    catch { throw fail("IDEA_PLAN_INVALID", "Claude returned a plan that could not be read."); }
    const violation = schemaViolation(parsed, schema);
    if (violation) throw fail("IDEA_PLAN_INVALID", `Claude's plan was outside the allowed format: ${violation}.`);
    return { plan: parsed as IdeaPlan, usage: usage() };
  }

  async research(input: Readonly<{ species: BreedSpecies; breed: string; products: readonly BreedResearchProduct[]; plan?: IdeaPlan }>) {
    const total: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, webSearches: 0, webFetches: 0 };
    const usage = (): BreedResearchUsage => ({ model: this.config.model, ...total });
    const fail = (code: string, message: string) => new BreedResearchError(code, message, usage());
    const timeout = this.config.timeoutMs ?? 600_000;

    const plan = input.species === "IDEA" ? input.plan : undefined;
    if (input.species === "IDEA" && !plan?.approvedAt) throw fail("IDEA_PLAN_NOT_APPROVED", "Approve the plan first.");
    const messages: Anthropic.MessageParam[] = [{ role: "user", content: plan ? `Research this approved plan for a short video series:\n${JSON.stringify(planForAgent(plan))}` : `Research the ${input.breed} (${animal(input.species)} breed) for three short fact videos.` }];
    const content: Anthropic.ContentBlock[] = [];
    let message: Anthropic.Message;
    for (let pause = 0; ; pause++) {
      message = await this.client.messages.create({
        model: this.config.model, max_tokens: 16_000, system: plan ? IDEA_RESEARCH_SYSTEM : BREED_RESEARCH_SYSTEM, messages,
        tools: [
          { type: "web_search_20260318", name: "web_search", max_uses: this.config.maxSearches ?? 10, allowed_callers: ["direct"] },
          { type: "web_fetch_20260318", name: "web_fetch", max_uses: this.config.maxFetches ?? 8, max_content_tokens: 12_000, allowed_callers: ["direct"] }
        ],
        output_config: { effort: this.config.effort ?? "medium" }
      }, { timeout }).catch((error: unknown) => { throw fail("BREED_RESEARCH_FAILED", `Claude could not research the breed: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`); });
      addUsage(total, message.usage);
      content.push(...message.content);
      if (message.stop_reason !== "pause_turn") break;
      if (pause >= MAX_PAUSES) throw fail("BREED_RESEARCH_INCOMPLETE", "The research took too many steps and was stopped.");
      messages.push({ role: "assistant", content: message.content });
    }
    if (message.stop_reason === "refusal") throw fail("CLAUDE_REFUSED", "Claude declined to research this breed.");
    if (message.stop_reason === "max_tokens") throw fail("BREED_RESEARCH_INCOMPLETE", "Claude stopped before finishing the research notes.");
    const sources = breedSourcesOf(content).slice(0, MAX_SOURCES);
    const notes = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim().slice(0, MAX_NOTES);
    if (sources.length < 2 || !notes) throw fail("BREED_SOURCES_MISSING", "The web search found too few pages about this breed.");

    // Idea videos: free-licence photos found from the agent's search terms when the plan asks (not a paid call; none found is fine).
    const photos = plan?.photos && this.config.photos ? await this.config.photos.find(commonsSearchTerms(notes)).catch(() => []) : [];
    const products = input.products.slice(0, 40);
    const schema = breedSheetSchema(sources.map((source) => source.url), products.map((product) => product.id), plan ? { photoIds: photos.map((photo) => photo.id), videos: plan.videos.length } : undefined);
    const sheet = await this.client.messages.create({
      model: this.config.model, max_tokens: 16_000, system: plan ? IDEA_SHEET_SYSTEM : BREED_SHEET_SYSTEM,
      messages: [{ role: "user", content: JSON.stringify(plan
        ? { plan: planForAgent(plan), notes, sources, photos: photos.map((photo) => ({ id: photo.id, description: photo.description, date: photo.date, file: photo.title })),
          kooleztProducts: products.map((product) => ({ id: product.id, name: product.name, facts: product.description.slice(0, 400) })) }
        : { breed: input.breed, species: animal(input.species), notes, sources, kooleztProducts: products.map((product) => ({ id: product.id, name: product.name, facts: product.description.slice(0, 400) })) }) }],
      output_config: { effort: "low", format: { type: "json_schema" as const, schema: toClaudeSchema(schema) } }
    }, { timeout: 180_000 }).catch((error: unknown) => { throw fail("BREED_RESEARCH_FAILED", `Claude could not write the fact sheet: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`); });
    addUsage(total, sheet.usage);
    if (sheet.stop_reason === "refusal") throw fail("CLAUDE_REFUSED", "Claude declined to write this fact sheet.");
    if (sheet.stop_reason === "max_tokens") throw fail("BREED_RESEARCH_INCOMPLETE", "Claude stopped before finishing the fact sheet.");
    let parsed: unknown;
    try { parsed = JSON.parse(sheet.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")); }
    catch { throw fail("BREED_RESEARCH_INVALID", "Claude returned a fact sheet that could not be read."); }
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { facts?: unknown }).facts)) (parsed as { facts: unknown[] }).facts = (parsed as { facts: unknown[] }).facts.slice(0, 20);
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { scripts?: unknown }).scripts)) (parsed as { scripts: unknown[] }).scripts = (parsed as { scripts: unknown[] }).scripts.slice(0, plan ? plan.videos.length : 3);
    const violation = schemaViolation(parsed, schema);
    if (violation) throw fail("BREED_RESEARCH_INVALID", `Claude's fact sheet was outside the allowed format: ${violation}.`);
    const raw = parsed as { facts: { id: string; topic: BreedResearchDraft["facts"][number]["topic"]; fact: string; sourceUrls: string[]; agreement: "AGREE" | "DISAGREE" | "ONE_SOURCE"; note: string }[]; scripts: { angle: string; hook: string; beats: { text: string; factIds: string[]; photo?: string; photoCaption?: string }[]; ending: string; productId: string }[] };
    const draft: BreedResearchDraft = {
      facts: raw.facts.map(({ note, ...fact }) => ({ ...fact, ...(note.trim() ? { note } : {}) })),
      scripts: raw.scripts.map(({ productId, beats, ...script }) => ({
        ...script, ...(productId !== "none" ? { productId } : {}),
        beats: beats.map(({ photo, photoCaption, ...beat }) => ({ ...beat, ...(photo && photo !== "none" && photoCaption?.trim() ? { photo, photoCaption: photoCaption.trim() } : {}) }))
      })),
      ...(plan ? { photos } : {})
    };
    return { draft, sources, usage: usage() };
  }
}
