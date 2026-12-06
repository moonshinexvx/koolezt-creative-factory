import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { DomainError } from "@koolezt/domain";
import type { AdResearchAd, AdResearchAnalysis, AdResearchRepository, AdResearchSheetRow, Product } from "@koolezt/domain";

type SheetTab = Readonly<{ title: string; rows: readonly (readonly string[])[] }>;
type ResearchProduct = Readonly<{ id: string; name: string; description: string; focus?: string }>;

const COLUMNS: Readonly<Record<string, keyof AdResearchSheetRow | "no">> = {
  "no": "no", "niche": "niche", "advertiser": "advertiser", "product": "product", "running since": "runningSince", "months running": "monthsRunning",
  "video length": "videoLength", "hook": "hook", "headline": "headline", "main text": "mainText", "ad copies": "adCopies", "landing page": "landingPage",
  "platforms": "platforms", "countries / platforms": "platforms", "ad link": "adLink"
};
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const headerKey = (cell: string) => cell.toLowerCase().replace(/\(.*?\)/g, "").replace(/[.:]/g, "").replace(/\s+/g, " ").trim();
const clean = (value: string | undefined, max: number) => (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const isoDay = (year: number, month: number, day: number) => {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.toISOString().slice(0, 10) : undefined;
};

/** "Sep 19, 2024" or "19-09-2024" / "19/09/2024" (day first) to 2024-09-19. */
export function researchDate(value: string): string | undefined {
  const named = /^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(value.trim());
  if (named) { const month = MONTHS.indexOf(named[1]!.toLowerCase()); return month < 0 ? undefined : isoDay(Number(named[3]), month + 1, Number(named[2])); }
  const numeric = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(value.trim());
  return numeric ? isoDay(Number(numeric[3]), Number(numeric[2]), Number(numeric[1])) : undefined;
}

/** Reads one weekly tab: the "Date" row, then the header row (found by name), then one ad per row. Rows without an Ad Library ID are skipped. */
export function parseResearchTab(tab: SheetTab): readonly AdResearchSheetRow[] {
  const dateRow = tab.rows.find((row) => headerKey(row[0] ?? "") === "date");
  const checkedOn = dateRow ? researchDate(dateRow[1] ?? "") : undefined;
  const headerIndex = tab.rows.findIndex((row) => row.some((cell) => headerKey(cell) === "ad link") && row.some((cell) => headerKey(cell) === "advertiser"));
  if (headerIndex < 0) return [];
  const columns = tab.rows[headerIndex]!.map((cell) => COLUMNS[headerKey(cell)]);
  const ads: AdResearchSheetRow[] = [];
  for (const row of tab.rows.slice(headerIndex + 1)) {
    const cell = (key: keyof AdResearchSheetRow) => { const index = columns.indexOf(key); return index < 0 ? "" : row[index] ?? ""; };
    const libraryId = /[?&]id=(\d{5,25})\b/.exec(cell("adLink"))?.[1];
    if (!libraryId) continue;
    const runningSince = researchDate(cell("runningSince"));
    const months = Number(/(\d+(?:\.\d+)?)/.exec(cell("monthsRunning"))?.[1]);
    const copiesText = cell("adCopies");
    const copies = /^\s*\d+/.test(copiesText) ? Number.parseInt(copiesText, 10) : /multiple|versions/i.test(copiesText) ? 2 : undefined;
    ads.push({
      libraryId, week: clean(tab.title, 60), ...(checkedOn ? { checkedOn } : {}), niche: clean(cell("niche"), 60), advertiser: clean(cell("advertiser"), 160), product: clean(cell("product"), 200),
      ...(runningSince ? { runningSince } : {}), ...(Number.isFinite(months) ? { monthsRunning: months } : {}), videoLength: clean(cell("videoLength"), 30), hook: clean(cell("hook"), 600),
      headline: clean(cell("headline"), 300), mainText: clean(cell("mainText"), 2000), ...(copies !== undefined && copies > 0 ? { adCopies: Math.min(copies, 9999) } : {}),
      landingPage: clean(cell("landingPage"), 400), platforms: clean(cell("platforms"), 200), adLink: `https://www.facebook.com/ads/library/?id=${libraryId}`
    });
  }
  return ads;
}

export type AdStrength = Readonly<{ score: number; label: "Proven winner" | "Strong" | "Promising" | "New test"; monthsRunning?: number }>;

/** How strongly the ad looks like a winner: months running (most), extra copies (scaling) and video format. */
export function adStrength(ad: Pick<AdResearchSheetRow, "runningSince" | "checkedOn" | "monthsRunning" | "adCopies" | "videoLength">): AdStrength {
  const measured = ad.runningSince && ad.checkedOn ? (Date.parse(ad.checkedOn) - Date.parse(ad.runningSince)) / (30.44 * 86_400_000) : undefined;
  const months = measured !== undefined && measured >= 0 ? Math.round(measured * 10) / 10 : ad.monthsRunning;
  const score = Math.round(Math.min(70, ((months ?? 0) / 12) * 70) + Math.min(20, Math.max(0, (ad.adCopies ?? 1) - 1) * 5) + (/^\d+:\d\d$|video/i.test(ad.videoLength) ? 10 : 0));
  return { score, label: score >= 75 ? "Proven winner" : score >= 50 ? "Strong" : score >= 30 ? "Promising" : "New test", ...(months !== undefined ? { monthsRunning: months } : {}) };
}

const privateAddress = (address: string): boolean => {
  if (isIP(address) === 6) { const lower = address.toLowerCase(); return lower === "::1" || lower === "::" || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80") || (lower.startsWith("::ffff:") && privateAddress(lower.slice(7))); }
  const [a = 0, b = 0] = address.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
};

/** "WUFFES.COM/SAVE50%" or "https://shop.example/p" to a public https URL, or undefined. */
export function landingUrl(value: string): URL | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    url.protocol = "https:";
    url.hostname = url.hostname.toLowerCase();
    if (!url.hostname.includes(".") || isIP(url.hostname.replace(/^\[|\]$/g, "")) || url.hostname.endsWith(".local") || url.hostname.endsWith(".internal") || url.username || url.password || (url.port && url.port !== "443")) return undefined;
    return url;
  } catch { return undefined; }
}

