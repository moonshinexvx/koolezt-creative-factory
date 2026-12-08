import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool, QueryResultRow } from "pg";
import { DomainError, SERVER_RENDER_WORKER_ID } from "@koolezt/domain";
import type { PlanRenderClaim, PlanRenderJob, PlanRenderJobState, PlanRenderJobStore, PlanRenderRecipe } from "@koolezt/domain";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const leaseInvalid = () => new DomainError("PLAN_RENDER_LEASE_INVALID", "The render lease is missing, expired, or held by another worker.");
const notFound = () => new DomainError("PLAN_RENDER_JOB_NOT_FOUND", "Render job was not found.");
const ACTIVE: readonly PlanRenderJobState[] = ["CLAIMED", "RENDERING", "UPLOADING"];

function map(row: QueryResultRow): PlanRenderJob {
  const optional = (key: string, value: unknown) => value === null || value === undefined ? {} : { [key]: value };
  return {
    id: String(row.id), videoId: String(row.video_id), operationKey: String(row.operation_key), state: row.state as PlanRenderJobState,
    recipe: (typeof row.recipe === "string" ? JSON.parse(row.recipe) : row.recipe) as PlanRenderRecipe,
    ...optional("workerId", row.worker_id), ...optional("leaseExpiresAt", row.lease_expires_at ? new Date(row.lease_expires_at as string).toISOString() : undefined),
    ...optional("progressStage", row.progress_stage), ...optional("progressPercent", row.progress_percent === null || row.progress_percent === undefined ? undefined : Number(row.progress_percent)),
    ...optional("encoder", row.encoder), ...optional("outputUploadAssetId", row.output_upload_asset_id), ...optional("outputAssetId", row.output_asset_id),
    ...optional("outputSha256", row.output_sha256), ...optional("outputDurationMs", row.output_duration_ms === null || row.output_duration_ms === undefined ? undefined : Number(row.output_duration_ms)),
    ...optional("failureCode", row.failure_code), ...optional("failureMessage", row.failure_message),
    serverAttempts: Number(row.server_attempts ?? 0),
    createdAt: new Date(row.created_at as string).toISOString(), updatedAt: new Date(row.updated_at as string).toISOString()
  } as PlanRenderJob;
}

