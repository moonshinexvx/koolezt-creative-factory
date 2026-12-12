/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { DomainError } from "@koolezt/domain";
import type { BreedArt, BreedArtRepository, BreedArtRequest, BreedClip, BreedClipClaim, BreedClipRecipe, BreedClipRepository, BreedClipStatus } from "@koolezt/domain";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const iso = (value: unknown) => new Date(value as string).toISOString();
const artNotFound = () => new DomainError("BREED_ART_NOT_FOUND", "This image was not found.");
const artBusy = () => new DomainError("BREED_ART_BUSY", "This image is being made right now.");
const clipNotFound = () => new DomainError("BREED_CLIP_NOT_FOUND", "This video was not found.");
const clipBusy = () => new DomainError("BREED_CLIP_BUSY", "This video is already being made.");
const leaseInvalid = () => new DomainError("BREED_CLIP_LEASE_INVALID", "The render lease is missing, expired, or held by another worker.");
const ART_INTERRUPTED = "Stopped by a restart. Click Make again.";
const CLIP_INTERRUPTED = "Stopped by a restart while the voice was made. Click Make video again.";

const mapArt = (r: any): BreedArt => ({
  id: r.id, breedVideoId: r.breed_video_id, key: r.key, prompt: r.prompt, status: r.status,
  ...(r.asset_id ? { assetId: r.asset_id } : {}), ...(r.model ? { model: r.model } : {}), ...(r.error ? { error: r.error } : {}),
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at)
});
const mapClip = (r: any): BreedClip => ({
  id: r.id, breedVideoId: r.breed_video_id, scriptIndex: Number(r.script_index), status: r.status,
  ...(r.recipe ? { recipe: (typeof r.recipe === "string" ? JSON.parse(r.recipe) : r.recipe) as BreedClipRecipe } : {}),
  ...(r.worker_id ? { workerId: r.worker_id } : {}), ...(r.lease_expires_at ? { leaseExpiresAt: iso(r.lease_expires_at) } : {}),
  ...(r.progress_stage ? { progressStage: r.progress_stage } : {}), ...(r.progress_percent !== null && r.progress_percent !== undefined ? { progressPercent: Number(r.progress_percent) } : {}),
  ...(r.output_upload_asset_id ? { outputUploadAssetId: r.output_upload_asset_id } : {}), ...(r.output_asset_id ? { outputAssetId: r.output_asset_id } : {}),
  ...(r.output_duration_ms !== null && r.output_duration_ms !== undefined ? { outputDurationMs: Number(r.output_duration_ms) } : {}),
  ...(r.error ? { error: r.error } : {}), requestedBy: r.requested_by, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at)
});

