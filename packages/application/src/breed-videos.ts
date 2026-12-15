import { DomainError } from "@koolezt/domain";
import type { BreedFact, BreedFactSheet, BreedResearchDraft, BreedResearchUsage, BreedSchedule, BreedScript, BreedSource, BreedSpecies, BreedVideo, BreedVideoRepository, Product } from "@koolezt/domain";

export type BreedProduct = Readonly<{ id: string; name: string; description: string }>;
export type BreedResearchResult = Readonly<{ draft: BreedResearchDraft; sources: readonly BreedSource[]; usage: BreedResearchUsage }>;
export interface BreedResearcher {
  readonly model: string;
  research(input: Readonly<{ species: BreedSpecies; breed: string; products: readonly BreedProduct[] }>): Promise<BreedResearchResult>;
}

/** Spoken pace used to time a script: about 2.5 words a second for a clear voiceover. */
export const BREED_WORDS_PER_SECOND = 2.5;
/** A script needs at least this many checked lines to be kept. */
export const BREED_MIN_BEATS = 2;
export const BREED_SCRIPTS_PER_BREED = 3;
export const BREED_LIST_LIMIT = 300;

/** "French  Bulldog " to "French Bulldog"; only letters, spaces, hyphens, apostrophes, dots and brackets (and commas and digits for a place). */
export function breedName(value: string, place = false): string {
  const name = value.normalize("NFC").replace(/\s+/g, " ").trim();
  if (place) {
    if (name.length < 2 || name.length > 80 || !/^[\p{L}][\p{L}\p{M}\p{N} '’.,()-]*$/u.test(name)) throw new DomainError("BREED_NAME_INVALID", "Write the place with letters, for example Sở Dầu, Hải Phòng.");
    return name;
  }
  if (name.length < 2 || name.length > 80 || !/^[\p{L}][\p{L}\p{M} '’.()-]*$/u.test(name)) throw new DomainError("BREED_NAME_INVALID", "Write the breed name with letters only, for example French Bulldog.");
  // "jack russell terrier" to "Jack Russell Terrier"; a name with any capital is kept as written.
  if (name !== name.toLowerCase()) return name;
  return name.split(" ").map((word) => (["of", "and", "de", "du"].includes(word) ? word : word.charAt(0).toUpperCase() + word.slice(1))).join(" ");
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

/** The ISO week of a moment in UTC, e.g. 2026-W50; weeks start on Monday. */
export function isoWeek(date: Date): string {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

const wordsOf = (text: string) => text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

/**
 * Turns Claude's draft into the fact sheet the owner reviews. Only pages the agent really found count as sources;
 * a fact is VERIFIED when sources on two different websites agree. A script line is kept only when every fact it uses
 * is verified and no earlier script used it, so the three videos tell different things. A script left with too few
 * lines is skipped; with no script left the run fails.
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
  const used = new Set<string>();
  // Place videos: a line keeps its photo only when the server found that photo and no earlier line uses it.
  const found = new Map((input.draft.photos ?? []).map((photo) => [photo.id, photo]));
  const usedPhotos = new Set<string>();
  const photoOf = (beat: BreedResearchDraft["scripts"][number]["beats"][number]) => {
    if (!beat.photo || !found.has(beat.photo) || usedPhotos.has(beat.photo) || !beat.photoCaption?.trim()) return {};
    usedPhotos.add(beat.photo);
    return { photo: beat.photo, photoCaption: beat.photoCaption.trim().slice(0, 60) };
  };
  const scripts: BreedScript[] = [];
  const skippedScripts: { angle: string; reason: string }[] = [];
  for (const draft of input.draft.scripts.slice(0, BREED_SCRIPTS_PER_BREED)) {
    const kept = draft.beats.filter((beat) => beat.text.trim() && beat.factIds.length > 0 && beat.factIds.every((id) => verified.has(id) && !used.has(id)));
    const angle = draft.angle.trim() || `Video ${scripts.length + skippedScripts.length + 1}`;
    if (kept.length < BREED_MIN_BEATS) { skippedScripts.push({ angle, reason: `Only ${kept.length} line${kept.length === 1 ? "" : "s"} used checked facts that no other video uses.` }); continue; }
    for (const beat of kept) for (const id of beat.factIds) used.add(id);
    const words = wordsOf([draft.hook, ...kept.map((beat) => beat.text), draft.ending].join(" "));
    const productId = draft.productId && input.productIds.includes(draft.productId) ? draft.productId : undefined;
    scripts.push({
      angle, hook: draft.hook.trim(), beats: kept.map((beat) => ({ text: beat.text.trim(), factIds: [...beat.factIds], ...photoOf(beat) })), ending: draft.ending.trim(), ...(productId ? { productId } : {}),
      words, seconds: Math.round((words / BREED_WORDS_PER_SECOND) * 10) / 10, dropped: draft.beats.filter((beat) => !kept.includes(beat)).map((beat) => beat.text)
    });
  }
  if (!scripts.length) throw new DomainError("BREED_FACTS_TOO_FEW", "No script had enough facts that two websites agree on. Research again, or try the breed's other name.");
  const photos = [...found.values()].filter((photo) => usedPhotos.has(photo.id));
  return { breed: input.breed, species: input.species, facts, scripts, skippedScripts, sourcesSeen: seen.size, ...(input.species === "PLACE" ? { photos } : {}) };
}

/** One breed per line; blank lines, "1." numbering and bullets are ignored. Returns the clean names and the lines that are not names. */
export function parseBreedList(text: string): Readonly<{ names: readonly string[]; invalid: readonly string[] }> {
  const names: string[] = [];
  const invalid: string[] = [];
  const keys = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const raw = line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim();
    if (!raw) continue;
    let name: string;
    try { name = breedName(raw); } catch { invalid.push(raw.slice(0, 80)); continue; }
    if (keys.has(name.toLowerCase())) continue;
    keys.add(name.toLowerCase());
    names.push(name);
  }
  if (names.length > BREED_LIST_LIMIT) throw new DomainError("BREED_LIST_TOO_LONG", `Add at most ${BREED_LIST_LIMIT} breeds at a time.`);
  return { names, invalid };
}

const usageOf = (error: unknown): BreedResearchUsage | undefined => (error && typeof error === "object" && "usage" in error ? (error as { usage?: BreedResearchUsage }).usage : undefined);

/**
 * The Marketing Agent for breed fact videos: researches one breed (one paid Claude run with web search, never repeated
 * automatically), checks every fact against its sources and writes three short scripts the owner approves one by one.
 * The weekly plan starts the next breeds on the list; nothing else starts a paid run without a click.
 */
export class BreedVideoService {
  constructor(private readonly d: Readonly<{ store: BreedVideoRepository; products: () => Promise<readonly Product[]>; researcher?: BreedResearcher; now?: () => Date }>) {}

  private date() { return this.d.now?.() ?? new Date(); }
  private timestamp() { return this.date().toISOString(); }
  private requireResearcher() { if (!this.d.researcher) throw new DomainError("BREED_RESEARCH_NOT_CONFIGURED", "Claude is not set up for breed research (ANTHROPIC_API_KEY)."); }

  async status() {
    return { claude: Boolean(this.d.researcher), ...(this.d.researcher ? { model: this.d.researcher.model } : {}), schedule: await this.d.store.schedule(), week: isoWeek(this.date()) };
  }
  list() { return this.d.store.list(); }
  get(id: string) { return this.d.store.get(id); }

  /** One breed, researched now. */
  async add(species: BreedSpecies, breed: string, actor: string): Promise<BreedVideo> {
    this.requireResearcher();
    const name = breedName(breed, species === "PLACE");
    const { added } = await this.d.store.add([{ species, breed: name, requestedBy: actor }], "PENDING", this.timestamp());
    if (!added[0]) throw new DomainError("BREED_EXISTS", `${name} is already on the list.`);
    return added[0];
  }

  /** A list of breeds, queued in order for the weekly plan; nothing is researched yet. */
  async addList(species: BreedSpecies, text: string, actor: string) {
    // Places are researched one at a time, from a click; the weekly plan and the autopilot are for breeds only.
    if (species === "PLACE") throw new DomainError("PLACE_LIST_NOT_SUPPORTED", "Add places one at a time: each place is researched when you add it.");
    const { names, invalid } = parseBreedList(text);
    const { added, existing } = await this.d.store.add(names.map((breed) => ({ species, breed, requestedBy: actor })), "QUEUED", this.timestamp());
    return { added: added.length, existing, invalid };
  }

  /** Research a breed from the list now instead of waiting for its week. */
  async startNow(id: string): Promise<BreedVideo> {
    this.requireResearcher();
    return this.d.store.start(id, this.timestamp());
  }

  async setSchedule(schedule: BreedSchedule) {
    if (!Number.isInteger(schedule.perWeek) || schedule.perWeek < 1 || schedule.perWeek > 7) throw new DomainError("BREED_SCHEDULE_INVALID", "Choose 1 to 7 breeds a week.");
    return this.d.store.setSchedule(schedule);
  }

  /** Starts this week's breeds when the weekly plan is on; returns how many it started. */
  async runSchedule(): Promise<number> {
    if (!this.d.researcher) return 0;
    const schedule = await this.d.store.schedule();
    if (!schedule.enabled) return 0;
    return this.d.store.startWeekly(isoWeek(this.date()), schedule.perWeek, this.timestamp());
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
    this.requireResearcher();
    await this.d.store.queue(id, this.timestamp());
    return this.d.store.get(id);
  }

  /** Approves one script; the breed is APPROVED once every script is. */
  async approveScript(id: string, index: number, actor: string): Promise<BreedVideo> {
    const item = await this.d.store.get(id);
    const sheet = item.factSheet;
    if ((item.status !== "READY" && item.status !== "APPROVED") || !sheet) throw new DomainError("BREED_NOT_READY", "Only a finished fact sheet can be approved.");
    const script = sheet.scripts[index];
    if (!script) throw new DomainError("BREED_SCRIPT_NOT_FOUND", "This script was not found.");
    if (script.approvedAt) return item;
    const scripts = sheet.scripts.map((entry, position) => (position === index ? { ...entry, approvedBy: actor, approvedAt: this.timestamp() } : entry));
    return this.d.store.saveSheet(id, item.updatedAt, { ...sheet, scripts }, scripts.every((entry) => entry.approvedAt) ? "APPROVED" : "READY", this.timestamp());
  }

  remove(id: string) { return this.d.store.remove(id); }
  failInterrupted() { return this.d.store.failInterrupted(this.timestamp()); }
}