export class PostgresPlanRenderJobStore implements PlanRenderJobStore {
  constructor(private readonly pool: Pool) {}
  async ensure(input: Readonly<{ videoId: string; operationKey: string; recipe: PlanRenderRecipe }>): Promise<PlanRenderJob> {
    const result = await this.pool.query(`INSERT INTO plan_render_jobs (id,video_id,operation_key,state,recipe,created_at,updated_at) VALUES ($1,$2,$3,'WAITING',$4::jsonb,now(),now())
      ON CONFLICT (operation_key) DO UPDATE SET operation_key=EXCLUDED.operation_key RETURNING *`, [randomUUID(), input.videoId, input.operationKey, JSON.stringify(input.recipe)]);
    return map(result.rows[0]!);
  }
  async get(id: string): Promise<PlanRenderJob> {
    const result = await this.pool.query("SELECT * FROM plan_render_jobs WHERE id=$1", [id]);
    if (!result.rows[0]) throw notFound();
    return map(result.rows[0]);
  }
  async findByOperationKey(operationKey: string): Promise<PlanRenderJob | undefined> {
    const result = await this.pool.query("SELECT * FROM plan_render_jobs WHERE operation_key=$1", [operationKey]);
    return result.rows[0] ? map(result.rows[0]) : undefined;
  }
  async latestForVideos(videoIds: readonly string[]): Promise<readonly PlanRenderJob[]> {
    if (!videoIds.length) return [];
    const result = await this.pool.query("SELECT DISTINCT ON (video_id) * FROM plan_render_jobs WHERE video_id = ANY($1::uuid[]) ORDER BY video_id, created_at DESC", [videoIds]);
    return result.rows.map(map);
  }
  async claim(workerId: string, leaseMs: number): Promise<PlanRenderClaim | undefined> {
    const token = randomBytes(32).toString("base64url");
    const result = await this.pool.query(`WITH candidate AS (
      SELECT id FROM plan_render_jobs WHERE state='WAITING' OR (state IN ('CLAIMED','RENDERING','UPLOADING') AND lease_expires_at < now()) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      UPDATE plan_render_jobs jobs SET state='CLAIMED',worker_id=$1,lease_token_hash=$2,lease_expires_at=now()+($3*interval '1 millisecond'),progress_stage=NULL,progress_percent=NULL,failure_code=NULL,failure_message=NULL,updated_at=now()
      FROM candidate WHERE jobs.id=candidate.id RETURNING jobs.*`, [workerId, hash(token), Math.max(30_000, leaseMs)]);
    return result.rows[0] ? { job: map(result.rows[0]), leaseToken: token } : undefined;
  }
  async claimForServer(id: string, leaseMs: number): Promise<PlanRenderClaim | undefined> {
    const token = randomBytes(32).toString("base64url");
    // The server runs one render at a time, so a job it already holds was cut off (for example by a restart) and is taken again.
    const result = await this.pool.query(`UPDATE plan_render_jobs SET state='CLAIMED',worker_id=$2,lease_token_hash=$3,lease_expires_at=now()+($4*interval '1 millisecond'),server_attempts=server_attempts+1,
      progress_stage=NULL,progress_percent=NULL,failure_code=NULL,failure_message=NULL,updated_at=now()
      WHERE id=$1 AND (state='WAITING' OR (state IN ('CLAIMED','RENDERING','UPLOADING') AND (lease_expires_at < now() OR worker_id=$2)) OR (state='FAILED' AND worker_id IS DISTINCT FROM $2)) RETURNING *`,
      [id, SERVER_RENDER_WORKER_ID, hash(token), Math.max(30_000, leaseMs)]);
    return result.rows[0] ? { job: map(result.rows[0]), leaseToken: token } : undefined;
  }
  private async mutate(id: string, workerId: string, leaseToken: string, sql: string, values: readonly unknown[]): Promise<PlanRenderJob> {
    const result = await this.pool.query(`${sql} WHERE id=$1 AND worker_id=$2 AND lease_token_hash=$3 AND lease_expires_at>now() AND state IN ('CLAIMED','RENDERING','UPLOADING') RETURNING *`, [id, workerId, hash(leaseToken), ...values]);
    if (!result.rows[0]) throw leaseInvalid();
    return map(result.rows[0]);
  }
  authorize(id: string, workerId: string, leaseToken: string) { return this.mutate(id, workerId, leaseToken, "UPDATE plan_render_jobs SET updated_at=updated_at", []); }
  renew(id: string, workerId: string, leaseToken: string, leaseMs: number) {
    return this.mutate(id, workerId, leaseToken, "UPDATE plan_render_jobs SET lease_expires_at=now()+($4*interval '1 millisecond'),updated_at=now()", [Math.max(30_000, leaseMs)]);
  }
  progress(id: string, workerId: string, leaseToken: string, stage: string, percent?: number, encoder?: string) {
    const state: PlanRenderJobState = stage === "Uploading" ? "UPLOADING" : "RENDERING";
    return this.mutate(id, workerId, leaseToken, "UPDATE plan_render_jobs SET state=$4,progress_stage=$5,progress_percent=$6,encoder=COALESCE($7,encoder),updated_at=now()",
      [state, stage.slice(0, 40), percent === undefined ? null : Math.max(0, Math.min(100, Math.round(percent))), encoder?.slice(0, 40) ?? null]);
  }
  attachOutputUpload(id: string, workerId: string, leaseToken: string, assetId: string) {
    return this.mutate(id, workerId, leaseToken, "UPDATE plan_render_jobs SET output_upload_asset_id=$4,updated_at=now()", [assetId]);
  }
  succeed(id: string, workerId: string, leaseToken: string, output: Readonly<{ assetId: string; sha256: string; durationMs: number }>) {
    return this.mutate(id, workerId, leaseToken, "UPDATE plan_render_jobs SET state='SUCCEEDED',output_asset_id=$4,output_sha256=$5,output_duration_ms=$6,progress_stage='Completed',progress_percent=100,lease_expires_at=NULL,updated_at=now()",
      [output.assetId, output.sha256, Math.round(output.durationMs)]);
  }
  fail(id: string, workerId: string, leaseToken: string, code: string, message: string) {
    return this.mutate(id, workerId, leaseToken, "UPDATE plan_render_jobs SET state='FAILED',failure_code=$4,failure_message=$5,lease_expires_at=NULL,updated_at=now()", [code.slice(0, 80), message.slice(0, 500)]);
  }
  release(id: string, workerId: string, leaseToken: string, message: string) {
    return this.mutate(id, workerId, leaseToken, "UPDATE plan_render_jobs SET state='WAITING',worker_id=NULL,lease_token_hash=NULL,lease_expires_at=NULL,progress_stage=NULL,progress_percent=NULL,failure_message=$4,updated_at=now()", [message.slice(0, 500)]);
  }
}

