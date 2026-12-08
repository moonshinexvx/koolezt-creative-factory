import { DomainError } from "@koolezt/domain";
import type { BreedFact, BreedFactSheet, BreedResearchDraft, BreedResearchUsage, BreedSource, BreedSpecies, BreedVideo, BreedVideoRepository, Product } from "@koolezt/domain";

export type BreedProduct = Readonly<{ id: string; name: string; description: string }>;
export type BreedResearchResult = Readonly<{ draft: BreedResearchDraft; sources: readonly BreedSource[]; usage: BreedResearchUsage }>;
export interface BreedResearcher {
  readonly model: string;
  research(input: Readonly<{ species: BreedSpecies; breed: string; products: readonly BreedProduct[] }>): Promise<BreedResearchResult>;
}

/** Spoken pace used to time a script: about 2.5 words a second for a clear voiceover. */
export const BREED_WORDS_PER_SECOND = 2.5;
export const BREED_MIN_BEATS = 2;

/** "French  Bulldog " to "French Bulldog"; only letters, spaces, hyphens, apostrophes, dots and brackets. */
export function breedName(value: string): string {
  const name = value.normalize("NFC").replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > 80 || !/^[\p{L}][\p{L}\p{M} '’.()-]*$/u.test(name)) throw new DomainError("BREED_NAME_INVALID", "Write the breed name with letters only, for example French Bulldog.");
  return name;
}

const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "ac", "edu"]);
/** The website a page belongs to, so two pages of one site count as one source: vet.cornell.edu and www.cornell.edu are both cornell.edu. */
export function sourceSite(url: string): string | undefined {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ""); } catch { return undefined; }
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return undefined;
  const keep = labels.length >= 3 && labels.at(-1)!.length === 2 && SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

const wordsOf = (text: string) => text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

/**
 * Turns Claude's draft into the fact sheet the owner reviews. Only pages the agent really found count as sources;
 * a fact is VERIFIED when sources on two different websites agree, and a script line that leans on anything else is dropped.
 */
export function buildBreedFactSheet(input: Readonly<{ species: BreedSpecies; breed: string; draft: BreedResearchDraft; sources: readonly BreedSource[]; productIds: readonly string[] }>): BreedFactSheet {
  const seen = new Map(input.sources.map((source) => [source.url, source]));
  const ids = new Set<string>();
  const facts: BreedFact[] = [];
  for (const item of input.draft.facts) {
    if (ids.has(item.id) || !item.fact.trim()) continue;
    ids.add(item.id);
    const sources = [...new Set(item.sourceUrls)].flatMap((url) => (seen.has(url) ? [seen.get(url)!] : []));
    const sites = new Set(sources.map((source) => sourceSite(source.url)).filter(Boolean));
    const status = item.agreement === "DISAGREE" ? "CONFLICT" : item.agreement === "AGREE" && sites.size >= 2 ? "VERIFIED" : "ONE_SOURCE";
    facts.push({ id: item.id, topic: item.topic, fact: item.fact.trim(), sources, status, ...(item.note?.trim() ? { note: item.note.trim() } : {}) });
  }
  const verified = new Set(facts.filter((fact) => fact.status === "VERIFIED").map((fact) => fact.id));
  const beats = input.draft.script.beats.filter((beat) => beat.text.trim() && beat.factIds.length > 0 && beat.factIds.every((id) => verified.has(id)));
  const droppedBeats = input.draft.script.beats.filter((beat) => !beats.includes(beat)).map((beat) => beat.text);
  if (beats.length < BREED_MIN_BEATS) throw new DomainError("BREED_FACTS_TOO_FEW", `Only ${beats.length} script line${beats.length === 1 ? "" : "s"} used facts that two websites agree on, so there is no script. Research again, or try the breed's other name.`);
  const { hook, ending } = input.draft.script;
  const words = wordsOf([hook, ...beats.map((beat) => beat.text), ending].join(" "));
  const productId = input.draft.script.productId && input.productIds.includes(input.draft.script.productId) ? input.draft.script.productId : undefined;
  return {
    breed: input.breed, species: input.species, facts,
    script: { hook: hook.trim(), beats: beats.map((beat) => ({ text: beat.text.trim(), factIds: [...beat.factIds] })), ending: ending.trim(), ...(productId ? { productId } : {}), words, seconds: Math.round((words / BREED_WORDS_PER_SECOND) * 10) / 10 },
    droppedBeats, sourcesSeen: seen.size
  };
}

const usageOf = (error: unknown): BreedResearchUsage | undefined => (error && typeof error === "object" && "usage" in error ? (error as { usage?: BreedResearchUsage }).usage : undefined);

/**
 * The Marketing Agent for breed fact videos: researches one breed (one paid Claude run with web search, never repeated
 * automatically), checks every fact against its sources and writes a short script the owner approves.
 */
export class BreedVideoService {
  constructor(private readonly d: Readonly<{ store: BreedVideoRepository; products: () => Promise<readonly Product[]>; researcher?: BreedResearcher; now?: () => Date }>) {}

  private timestamp() { return (this.d.now?.() ?? new Date()).toISOString(); }
  status() { return { claude: Boolean(this.d.researcher), ...(this.d.researcher ? { model: this.d.researcher.model } : {}) }; }
  list() { return this.d.store.list(); }

  async add(species: BreedSpecies, breed: string, actor: string): Promise<BreedVideo> {
    if (!this.d.researcher) throw new DomainError("BREED_RESEARCH_NOT_CONFIGURED", "Claude is not set up for breed research (ANTHROPIC_API_KEY).");
    return this.d.store.create({ species, breed: breedName(breed), requestedBy: actor }, this.timestamp());
  }

  /** Researches the oldest waiting breed; false when nothing is waiting. */
  async researchNext(): Promise<boolean> {
    if (!this.d.researcher) return false;
    const item = await this.d.store.claimNext(this.timestamp());
    if (!item) return false;
    try {
      const products = (await this.d.products()).filter((product) => product.active).map((product) => ({ id: product.id, name: product.name, description: product.description }));
      const result = await this.d.researcher.research({ species: item.species, breed: item.breed, products });
      const factSheet = buildBreedFactSheet({ species: item.species, breed: item.breed, draft: result.draft, sources: result.sources, productIds: products.map((product) => product.id) });
      await this.d.store.finish(item.id, { factSheet, usage: result.usage }, this.timestamp());
    } catch (error) {
      const usage = usageOf(error);
      await this.d.store.finish(item.id, { error: error instanceof Error && error.message ? error.message : "The breed research failed.", ...(usage ? { usage } : {}) }, this.timestamp());
    }
    return true;
  }

  async researchAgain(id: string): Promise<BreedVideo> {
    if (!this.d.researcher) throw new DomainError("BREED_RESEARCH_NOT_CONFIGURED", "Claude is not set up for breed research (ANTHROPIC_API_KEY).");
    await this.d.store.queue(id, this.timestamp());
    return this.d.store.get(id);
  }

  async approve(id: string, actor: string): Promise<BreedVideo> {
    const item = await this.d.store.get(id);
    if (item.status !== "READY" || !item.factSheet) throw new DomainError("BREED_NOT_READY", "Only a finished fact sheet can be approved.");
    return this.d.store.approve(id, actor, this.timestamp());
  }

  remove(id: string) { return this.d.store.remove(id); }
  failInterrupted() { return this.d.store.failInterrupted(this.timestamp()); }
}
