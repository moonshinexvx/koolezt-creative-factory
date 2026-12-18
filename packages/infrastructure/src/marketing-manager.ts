import type { Pool } from "pg";
import { DomainError } from "@koolezt/domain";
import type { AdResultsRepository, AdResultsSync, MarketingReview, MarketingReviewRepository, ScriptFix, ScriptFixRepository, VideoAdResult, VideoManagerNotes } from "@koolezt/domain";

// Rows come from pg untyped; each field is read and converted below.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value));
const notFound = () => new DomainError("MARKETING_REVIEW_NOT_FOUND", "This review was not found.");
const INTERRUPTED = "Stopped by a restart. Click Ask again: videos already reviewed are not paid for again.";

function mapReview(row: Row): MarketingReview {
  return {
    id: String(row.id), productId: String(row.product_id), status: row.status, pickCount: Number(row.pick_count), videoIds: (row.video_ids ?? []).map(String),
    ...(row.notes ? { notes: row.notes } : {}), ...(row.picks ? { picks: row.picks } : {}), ...(row.usage ? { usage: row.usage } : {}),
    ...(row.error ? { error: String(row.error) } : {}), requestedBy: String(row.requested_by), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at)
  };
}
function mapResult(row: Row): VideoAdResult {
  return {
    adId: String(row.ad_id), videoId: String(row.video_id), accountId: String(row.account_id), adName: String(row.ad_name),
    ...(row.campaign_name ? { campaignName: String(row.campaign_name) } : {}), ...(row.adset_name ? { adsetName: String(row.adset_name) } : {}),
    ...(row.status ? { status: String(row.status) } : {}), ...(row.currency ? { currency: String(row.currency) } : {}),
    lifetime: row.lifetime, ...(row.last_7_days ? { last7Days: row.last_7_days } : {}),
    ...(row.date_start ? { dateStart: String(row.date_start) } : {}), ...(row.date_end ? { dateEnd: String(row.date_end) } : {}), syncedAt: iso(row.synced_at)
  };
}
const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));