/** The share picture (og:image) of a public landing page; private and internal addresses are never fetched. */
export async function landingImage(landingPage: string, http: typeof fetch = fetch, resolve: (host: string) => Promise<readonly string[]> = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address)): Promise<string | undefined> {
  let url = landingUrl(landingPage);
  for (let hop = 0; url && hop < 4; hop++) {
    const addresses = await resolve(url.hostname).catch(() => []);
    if (!addresses.length || addresses.some(privateAddress)) return undefined;
    const response = await http(url, { redirect: "manual", headers: { accept: "text/html", "user-agent": "Mozilla/5.0 (compatible; KooleztCreativeFactory/1.0)" }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    if (!response) return undefined;
    if (response.status >= 300 && response.status < 400) { const next = response.headers.get("location"); url = next ? landingUrl(new URL(next, url).toString()) : undefined; continue; }
    if (!response.ok || !(response.headers.get("content-type") ?? "").includes("html")) return undefined;
    const html = (await response.text()).slice(0, 400_000);
    const tag = /<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image)["'][^>]*>/i.exec(html)?.[0];
    const content = tag ? /content=["']([^"']+)["']/i.exec(tag)?.[1] : undefined;
    if (!content) return undefined;
    try { const image = new URL(content.replace(/&amp;/g, "&"), url); return image.protocol === "https:" && image.toString().length <= 1000 ? image.toString() : undefined; } catch { return undefined; }
  }
  return undefined;
}

export type AdResearchView = AdResearchAd & Readonly<{ strength: AdStrength }>;

/**
 * Winning US ads that Muse lists weekly in a Google Sheet: the sheet is read (free), each landing page gives a picture,
 * and Claude writes the marketing notes once per new ad. A failed note is never repeated automatically.
 */
export class AdResearchService {
  constructor(private readonly d: Readonly<{
    store: AdResearchRepository;
    products: () => Promise<readonly Product[]>;
    sheets?: Readonly<{ email: string; readTabs(): Promise<readonly SheetTab[]> }>;
    analyst?: Readonly<{ analyze(ad: AdResearchSheetRow, products: readonly ResearchProduct[]): Promise<AdResearchAnalysis> }>;
    findImage?: (landingPage: string) => Promise<string | undefined>;
    now?: () => Date;
  }>) {}

  private timestamp() { return (this.d.now?.() ?? new Date()).toISOString(); }

  status() { return { sheet: Boolean(this.d.sheets), claude: Boolean(this.d.analyst), ...(this.d.sheets ? { sheetEmail: this.d.sheets.email } : {}) }; }

  async list(): Promise<readonly AdResearchView[]> {
    return (await this.d.store.list()).map((ad) => ({ ...ad, strength: adStrength(ad) }));
  }

  /** Reads every tab of the sheet; new ads wait for Claude's notes. */
  async sync(): Promise<Readonly<{ tabs: number; ads: number; added: number; updated: number }>> {
    if (!this.d.sheets) throw new DomainError("AD_RESEARCH_NOT_CONFIGURED", "The Ad Research sheet is not set up (AD_RESEARCH_SHEET_ID and the Google key).");
    const tabs = await this.d.sheets.readTabs();
    // A later tab wins when the same ad appears twice.
    const rows = new Map(tabs.flatMap(parseResearchTab).map((row) => [row.libraryId, row]));
    const result = await this.d.store.upsertRows([...rows.values()], this.timestamp());
    return { tabs: tabs.length, ads: rows.size, ...result };
  }

  /** Looks up pictures for ads that have none yet; free, a few at a time. */
  async findImages(limit = 10): Promise<number> {
    if (!this.d.findImage) return 0;
    const ads = await this.d.store.listImageUnchecked(limit);
    for (const ad of ads) await this.d.store.setImage(ad.id, ad.landingPage ? await this.d.findImage(ad.landingPage).catch(() => undefined) : undefined, this.timestamp());
    return ads.length;
  }

  /** Writes the notes for the oldest waiting ad; false when nothing is waiting. */
  async analyzeNext(): Promise<boolean> {
    if (!this.d.analyst) return false;
    const ad = await this.d.store.claimNextAnalysis(this.timestamp());
    if (!ad) return false;
    try {
      const products = (await this.d.products()).filter((product) => product.active).map((product) => ({ id: product.id, name: product.name, description: product.description, ...(product.creativeNotes ? { focus: product.creativeNotes } : {}) }));
      const analysis = await this.d.analyst.analyze(ad, products);
      await this.d.store.finishAnalysis(ad.id, { analysis }, this.timestamp());
    } catch (error) {
      await this.d.store.finishAnalysis(ad.id, { error: error instanceof Error && error.message ? error.message : "Claude could not write the notes." }, this.timestamp());
    }
    return true;
  }

  async analyzeAgain(id: string): Promise<AdResearchView> {
    if (!this.d.analyst) throw new DomainError("AD_RESEARCH_NOT_CONFIGURED", "Claude is not set up for Ad Research.");
    await this.d.store.queueAnalysis(id, this.timestamp());
    const ad = await this.d.store.get(id);
    return { ...ad, strength: adStrength(ad) };
  }

  failInterrupted() { return this.d.store.failInterrupted(this.timestamp()); }
}