export class PostgresBreedArtStore implements BreedArtRepository {
  constructor(private readonly pool: Pool) {}
  async ensure(breedVideoId: string, items: readonly BreedArtRequest[], timestamp: string) {
    for (const item of items) {
      await this.pool.query(`INSERT INTO breed_art(id,breed_video_id,key,prompt,status,created_at,updated_at) VALUES($1,$2,$3,$4,'PENDING',$5,$5)
        ON CONFLICT (breed_video_id, key) DO NOTHING`, [randomUUID(), breedVideoId, item.key, item.prompt, timestamp]);
    }
    return this.list([breedVideoId]);
  }
  async get(id: string) {
    const q = await this.pool.query("SELECT * FROM breed_art WHERE id=$1", [id]);
    if (!q.rows[0]) throw artNotFound();
    return mapArt(q.rows[0]);
  }
  async list(breedVideoIds?: readonly string[]) {
    const q = breedVideoIds ? await this.pool.query("SELECT * FROM breed_art WHERE breed_video_id = ANY($1::uuid[]) ORDER BY created_at, key", [breedVideoIds]) : await this.pool.query("SELECT * FROM breed_art ORDER BY created_at, key LIMIT 5000");
    return q.rows.map(mapArt);
  }
  async claimNext(timestamp: string) {
    const q = await this.pool.query(`UPDATE breed_art SET status='RUNNING',error=NULL,updated_at=$1 WHERE id = (
      SELECT a.id FROM breed_art a WHERE a.status='PENDING' AND (a.key NOT IN ('pose:wave','pose:side','pose:happy')
        OR EXISTS (SELECT 1 FROM breed_art s WHERE s.breed_video_id=a.breed_video_id AND s.key='pose:sit' AND s.status='READY'))
      ORDER BY (a.key='pose:sit') DESC, a.created_at, a.key FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [timestamp]);
    return q.rows[0] ? mapArt(q.rows[0]) : undefined;
  }
  async finish(id: string, outcome: Readonly<{ assetId: string; model: string } | { error: string }>, timestamp: string) {
    if ("error" in outcome) await this.pool.query("UPDATE breed_art SET status='FAILED',error=$2,updated_at=$3 WHERE id=$1 AND status='RUNNING'", [id, outcome.error.slice(0, 500), timestamp]);
    else await this.pool.query("UPDATE breed_art SET status='READY',asset_id=$2,model=$3,error=NULL,updated_at=$4 WHERE id=$1 AND status='RUNNING'", [id, outcome.assetId, outcome.model, timestamp]);
  }
  async redo(id: string, timestamp: string) {
    const q = await this.pool.query("UPDATE breed_art SET status='PENDING',error=NULL,updated_at=$2 WHERE id=$1 AND status IN ('READY','FAILED') RETURNING *", [id, timestamp]);
    if (!q.rows[0]) { await this.get(id); throw artBusy(); }
    return mapArt(q.rows[0]);
  }
  async failInterrupted(timestamp: string) {
    return (await this.pool.query("UPDATE breed_art SET status='FAILED',error=$1,updated_at=$2 WHERE status='RUNNING'", [ART_INTERRUPTED, timestamp])).rowCount ?? 0;
  }
}

const ACTIVE_CLIP: readonly BreedClipStatus[] = ["QUEUED", "PREPARING", "WAITING", "RENDERING"];

export class PostgresBreedClipStore implements BreedClipRepository {
  constructor(private readonly pool: Pool) {}
  async request(breedVideoId: string, scriptIndex: number, actor: string, timestamp: string) {
    const q = await this.pool.query(`INSERT INTO breed_clips(id,breed_video_id,script_index,status,requested_by,created_at,updated_at) VALUES($1,$2,$3,'QUEUED',$4,$5,$5)
      ON CONFLICT (breed_video_id, script_index) DO UPDATE SET
        -- a video the PC failed keeps its recipe and goes straight back to the PC: the voice is never paid for twice
        status=CASE WHEN breed_clips.status='FAILED' AND breed_clips.recipe IS NOT NULL THEN 'WAITING' ELSE 'QUEUED' END,
        recipe=CASE WHEN breed_clips.status='FAILED' THEN breed_clips.recipe ELSE NULL END,worker_id=NULL,lease_token_hash=NULL,lease_expires_at=NULL,progress_stage=NULL,progress_percent=NULL,
        output_upload_asset_id=NULL,output_asset_id=NULL,output_duration_ms=NULL,error=NULL,requested_by=EXCLUDED.requested_by,updated_at=EXCLUDED.updated_at
      WHERE breed_clips.status IN ('READY','FAILED') RETURNING *`, [randomUUID(), breedVideoId, scriptIndex, actor, timestamp]);
    if (!q.rows[0]) throw clipBusy();
    return mapClip(q.rows[0]);
  }
  async get(id: string) {
    const q = await this.pool.query("SELECT * FROM breed_clips WHERE id=$1", [id]);
    if (!q.rows[0]) throw clipNotFound();
    return mapClip(q.rows[0]);
  }
  async list(breedVideoIds?: readonly string[]) {
    const q = breedVideoIds ? await this.pool.query("SELECT * FROM breed_clips WHERE breed_video_id = ANY($1::uuid[]) ORDER BY script_index", [breedVideoIds]) : await this.pool.query("SELECT * FROM breed_clips ORDER BY created_at LIMIT 5000");
    return q.rows.map(mapClip);
  }
  async claimPrepare(timestamp: string) {
    const q = await this.pool.query(`UPDATE breed_clips SET status='PREPARING',updated_at=$1 WHERE id = (SELECT id FROM breed_clips WHERE status='QUEUED' ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [timestamp]);
    return q.rows[0] ? mapClip(q.rows[0]) : undefined;
  }
  async prepared(id: string, recipe: BreedClipRecipe, timestamp: string) {
    await this.pool.query("UPDATE breed_clips SET status='WAITING',recipe=$2::jsonb,updated_at=$3 WHERE id=$1 AND status='PREPARING'", [id, JSON.stringify(recipe), timestamp]);
  }
  async failPrepare(id: string, error: string, timestamp: string) {
    await this.pool.query("UPDATE breed_clips SET status='FAILED',error=$2,updated_at=$3 WHERE id=$1 AND status='PREPARING'", [id, error.slice(0, 500), timestamp]);
  }
  async claimRender(workerId: string, leaseMs: number): Promise<BreedClipClaim | undefined> {
    const token = randomBytes(32).toString("base64url");
    const q = await this.pool.query(`UPDATE breed_clips SET status='RENDERING',worker_id=$1,lease_token_hash=$2,lease_expires_at=now()+($3*interval '1 millisecond'),progress_stage=NULL,progress_percent=NULL,updated_at=now()
      WHERE id = (SELECT id FROM breed_clips WHERE status='WAITING' OR (status='RENDERING' AND lease_expires_at < now()) ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`,
      [workerId, hash(token), Math.max(30_000, leaseMs)]);
    return q.rows[0] ? { clip: mapClip(q.rows[0]), leaseToken: token } : undefined;
  }
  private async mutate(id: string, workerId: string, leaseToken: string, sql: string, values: readonly unknown[]) {
    const q = await this.pool.query(`${sql} WHERE id=$1 AND worker_id=$2 AND lease_token_hash=$3 AND lease_expires_at>now() AND status='RENDERING' RETURNING *`, [id, workerId, hash(leaseToken), ...values]);
    if (!q.rows[0]) throw leaseInvalid();
    return mapClip(q.rows[0]);
  }
  authorize(id: string, workerId: string, leaseToken: string) { return this.mutate(id, workerId, leaseToken, "UPDATE breed_clips SET updated_at=updated_at", []); }
  renew(id: string, workerId: string, leaseToken: string, leaseMs: number) {
    return this.mutate(id, workerId, leaseToken, "UPDATE breed_clips SET lease_expires_at=now()+($4*interval '1 millisecond'),updated_at=now()", [Math.max(30_000, leaseMs)]);
  }
  progress(id: string, workerId: string, leaseToken: string, stage: string, percent?: number) {
    return this.mutate(id, workerId, leaseToken, "UPDATE breed_clips SET progress_stage=$4,progress_percent=$5,updated_at=now()", [stage.slice(0, 40), percent === undefined ? null : Math.max(0, Math.min(100, Math.round(percent)))]);
  }
  attachOutputUpload(id: string, workerId: string, leaseToken: string, assetId: string) {
    return this.mutate(id, workerId, leaseToken, "UPDATE breed_clips SET output_upload_asset_id=$4,updated_at=now()", [assetId]);
  }
  succeed(id: string, workerId: string, leaseToken: string, output: Readonly<{ assetId: string; durationMs: number }>) {
    return this.mutate(id, workerId, leaseToken, "UPDATE breed_clips SET status='READY',output_asset_id=$4,output_duration_ms=$5,progress_stage='Completed',progress_percent=100,lease_expires_at=NULL,error=NULL,updated_at=now()", [output.assetId, Math.round(output.durationMs)]);
  }
  fail(id: string, workerId: string, leaseToken: string, message: string) {
    return this.mutate(id, workerId, leaseToken, "UPDATE breed_clips SET status='FAILED',error=$4,lease_expires_at=NULL,updated_at=now()", [message.slice(0, 500)]);
  }
  async failInterrupted(timestamp: string) {
    return (await this.pool.query("UPDATE breed_clips SET status='FAILED',error=$1,updated_at=$2 WHERE status='PREPARING'", [CLIP_INTERRUPTED, timestamp])).rowCount ?? 0;
  }
}

/** The same rules as the Postgres stores, kept in memory for tests. */
export class InMemoryBreedArtStore implements BreedArtRepository {
  private readonly items = new Map<string, BreedArt>();
  private find(id: string) { const item = this.items.get(id); if (!item) throw artNotFound(); return item; }
  private put(item: BreedArt) { this.items.set(item.id, item); return structuredClone(item); }
  private static clean(item: BreedArt, ...keys: (keyof BreedArt)[]): BreedArt { const copy: Record<string, unknown> = { ...item }; for (const key of keys) delete copy[key]; return copy as BreedArt; }
  async ensure(breedVideoId: string, items: readonly BreedArtRequest[], timestamp: string) {
    for (const item of items) if (![...this.items.values()].some((art) => art.breedVideoId === breedVideoId && art.key === item.key)) this.put({ id: randomUUID(), breedVideoId, key: item.key, prompt: item.prompt, status: "PENDING", createdAt: timestamp, updatedAt: timestamp });
    return this.list([breedVideoId]);
  }
  async get(id: string) { return structuredClone(this.find(id)); }
  async list(breedVideoIds?: readonly string[]) {
    return [...this.items.values()].filter((art) => !breedVideoIds || breedVideoIds.includes(art.breedVideoId)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.key.localeCompare(b.key)).map((art) => structuredClone(art));
  }
  async claimNext(timestamp: string) {
    const all = [...this.items.values()];
    const open = all.filter((art) => art.status === "PENDING" && (!["pose:wave", "pose:side", "pose:happy"].includes(art.key) || all.some((sit) => sit.breedVideoId === art.breedVideoId && sit.key === "pose:sit" && sit.status === "READY")));
    const next = open.sort((a, b) => Number(b.key === "pose:sit") - Number(a.key === "pose:sit") || a.createdAt.localeCompare(b.createdAt) || a.key.localeCompare(b.key))[0];
    return next ? this.put({ ...InMemoryBreedArtStore.clean(next, "error"), status: "RUNNING", updatedAt: timestamp }) : undefined;
  }
  async finish(id: string, outcome: Readonly<{ assetId: string; model: string } | { error: string }>, timestamp: string) {
    const item = this.find(id);
    if (item.status !== "RUNNING") return;
    this.put("error" in outcome ? { ...item, status: "FAILED", error: outcome.error.slice(0, 500), updatedAt: timestamp } : { ...InMemoryBreedArtStore.clean(item, "error"), status: "READY", assetId: outcome.assetId, model: outcome.model, updatedAt: timestamp });
  }
  async redo(id: string, timestamp: string) {
    const item = this.find(id);
    if (item.status !== "READY" && item.status !== "FAILED") throw artBusy();
    return this.put({ ...InMemoryBreedArtStore.clean(item, "error"), status: "PENDING", updatedAt: timestamp });
  }
  async failInterrupted(timestamp: string) {
    const running = [...this.items.values()].filter((art) => art.status === "RUNNING");
    for (const art of running) this.put({ ...art, status: "FAILED", error: ART_INTERRUPTED, updatedAt: timestamp });
    return running.length;
  }
}

type StoredClip = { clip: BreedClip; tokenHash?: string };
export class InMemoryBreedClipStore implements BreedClipRepository {
  private readonly items = new Map<string, StoredClip>();
  constructor(private readonly now: () => Date = () => new Date()) {}
  private at(offsetMs = 0) { return new Date(this.now().getTime() + offsetMs).toISOString(); }
  private find(id: string) { const stored = this.items.get(id); if (!stored) throw clipNotFound(); return stored; }
  private save(stored: StoredClip, change: Partial<BreedClip>, remove: readonly (keyof BreedClip)[] = []) {
    const next = { ...stored.clip, ...change } as Record<string, unknown>;
    for (const key of remove) delete next[key];
    stored.clip = next as BreedClip;
    return structuredClone(stored.clip);
  }
  private expired(clip: BreedClip) { return !clip.leaseExpiresAt || new Date(clip.leaseExpiresAt).getTime() < this.now().getTime(); }
  async request(breedVideoId: string, scriptIndex: number, actor: string, timestamp: string) {
    const existing = [...this.items.values()].find((item) => item.clip.breedVideoId === breedVideoId && item.clip.scriptIndex === scriptIndex);
    if (existing && ACTIVE_CLIP.includes(existing.clip.status)) throw clipBusy();
    if (existing) {
      delete existing.tokenHash;
      if (existing.clip.status === "FAILED" && existing.clip.recipe) return this.save(existing, { status: "WAITING", requestedBy: actor, updatedAt: timestamp }, ["workerId", "leaseExpiresAt", "progressStage", "progressPercent", "outputUploadAssetId", "outputAssetId", "outputDurationMs", "error"]);
      return this.save(existing, { status: "QUEUED", requestedBy: actor, updatedAt: timestamp }, ["recipe", "workerId", "leaseExpiresAt", "progressStage", "progressPercent", "outputUploadAssetId", "outputAssetId", "outputDurationMs", "error"]);
    }
    const clip: BreedClip = { id: randomUUID(), breedVideoId, scriptIndex, status: "QUEUED", requestedBy: actor, createdAt: timestamp, updatedAt: timestamp };
    this.items.set(clip.id, { clip });
    return structuredClone(clip);
  }
  async get(id: string) { return structuredClone(this.find(id).clip); }
  async list(breedVideoIds?: readonly string[]) {
    return [...this.items.values()].map((item) => item.clip).filter((clip) => !breedVideoIds || breedVideoIds.includes(clip.breedVideoId)).sort((a, b) => a.scriptIndex - b.scriptIndex).map((clip) => structuredClone(clip));
  }
  async claimPrepare(timestamp: string) {
    const next = [...this.items.values()].filter((item) => item.clip.status === "QUEUED").sort((a, b) => a.clip.updatedAt.localeCompare(b.clip.updatedAt))[0];
    return next ? this.save(next, { status: "PREPARING", updatedAt: timestamp }) : undefined;
  }
  async prepared(id: string, recipe: BreedClipRecipe, timestamp: string) {
    const stored = this.find(id);
    if (stored.clip.status === "PREPARING") this.save(stored, { status: "WAITING", recipe, updatedAt: timestamp });
  }
  async failPrepare(id: string, error: string, timestamp: string) {
    const stored = this.find(id);
    if (stored.clip.status === "PREPARING") this.save(stored, { status: "FAILED", error: error.slice(0, 500), updatedAt: timestamp });
  }
  async claimRender(workerId: string, leaseMs: number) {
    const next = [...this.items.values()].filter(({ clip }) => clip.status === "WAITING" || (clip.status === "RENDERING" && this.expired(clip))).sort((a, b) => a.clip.updatedAt.localeCompare(b.clip.updatedAt))[0];
    if (!next) return undefined;
    const token = randomBytes(32).toString("base64url");
    next.tokenHash = hash(token);
    return { clip: this.save(next, { status: "RENDERING", workerId, leaseExpiresAt: this.at(Math.max(30_000, leaseMs)), updatedAt: this.at() }, ["progressStage", "progressPercent"]), leaseToken: token };
  }
  private held(id: string, workerId: string, leaseToken: string) {
    const stored = this.items.get(id);
    if (!stored || stored.clip.status !== "RENDERING" || stored.clip.workerId !== workerId || stored.tokenHash !== hash(leaseToken) || this.expired(stored.clip)) throw leaseInvalid();
    return stored;
  }
  async authorize(id: string, workerId: string, leaseToken: string) { return structuredClone(this.held(id, workerId, leaseToken).clip); }
  async renew(id: string, workerId: string, leaseToken: string, leaseMs: number) { return this.save(this.held(id, workerId, leaseToken), { leaseExpiresAt: this.at(Math.max(30_000, leaseMs)) }); }
  async progress(id: string, workerId: string, leaseToken: string, stage: string, percent?: number) {
    return this.save(this.held(id, workerId, leaseToken), { progressStage: stage.slice(0, 40), ...(percent === undefined ? {} : { progressPercent: Math.max(0, Math.min(100, Math.round(percent))) }) }, percent === undefined ? ["progressPercent"] : []);
  }
  async attachOutputUpload(id: string, workerId: string, leaseToken: string, assetId: string) { return this.save(this.held(id, workerId, leaseToken), { outputUploadAssetId: assetId }); }
  async succeed(id: string, workerId: string, leaseToken: string, output: Readonly<{ assetId: string; durationMs: number }>) {
    return this.save(this.held(id, workerId, leaseToken), { status: "READY", outputAssetId: output.assetId, outputDurationMs: Math.round(output.durationMs), progressStage: "Completed", progressPercent: 100 }, ["leaseExpiresAt", "error"]);
  }
  async fail(id: string, workerId: string, leaseToken: string, message: string) {
    return this.save(this.held(id, workerId, leaseToken), { status: "FAILED", error: message.slice(0, 500) }, ["leaseExpiresAt"]);
  }
  async failInterrupted(timestamp: string) {
    const preparing = [...this.items.values()].filter((item) => item.clip.status === "PREPARING");
    for (const item of preparing) this.save(item, { status: "FAILED", error: CLIP_INTERRUPTED, updatedAt: timestamp });
    return preparing.length;
  }
}