type Stored = { job: PlanRenderJob; tokenHash?: string };
/** The same rules as the Postgres store, kept in memory for tests. */
export class InMemoryPlanRenderJobStore implements PlanRenderJobStore {
  private readonly jobs = new Map<string, Stored>();
  constructor(private readonly now: () => Date = () => new Date()) {}
  private at(offsetMs = 0) { return new Date(this.now().getTime() + offsetMs).toISOString(); }
  private expired(job: PlanRenderJob) { return !job.leaseExpiresAt || new Date(job.leaseExpiresAt).getTime() < this.now().getTime(); }
  private save(stored: Stored, change: Partial<PlanRenderJob>, remove: readonly (keyof PlanRenderJob)[] = []): PlanRenderJob {
    const next = { ...stored.job, ...change, updatedAt: this.at() } as Record<string, unknown>;
    for (const key of remove) delete next[key];
    stored.job = next as PlanRenderJob;
    return stored.job;
  }
  private take(stored: Stored, workerId: string, leaseMs: number, extra: Partial<PlanRenderJob> = {}): PlanRenderClaim {
    const token = randomBytes(32).toString("base64url");
    stored.tokenHash = hash(token);
    return { job: this.save(stored, { state: "CLAIMED", workerId, leaseExpiresAt: this.at(Math.max(30_000, leaseMs)), ...extra }, ["progressStage", "progressPercent", "failureCode", "failureMessage"]), leaseToken: token };
  }
  async ensure(input: Readonly<{ videoId: string; operationKey: string; recipe: PlanRenderRecipe }>): Promise<PlanRenderJob> {
    const existing = await this.findByOperationKey(input.operationKey);
    if (existing) return existing;
    const job: PlanRenderJob = { id: randomUUID(), videoId: input.videoId, operationKey: input.operationKey, state: "WAITING", recipe: input.recipe, serverAttempts: 0, createdAt: this.at(), updatedAt: this.at() };
    this.jobs.set(job.id, { job });
    return job;
  }
  async get(id: string) { const stored = this.jobs.get(id); if (!stored) throw notFound(); return stored.job; }
  async findByOperationKey(operationKey: string) { return [...this.jobs.values()].find((item) => item.job.operationKey === operationKey)?.job; }
  async latestForVideos(videoIds: readonly string[]) {
    const latest = new Map<string, PlanRenderJob>();
    for (const { job } of this.jobs.values()) if (videoIds.includes(job.videoId) && (!latest.has(job.videoId) || latest.get(job.videoId)!.createdAt <= job.createdAt)) latest.set(job.videoId, job);
    return [...latest.values()];
  }
  async claim(workerId: string, leaseMs: number) {
    const candidate = [...this.jobs.values()].filter(({ job }) => job.state === "WAITING" || (ACTIVE.includes(job.state) && this.expired(job))).sort((a, b) => a.job.createdAt.localeCompare(b.job.createdAt))[0];
    return candidate ? this.take(candidate, workerId, leaseMs) : undefined;
  }
  async claimForServer(id: string, leaseMs: number) {
    const stored = this.jobs.get(id);
    if (!stored) return undefined;
    const { job } = stored;
    const open = job.state === "WAITING" || (ACTIVE.includes(job.state) && (this.expired(job) || job.workerId === SERVER_RENDER_WORKER_ID)) || (job.state === "FAILED" && job.workerId !== SERVER_RENDER_WORKER_ID);
    return open ? this.take(stored, SERVER_RENDER_WORKER_ID, leaseMs, { serverAttempts: job.serverAttempts + 1 }) : undefined;
  }
  private held(id: string, workerId: string, leaseToken: string): Stored {
    const stored = this.jobs.get(id);
    if (!stored || stored.job.workerId !== workerId || stored.tokenHash !== hash(leaseToken) || this.expired(stored.job) || !ACTIVE.includes(stored.job.state)) throw leaseInvalid();
    return stored;
  }
  async authorize(id: string, workerId: string, leaseToken: string) { return this.held(id, workerId, leaseToken).job; }
  async renew(id: string, workerId: string, leaseToken: string, leaseMs: number) { return this.save(this.held(id, workerId, leaseToken), { leaseExpiresAt: this.at(Math.max(30_000, leaseMs)) }); }
  async progress(id: string, workerId: string, leaseToken: string, stage: string, percent?: number, encoder?: string) {
    const stored = this.held(id, workerId, leaseToken);
    return this.save(stored, { state: stage === "Uploading" ? "UPLOADING" : "RENDERING", progressStage: stage.slice(0, 40), ...(percent === undefined ? {} : { progressPercent: Math.max(0, Math.min(100, Math.round(percent))) }), ...(encoder ? { encoder: encoder.slice(0, 40) } : {}) }, percent === undefined ? ["progressPercent"] : []);
  }
  async attachOutputUpload(id: string, workerId: string, leaseToken: string, assetId: string) { return this.save(this.held(id, workerId, leaseToken), { outputUploadAssetId: assetId }); }
  async succeed(id: string, workerId: string, leaseToken: string, output: Readonly<{ assetId: string; sha256: string; durationMs: number }>) {
    return this.save(this.held(id, workerId, leaseToken), { state: "SUCCEEDED", outputAssetId: output.assetId, outputSha256: output.sha256, outputDurationMs: Math.round(output.durationMs), progressStage: "Completed", progressPercent: 100 }, ["leaseExpiresAt"]);
  }
  async fail(id: string, workerId: string, leaseToken: string, code: string, message: string) {
    return this.save(this.held(id, workerId, leaseToken), { state: "FAILED", failureCode: code.slice(0, 80), failureMessage: message.slice(0, 500) }, ["leaseExpiresAt"]);
  }
  async release(id: string, workerId: string, leaseToken: string, message: string) {
    const stored = this.held(id, workerId, leaseToken);
    delete stored.tokenHash;
    return this.save(stored, { state: "WAITING", failureMessage: message.slice(0, 500) }, ["workerId", "leaseExpiresAt", "progressStage", "progressPercent"]);
  }
}
