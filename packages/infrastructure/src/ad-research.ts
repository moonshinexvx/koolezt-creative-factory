/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { DomainError } from "@koolezt/domain";
import { calendarDay } from "./creative-dna.js";
import type { AdResearchAd, AdResearchAnalysis, AdResearchRepository, AdResearchSheetRow } from "@koolezt/domain";

const iso = (value: unknown) => new Date(value as string).toISOString();
// node-postgres reads a date column as local midnight, so the calendar day is taken from local parts.
const day = (value: unknown) => (value ? calendarDay(value) : undefined);
const notFound = () => new DomainError("AD_RESEARCH_NOT_FOUND", "This researched ad was not found.");
const mapAd = (r: any): AdResearchAd => ({
  id: r.id, libraryId: r.library_id, week: r.week, ...(r.checked_on ? { checkedOn: day(r.checked_on)! } : {}),
  niche: r.niche, advertiser: r.advertiser, product: r.product, ...(r.running_since ? { runningSince: day(r.running_since)! } : {}),
  ...(r.months_running !== null && r.months_running !== undefined ? { monthsRunning: Number(r.months_running) } : {}),
  videoLength: r.video_length, hook: r.hook, headline: r.headline, mainText: r.main_text,
  ...(r.ad_copies !== null && r.ad_copies !== undefined ? { adCopies: Number(r.ad_copies) } : {}),
  landingPage: r.landing_page, platforms: r.platforms, adLink: r.ad_link, ...(r.image_url ? { imageUrl: r.image_url } : {}), imageChecked: Boolean(r.image_checked),
  analysisStatus: r.analysis_status, ...(r.analysis ? { analysis: r.analysis as AdResearchAnalysis } : {}), ...(r.analysis_error ? { analysisError: r.analysis_error } : {}),
  firstSeenAt: iso(r.first_seen_at), updatedAt: iso(r.updated_at)
});
const sheetValues = (row: AdResearchSheetRow) => [row.week, row.checkedOn ?? null, row.niche, row.advertiser, row.product, row.runningSince ?? null, row.monthsRunning ?? null, row.videoLength, row.hook, row.headline, row.mainText, row.adCopies ?? null, row.landingPage, row.platforms, row.adLink];