export class PostgresMarketingReviewStore implements MarketingReviewRepository {
  constructor(private readonly pool: Pool) {}
  async create(review: MarketingReview) {
    const q = await this.pool.query(`INSERT INTO marketing_reviews(id,product_id,status,pick_count,video_ids,requested_by,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *`,
      [review.id, review.productId, review.status, review.pickCount, review.videoIds, review.requestedBy, review.createdAt]);
    return mapReview(q.rows[0]);
  }
  async get(id: string) {
    const row = (await this.pool.query("SELECT * FROM marketing_reviews WHERE id=$1", [id])).rows[0];
    if (!row) throw notFound();
    return mapReview(row);
  }
  async listForProduct(productId: string, limit: number) {
    return (await this.pool.query("SELECT * FROM marketing_reviews WHERE product_id=$1 ORDER BY created_at DESC LIMIT $2", [productId, limit])).rows.map(mapReview);
  }
  async claimNext(timestamp: string) {
    const q = await this.pool.query(`UPDATE marketing_reviews SET status='RUNNING',updated_at=$1
      WHERE id=(SELECT id FROM marketing_reviews WHERE status='PENDING' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [timestamp]);
    return q.rows[0] ? mapReview(q.rows[0]) : undefined;
  }
  async save(review: MarketingReview) {
    const q = await this.pool.query(`UPDATE marketing_reviews SET status=$2,notes=$3::jsonb,picks=$4::jsonb,usage=$5::jsonb,error=$6,updated_at=$7 WHERE id=$1 RETURNING *`,
      [review.id, review.status, json(review.notes), json(review.picks), json(review.usage), review.error?.slice(0, 1000) ?? null, review.updatedAt]);
    if (!q.rows[0]) throw notFound();
    return mapReview(q.rows[0]);
  }
  async failInterrupted(timestamp: string) {
    return (await this.pool.query("UPDATE marketing_reviews SET status='FAILED',error=$2,updated_at=$1 WHERE status='RUNNING'", [timestamp, INTERRUPTED])).rowCount ?? 0;
  }
  async notesFor(videoId: string, outputAssetId: string) {
    const row = (await this.pool.query("SELECT notes FROM video_manager_notes WHERE video_id=$1 AND output_asset_id=$2", [videoId, outputAssetId])).rows[0];
    return row ? (row.notes as VideoManagerNotes) : undefined;
  }
  async saveNotes(videoId: string, outputAssetId: string, notes: VideoManagerNotes, model: string, timestamp: string) {
    await this.pool.query(`INSERT INTO video_manager_notes(video_id,output_asset_id,notes,model,created_at) VALUES($1,$2,$3::jsonb,$4,$5)
      ON CONFLICT (video_id,output_asset_id) DO UPDATE SET notes=EXCLUDED.notes,model=EXCLUDED.model,created_at=EXCLUDED.created_at`, [videoId, outputAssetId, JSON.stringify(notes), model, timestamp]);
  }
}

export class PostgresAdResultsStore implements AdResultsRepository {
  constructor(private readonly pool: Pool) {}
  async saveResults(results: readonly VideoAdResult[]) {
    for (const r of results) {
      await this.pool.query(`INSERT INTO video_ad_results(ad_id,video_id,account_id,ad_name,campaign_name,adset_name,status,currency,lifetime,last_7_days,date_start,date_end,synced_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13)
        ON CONFLICT (ad_id) DO UPDATE SET video_id=EXCLUDED.video_id,account_id=EXCLUDED.account_id,ad_name=EXCLUDED.ad_name,campaign_name=EXCLUDED.campaign_name,adset_name=EXCLUDED.adset_name,
          status=EXCLUDED.status,currency=EXCLUDED.currency,lifetime=EXCLUDED.lifetime,last_7_days=EXCLUDED.last_7_days,date_start=EXCLUDED.date_start,date_end=EXCLUDED.date_end,synced_at=EXCLUDED.synced_at`,
        [r.adId, r.videoId, r.accountId, r.adName.slice(0, 400), r.campaignName ?? null, r.adsetName ?? null, r.status ?? null, r.currency ?? null, JSON.stringify(r.lifetime), json(r.last7Days), r.dateStart ?? null, r.dateEnd ?? null, r.syncedAt]);
    }
  }
  async resultsForVideos(videoIds: readonly string[]) {
    if (!videoIds.length) return [];
    return (await this.pool.query("SELECT * FROM video_ad_results WHERE video_id = ANY($1::uuid[]) ORDER BY ad_id", [videoIds])).rows.map(mapResult);
  }
  async storyIds() {
    return new Map((await this.pool.query("SELECT facebook_video_id, story_id FROM video_ad_posts")).rows.map((row) => [String(row.facebook_video_id), String(row.story_id)]));
  }
  async saveStoryId(facebookVideoId: string, videoId: string, storyId: string) {
    await this.pool.query(`INSERT INTO video_ad_posts(facebook_video_id,video_id,story_id) VALUES($1,$2,$3) ON CONFLICT (facebook_video_id) DO UPDATE SET video_id=EXCLUDED.video_id,story_id=EXCLUDED.story_id,checked_at=now()`, [facebookVideoId, videoId, storyId]);
  }
  async lastSync(): Promise<AdResultsSync | undefined> {
    const row = (await this.pool.query("SELECT * FROM ad_results_sync WHERE id=1")).rows[0];
    return row ? { syncedAt: iso(row.synced_at), ok: Boolean(row.ok), ...(row.error ? { error: String(row.error) } : {}), ads: Number(row.ads), videos: Number(row.videos) } : undefined;
  }
  async saveSync(sync: AdResultsSync) {
    await this.pool.query(`INSERT INTO ad_results_sync(id,synced_at,ok,error,ads,videos) VALUES(1,$1,$2,$3,$4,$5)
      ON CONFLICT (id) DO UPDATE SET synced_at=EXCLUDED.synced_at,ok=EXCLUDED.ok,error=EXCLUDED.error,ads=EXCLUDED.ads,videos=EXCLUDED.videos`, [sync.syncedAt, sync.ok, sync.error?.slice(0, 1000) ?? null, sync.ads, sync.videos]);
  }
}

export class InMemoryMarketingReviewStore implements MarketingReviewRepository {
  readonly reviews = new Map<string, MarketingReview>();
  readonly notes = new Map<string, VideoManagerNotes>();
  async create(review: MarketingReview) { this.reviews.set(review.id, review); return review; }
  async get(id: string) { const found = this.reviews.get(id); if (!found) throw notFound(); return found; }
  async listForProduct(productId: string, limit: number) { return [...this.reviews.values()].filter((r) => r.productId === productId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit); }
  async claimNext(timestamp: string) {
    const next = [...this.reviews.values()].filter((r) => r.status === "PENDING").sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (!next) return undefined;
    const running = { ...next, status: "RUNNING" as const, updatedAt: timestamp };
    this.reviews.set(next.id, running);
    return running;
  }
  async save(review: MarketingReview) { if (!this.reviews.has(review.id)) throw notFound(); this.reviews.set(review.id, review); return review; }
  async failInterrupted(timestamp: string) {
    let count = 0;
    for (const r of this.reviews.values()) if (r.status === "RUNNING") { this.reviews.set(r.id, { ...r, status: "FAILED", error: INTERRUPTED, updatedAt: timestamp }); count++; }
    return count;
  }
  async notesFor(videoId: string, outputAssetId: string) { return this.notes.get(`${videoId}:${outputAssetId}`); }
  async saveNotes(videoId: string, outputAssetId: string, notes: VideoManagerNotes) { this.notes.set(`${videoId}:${outputAssetId}`, notes); }
}

export class InMemoryAdResultsStore implements AdResultsRepository {
  readonly results = new Map<string, VideoAdResult>();
  readonly stories = new Map<string, string>();
  sync: AdResultsSync | undefined;
  async saveResults(results: readonly VideoAdResult[]) { for (const r of results) this.results.set(r.adId, r); }
  async resultsForVideos(videoIds: readonly string[]) { return [...this.results.values()].filter((r) => videoIds.includes(r.videoId)); }
  async storyIds() { return new Map(this.stories); }
  async saveStoryId(facebookVideoId: string, _videoId: string, storyId: string) { this.stories.set(facebookVideoId, storyId); }
  async lastSync() { return this.sync; }
  async saveSync(sync: AdResultsSync) { this.sync = sync; }
}

const FIX_INTERRUPTED = "Stopped by a restart. Click Fix the script again.";
const fixNotFound = () => new DomainError("SCRIPT_FIX_NOT_FOUND", "This script fix was not found.");
function mapFix(row: Row): ScriptFix {
  return {
    id: String(row.id), videoId: String(row.video_id), status: row.status, basedOn: iso(row.based_on), before: row.before,
    ...(row.after ? { after: row.after } : {}), ...(row.changes ? { changes: row.changes } : {}), ...(row.by_hand ? { byHand: row.by_hand } : {}),
    ...(row.usage ? { usage: row.usage } : {}), ...(row.error ? { error: String(row.error) } : {}), ...(row.remake_when_ready ? { remakeWhenReady: true } : {}), ...(row.notes ? { notes: row.notes } : {}),
    requestedBy: String(row.requested_by), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at)
  };
}

export class PostgresScriptFixStore implements ScriptFixRepository {
  constructor(private readonly pool: Pool) {}
  async create(fix: ScriptFix) {
    const q = await this.pool.query(`INSERT INTO video_script_fixes(id,video_id,status,based_on,before,requested_by,created_at,updated_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$7) RETURNING *`,
      [fix.id, fix.videoId, fix.status, fix.basedOn, JSON.stringify(fix.before), fix.requestedBy, fix.createdAt]);
    return mapFix(q.rows[0]);
  }
  async get(id: string) {
    const row = (await this.pool.query("SELECT * FROM video_script_fixes WHERE id=$1", [id])).rows[0];
    if (!row) throw fixNotFound();
    return mapFix(row);
  }
  async save(fix: ScriptFix) {
    const q = await this.pool.query(`UPDATE video_script_fixes SET status=$2,after=$3::jsonb,changes=$4::jsonb,by_hand=$5::jsonb,usage=$6::jsonb,error=$7,updated_at=$8,remake_when_ready=$9,notes=$10::jsonb WHERE id=$1 RETURNING *`,
      [fix.id, fix.status, json(fix.after), json(fix.changes), json(fix.byHand), json(fix.usage), fix.error?.slice(0, 1000) ?? null, fix.updatedAt, fix.remakeWhenReady === true, json(fix.notes)]);
    if (!q.rows[0]) throw fixNotFound();
    return mapFix(q.rows[0]);
  }
  async claimNext(timestamp: string) {
    const q = await this.pool.query(`UPDATE video_script_fixes SET status='RUNNING',updated_at=$1
      WHERE id=(SELECT id FROM video_script_fixes WHERE status='PENDING' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [timestamp]);
    return q.rows[0] ? mapFix(q.rows[0]) : undefined;
  }
  async failInterrupted(timestamp: string) {
    return (await this.pool.query("UPDATE video_script_fixes SET status='FAILED',error=$2,updated_at=$1 WHERE status='RUNNING'", [timestamp, FIX_INTERRUPTED])).rowCount ?? 0;
  }
  async latestForVideos(videoIds: readonly string[]) {
    if (!videoIds.length) return [];
    return (await this.pool.query("SELECT DISTINCT ON (video_id) * FROM video_script_fixes WHERE video_id = ANY($1::uuid[]) ORDER BY video_id, created_at DESC", [videoIds])).rows.map(mapFix);
  }
  async waitingRemakes() {
    return (await this.pool.query("SELECT * FROM video_script_fixes WHERE remake_when_ready ORDER BY updated_at LIMIT 50")).rows.map(mapFix);
  }
}

export class InMemoryScriptFixStore implements ScriptFixRepository {
  readonly fixes = new Map<string, ScriptFix>();
  async create(fix: ScriptFix) { this.fixes.set(fix.id, fix); return fix; }
  async get(id: string) { const found = this.fixes.get(id); if (!found) throw fixNotFound(); return found; }
  async save(fix: ScriptFix) { if (!this.fixes.has(fix.id)) throw fixNotFound(); this.fixes.set(fix.id, fix); return fix; }
  async claimNext(timestamp: string) {
    const next = [...this.fixes.values()].filter((f) => f.status === "PENDING").sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (!next) return undefined;
    const running = { ...next, status: "RUNNING" as const, updatedAt: timestamp };
    this.fixes.set(next.id, running);
    return running;
  }
  async failInterrupted(timestamp: string) {
    let count = 0;
    for (const f of this.fixes.values()) if (f.status === "RUNNING") { this.fixes.set(f.id, { ...f, status: "FAILED", error: FIX_INTERRUPTED, updatedAt: timestamp }); count++; }
    return count;
  }
  async latestForVideos(videoIds: readonly string[]) {
    const latest = new Map<string, ScriptFix>();
    for (const f of [...this.fixes.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) if (videoIds.includes(f.videoId)) latest.set(f.videoId, f);
    return [...latest.values()];
  }
  async waitingRemakes() { return [...this.fixes.values()].filter((f) => f.remakeWhenReady); }
}