export class PostgresAdResearchStore implements AdResearchRepository {
  constructor(private readonly pool: Pool) {}
  async upsertRows(rows: readonly AdResearchSheetRow[], timestamp: string) {
    let added = 0;
    let updated = 0;
    for (const row of rows) {
      // xmax = 0 only for a freshly inserted row. A changed landing page is looked up again for its picture.
      const q = await this.pool.query(`INSERT INTO ad_research_ads(id,library_id,week,checked_on,niche,advertiser,product,running_since,months_running,video_length,hook,headline,main_text,ad_copies,landing_page,platforms,ad_link,first_seen_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$18)
        ON CONFLICT (library_id) DO UPDATE SET week=EXCLUDED.week,checked_on=EXCLUDED.checked_on,niche=EXCLUDED.niche,advertiser=EXCLUDED.advertiser,product=EXCLUDED.product,running_since=EXCLUDED.running_since,
          months_running=EXCLUDED.months_running,video_length=EXCLUDED.video_length,hook=EXCLUDED.hook,headline=EXCLUDED.headline,main_text=EXCLUDED.main_text,ad_copies=EXCLUDED.ad_copies,
          image_checked=ad_research_ads.image_checked AND ad_research_ads.landing_page=EXCLUDED.landing_page,
          landing_page=EXCLUDED.landing_page,platforms=EXCLUDED.platforms,ad_link=EXCLUDED.ad_link,updated_at=EXCLUDED.updated_at
        WHERE (ad_research_ads.week,ad_research_ads.checked_on,ad_research_ads.niche,ad_research_ads.advertiser,ad_research_ads.product,ad_research_ads.running_since,ad_research_ads.months_running,ad_research_ads.video_length,ad_research_ads.hook,ad_research_ads.headline,ad_research_ads.main_text,ad_research_ads.ad_copies,ad_research_ads.landing_page,ad_research_ads.platforms,ad_research_ads.ad_link)
          IS DISTINCT FROM (EXCLUDED.week,EXCLUDED.checked_on,EXCLUDED.niche,EXCLUDED.advertiser,EXCLUDED.product,EXCLUDED.running_since,EXCLUDED.months_running,EXCLUDED.video_length,EXCLUDED.hook,EXCLUDED.headline,EXCLUDED.main_text,EXCLUDED.ad_copies,EXCLUDED.landing_page,EXCLUDED.platforms,EXCLUDED.ad_link)
        RETURNING (xmax = 0) AS inserted`, [randomUUID(), row.libraryId, ...sheetValues(row), timestamp]);
      if (q.rows[0]?.inserted) added++; else if (q.rowCount) updated++;
    }
    return { added, updated };
  }
  async list() { return (await this.pool.query("SELECT * FROM ad_research_ads ORDER BY first_seen_at DESC, library_id LIMIT 2000")).rows.map(mapAd); }
  async get(id: string) {
    const q = await this.pool.query("SELECT * FROM ad_research_ads WHERE id=$1", [id]);
    if (!q.rows[0]) throw notFound();
    return mapAd(q.rows[0]);
  }
  async listImageUnchecked(limit: number) { return (await this.pool.query("SELECT * FROM ad_research_ads WHERE NOT image_checked ORDER BY first_seen_at LIMIT $1", [limit])).rows.map(mapAd); }
  async setImage(id: string, imageUrl: string | undefined, timestamp: string) { await this.pool.query("UPDATE ad_research_ads SET image_url=$2,image_checked=true,updated_at=$3 WHERE id=$1", [id, imageUrl ?? null, timestamp]); }
  async claimNextAnalysis(timestamp: string) {
    const q = await this.pool.query(`UPDATE ad_research_ads SET analysis_status='RUNNING',analysis_error=NULL,updated_at=$1
      WHERE id=(SELECT id FROM ad_research_ads WHERE analysis_status='PENDING' ORDER BY first_seen_at, library_id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [timestamp]);
    return q.rows[0] ? mapAd(q.rows[0]) : undefined;
  }
  async finishAnalysis(id: string, outcome: Readonly<{ analysis: AdResearchAnalysis } | { error: string }>, timestamp: string) {
    if ("analysis" in outcome) await this.pool.query("UPDATE ad_research_ads SET analysis_status='DONE',analysis=$2::jsonb,analysis_error=NULL,updated_at=$3 WHERE id=$1", [id, JSON.stringify(outcome.analysis), timestamp]);
    else await this.pool.query("UPDATE ad_research_ads SET analysis_status='FAILED',analysis_error=$2,updated_at=$3 WHERE id=$1", [id, outcome.error.slice(0, 500), timestamp]);
  }
  async queueAnalysis(id: string, timestamp: string) {
    const q = await this.pool.query("UPDATE ad_research_ads SET analysis_status='PENDING',analysis_error=NULL,updated_at=$2 WHERE id=$1 AND analysis_status<>'RUNNING'", [id, timestamp]);
    if (!q.rowCount) { await this.get(id); throw new DomainError("AD_RESEARCH_BUSY", "Claude is already writing the notes for this ad."); }
  }
  async failInterrupted(timestamp: string) {
    const q = await this.pool.query("UPDATE ad_research_ads SET analysis_status='FAILED',analysis_error='Stopped by a restart. Click Analyze again.',updated_at=$1 WHERE analysis_status='RUNNING'", [timestamp]);
    return q.rowCount ?? 0;
  }
}

/** A copy of the ad without one optional field. */
const without = (ad: AdResearchAd, key: "imageUrl" | "analysisError"): AdResearchAd => { const copy = { ...ad }; delete copy[key]; return copy; };

export class InMemoryAdResearchStore implements AdResearchRepository {
  private readonly ads = new Map<string, AdResearchAd>();
  async upsertRows(rows: readonly AdResearchSheetRow[], timestamp: string) {
    let added = 0;
    let updated = 0;
    for (const row of rows) {
      const existing = [...this.ads.values()].find((ad) => ad.libraryId === row.libraryId);
      if (!existing) { this.ads.set(row.libraryId, { ...structuredClone(row), id: randomUUID(), imageChecked: false, analysisStatus: "PENDING", firstSeenAt: timestamp, updatedAt: timestamp }); added++; continue; }
      const { id, imageUrl, imageChecked, analysisStatus, analysis, analysisError, firstSeenAt } = existing;
      const same = (Object.keys({ ...existing, ...row }) as (keyof AdResearchAd)[]).filter((key) => !["id", "imageUrl", "imageChecked", "analysisStatus", "analysis", "analysisError", "firstSeenAt", "updatedAt"].includes(key)).every((key) => existing[key] === (row as Record<string, unknown>)[key]);
      if (same) continue;
      this.ads.set(row.libraryId, { ...structuredClone(row), id, ...(imageUrl ? { imageUrl } : {}), imageChecked: imageChecked && existing.landingPage === row.landingPage, analysisStatus, ...(analysis ? { analysis } : {}), ...(analysisError ? { analysisError } : {}), firstSeenAt, updatedAt: timestamp });
      updated++;
    }
    return { added, updated };
  }
  private find(id: string) { const ad = [...this.ads.values()].find((item) => item.id === id); if (!ad) throw notFound(); return ad; }
  private put(ad: AdResearchAd) { this.ads.set(ad.libraryId, ad); }
  async list() { return [...this.ads.values()].reverse().map((ad) => structuredClone(ad)); }
  async get(id: string) { return structuredClone(this.find(id)); }
  async listImageUnchecked(limit: number) { return [...this.ads.values()].filter((ad) => !ad.imageChecked).slice(0, limit).map((ad) => structuredClone(ad)); }
  async setImage(id: string, imageUrl: string | undefined, timestamp: string) { const ad = without(this.find(id), "imageUrl"); this.put({ ...ad, ...(imageUrl ? { imageUrl } : {}), imageChecked: true, updatedAt: timestamp }); }
  async claimNextAnalysis(timestamp: string) {
    const next = [...this.ads.values()].find((ad) => ad.analysisStatus === "PENDING");
    if (!next) return undefined;
    this.put({ ...without(next, "analysisError"), analysisStatus: "RUNNING", updatedAt: timestamp });
    return structuredClone(this.find(next.id));
  }
  async finishAnalysis(id: string, outcome: Readonly<{ analysis: AdResearchAnalysis } | { error: string }>, timestamp: string) {
    const ad = without(this.find(id), "analysisError");
    this.put("analysis" in outcome ? { ...ad, analysisStatus: "DONE", analysis: outcome.analysis, updatedAt: timestamp } : { ...ad, analysisStatus: "FAILED", analysisError: outcome.error.slice(0, 500), updatedAt: timestamp });
  }
  async queueAnalysis(id: string, timestamp: string) {
    const ad = without(this.find(id), "analysisError");
    if (ad.analysisStatus === "RUNNING") throw new DomainError("AD_RESEARCH_BUSY", "Claude is already writing the notes for this ad.");
    this.put({ ...ad, analysisStatus: "PENDING", updatedAt: timestamp });
  }
  async failInterrupted(timestamp: string) {
    const running = [...this.ads.values()].filter((ad) => ad.analysisStatus === "RUNNING");
    for (const ad of running) this.put({ ...ad, analysisStatus: "FAILED", analysisError: "Stopped by a restart. Click Analyze again.", updatedAt: timestamp });
    return running.length;
  }
}
