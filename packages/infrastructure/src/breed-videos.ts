/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { DomainError } from "@koolezt/domain";
import type { BreedFactSheet, BreedResearchUsage, BreedSchedule, BreedSpecies, BreedVideo, BreedVideoRepository, IdeaPlan } from "@koolezt/domain";

type NewBreed = Readonly<{ species: BreedSpecies; breed: string; requestedBy: string }>;
type Outcome = Readonly<{ factSheet: BreedFactSheet; usage: BreedResearchUsage } | { error: string; usage?: BreedResearchUsage }>;
const iso = (value: unknown) => new Date(value as string).toISOString();
const keyOf = (breed: string) => breed.toLowerCase();
const notFound = () => new DomainError("BREED_NOT_FOUND", "This breed was not found.");
const busy = () => new DomainError("BREED_BUSY", "The Marketing Agent is already researching this breed or has it waiting.");
const notQueued = () => new DomainError("BREED_NOT_QUEUED", "This breed is not waiting on the list.");
const changed = () => new DomainError("BREED_CHANGED", "This fact sheet changed in the meantime. Reload the page and try again.");
type PlanOutcome = Readonly<{ plan: IdeaPlan; usage: BreedResearchUsage } | { error: string; usage?: BreedResearchUsage }>;
const INTERRUPTED = "Stopped by a restart. Click Research again.";
const PLAN_INTERRUPTED = "Stopped by a restart. Click Plan again.";
const planBusy = () => new DomainError("IDEA_BUSY", "The agent is planning or researching this idea right now.");
const mapRow = (r: any): BreedVideo => ({
  id: r.id, species: r.species, breed: r.breed, status: r.status, position: Number(r.position), ...(r.scheduled_week ? { scheduledWeek: r.scheduled_week } : {}),
  ...(r.brief ? { brief: r.brief } : {}), ...(r.plan ? { plan: r.plan as IdeaPlan } : {}),
  ...(r.fact_sheet ? { factSheet: r.fact_sheet as BreedFactSheet } : {}), ...(r.error ? { error: r.error } : {}), ...(r.usage ? { usage: r.usage as BreedResearchUsage } : {}),
  requestedBy: r.requested_by, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at)
});

export class PostgresBreedVideoStore implements BreedVideoRepository {
  constructor(private readonly pool: Pool) {}
  async add(inputs: readonly NewBreed[], status: "QUEUED" | "PENDING", timestamp: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // One writer at a time, so positions stay in the order the list was given.
      await client.query("LOCK TABLE breed_videos IN SHARE ROW EXCLUSIVE MODE");
      let position = Number((await client.query("SELECT COALESCE(MAX(position), 0) AS p FROM breed_videos")).rows[0].p);
      const added: BreedVideo[] = [];
      const existing: string[] = [];
      for (const input of inputs) {
        const q = await client.query(`INSERT INTO breed_videos(id,species,breed,breed_key,position,status,requested_by,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)
          ON CONFLICT (species, breed_key) DO NOTHING RETURNING *`, [randomUUID(), input.species, input.breed, keyOf(input.breed), position + 1, status, input.requestedBy, timestamp]);
        if (q.rows[0]) { position++; added.push(mapRow(q.rows[0])); } else existing.push(input.breed);
      }
      await client.query("COMMIT");
      return { added, existing };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
  async list() { return (await this.pool.query("SELECT * FROM breed_videos ORDER BY position LIMIT 2000")).rows.map(mapRow); }
  async get(id: string) {
    const q = await this.pool.query("SELECT * FROM breed_videos WHERE id=$1", [id]);
    if (!q.rows[0]) throw notFound();
    return mapRow(q.rows[0]);
  }
  async start(id: string, timestamp: string) {
    const q = await this.pool.query("UPDATE breed_videos SET status='PENDING',updated_at=$2 WHERE id=$1 AND status='QUEUED' RETURNING *", [id, timestamp]);
    if (!q.rows[0]) { await this.get(id); throw notQueued(); }
    return mapRow(q.rows[0]);
  }
  async startWeekly(week: string, perWeek: number, timestamp: string) {
    // The advisory lock keeps two workers from both starting this week's breed.
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('breed_videos_weekly'))");
      const done = Number((await client.query("SELECT count(*) AS n FROM breed_videos WHERE scheduled_week=$1", [week])).rows[0].n);
      const q = done >= perWeek ? { rowCount: 0 } : await client.query(`UPDATE breed_videos SET status='PENDING',scheduled_week=$1,updated_at=$2
        WHERE id IN (SELECT id FROM breed_videos WHERE status='QUEUED' AND species<>'IDEA' ORDER BY position LIMIT $3 FOR UPDATE)`, [week, timestamp, perWeek - done]);
      await client.query("COMMIT");
      return q.rowCount ?? 0;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
  async claimNext(timestamp: string) {
    const q = await this.pool.query(`UPDATE breed_videos SET status='RUNNING',error=NULL,updated_at=$1
      WHERE id=(SELECT id FROM breed_videos WHERE status='PENDING' ORDER BY updated_at, position LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [timestamp]);
    return q.rows[0] ? mapRow(q.rows[0]) : undefined;
  }
  async finish(id: string, outcome: Outcome, timestamp: string) {
    if ("factSheet" in outcome) await this.pool.query("UPDATE breed_videos SET status='READY',fact_sheet=$2::jsonb,usage=$3::jsonb,error=NULL,updated_at=$4 WHERE id=$1 AND status='RUNNING'", [id, JSON.stringify(outcome.factSheet), JSON.stringify(outcome.usage), timestamp]);
    else await this.pool.query("UPDATE breed_videos SET status='FAILED',error=$2,usage=COALESCE($3::jsonb,usage),updated_at=$4 WHERE id=$1 AND status='RUNNING'", [id, outcome.error.slice(0, 500), outcome.usage ? JSON.stringify(outcome.usage) : null, timestamp]);
  }
  async saveSheet(id: string, updatedAt: string, factSheet: BreedFactSheet, status: "READY" | "APPROVED", timestamp: string) {
    const q = await this.pool.query("UPDATE breed_videos SET fact_sheet=$3::jsonb,status=$4,updated_at=$5 WHERE id=$1 AND updated_at=$2 AND status IN ('READY','APPROVED') RETURNING *", [id, updatedAt, JSON.stringify(factSheet), status, timestamp]);
    if (!q.rows[0]) { await this.get(id); throw changed(); }
    return mapRow(q.rows[0]);
  }
  async queue(id: string, timestamp: string) {
    const q = await this.pool.query("UPDATE breed_videos SET status='PENDING',error=NULL,updated_at=$2 WHERE id=$1 AND status IN ('READY','FAILED','APPROVED')", [id, timestamp]);
    if (!q.rowCount) { const item = await this.get(id); throw item.status === "QUEUED" ? notQueued() : busy(); }
  }
  async remove(id: string) {
    const q = await this.pool.query("DELETE FROM breed_videos WHERE id=$1 AND status NOT IN ('RUNNING','PLAN_RUNNING')", [id]);
    if (!q.rowCount) { await this.get(id); throw busy(); }
  }
  async failInterrupted(timestamp: string) {
    const q = await this.pool.query("UPDATE breed_videos SET status='FAILED',error=$2,updated_at=$1 WHERE status='RUNNING'", [timestamp, INTERRUPTED]);
    const plans = await this.pool.query("UPDATE breed_videos SET status='FAILED',error=$2,updated_at=$1 WHERE status='PLAN_RUNNING'", [timestamp, PLAN_INTERRUPTED]);
    return (q.rowCount ?? 0) + (plans.rowCount ?? 0);
  }
  async addIdea(input: Readonly<{ breed: string; brief: string; requestedBy: string }>, timestamp: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("LOCK TABLE breed_videos IN SHARE ROW EXCLUSIVE MODE");
      const position = Number((await client.query("SELECT COALESCE(MAX(position), 0) AS p FROM breed_videos")).rows[0].p) + 1;
      const id = randomUUID();
      // an idea's key is its own id: two ideas may share a title
      const q = await client.query(`INSERT INTO breed_videos(id,species,breed,breed_key,position,status,brief,requested_by,created_at,updated_at) VALUES($1,'IDEA',$2,$7,$3,'PLAN_PENDING',$4,$5,$6,$6) RETURNING *`,
        [id, input.breed, position, input.brief, input.requestedBy, timestamp, id]);
      await client.query("COMMIT");
      return mapRow(q.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
  async claimNextPlan(timestamp: string) {
    const q = await this.pool.query(`UPDATE breed_videos SET status='PLAN_RUNNING',error=NULL,updated_at=$1
      WHERE id=(SELECT id FROM breed_videos WHERE status='PLAN_PENDING' ORDER BY updated_at, position LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [timestamp]);
    return q.rows[0] ? mapRow(q.rows[0]) : undefined;
  }
  async finishPlan(id: string, outcome: PlanOutcome, timestamp: string) {
    if ("plan" in outcome) await this.pool.query("UPDATE breed_videos SET status='PLAN_READY',plan=$2::jsonb,breed=$3,usage=$4::jsonb,error=NULL,updated_at=$5 WHERE id=$1 AND status='PLAN_RUNNING'", [id, JSON.stringify(outcome.plan), outcome.plan.title, JSON.stringify(outcome.usage), timestamp]);
    else await this.pool.query("UPDATE breed_videos SET status='FAILED',error=$2,usage=COALESCE($3::jsonb,usage),updated_at=$4 WHERE id=$1 AND status='PLAN_RUNNING'", [id, outcome.error.slice(0, 500), outcome.usage ? JSON.stringify(outcome.usage) : null, timestamp]);
  }
  async savePlan(id: string, updatedAt: string, plan: IdeaPlan, research: boolean, timestamp: string) {
    const q = await this.pool.query("UPDATE breed_videos SET plan=$3::jsonb,breed=$4,status=$5,updated_at=$6 WHERE id=$1 AND updated_at=$2 AND status='PLAN_READY' RETURNING *", [id, updatedAt, JSON.stringify(plan), plan.title, research ? "PENDING" : "PLAN_READY", timestamp]);
    if (!q.rows[0]) { await this.get(id); throw changed(); }
    return mapRow(q.rows[0]);
  }
  async replan(id: string, brief: string, timestamp: string) {
    const q = await this.pool.query("UPDATE breed_videos SET status='PLAN_PENDING',brief=$2,error=NULL,updated_at=$3 WHERE id=$1 AND species='IDEA' AND status IN ('PLAN_READY','FAILED','READY','APPROVED') RETURNING *", [id, brief, timestamp]);
    if (!q.rows[0]) { await this.get(id); throw planBusy(); }
    return mapRow(q.rows[0]);
  }
  async schedule(): Promise<BreedSchedule> {
    const row = (await this.pool.query("SELECT enabled, per_week FROM breed_video_schedule WHERE id=1")).rows[0];
    return row ? { enabled: Boolean(row.enabled), perWeek: Number(row.per_week) } : { enabled: false, perWeek: 1 };
  }
  async setSchedule(schedule: BreedSchedule) {
    await this.pool.query(`INSERT INTO breed_video_schedule(id,enabled,per_week,updated_at) VALUES(1,$1,$2,now())
      ON CONFLICT (id) DO UPDATE SET enabled=EXCLUDED.enabled,per_week=EXCLUDED.per_week,updated_at=EXCLUDED.updated_at`, [schedule.enabled, schedule.perWeek]);
    return this.schedule();
  }
}

export class InMemoryBreedVideoStore implements BreedVideoRepository {
  private readonly items = new Map<string, BreedVideo>();
  private plan: BreedSchedule = { enabled: false, perWeek: 1 };
  private find(id: string) { const item = this.items.get(id); if (!item) throw notFound(); return item; }
  private put(item: BreedVideo) { this.items.set(item.id, item); return structuredClone(item); }
  private static without(item: BreedVideo, key: "error"): BreedVideo { const copy: Record<string, unknown> = { ...item }; delete copy[key]; return copy as BreedVideo; }
  private sorted() { return [...this.items.values()].sort((a, b) => a.position - b.position); }
  async add(inputs: readonly NewBreed[], status: "QUEUED" | "PENDING", timestamp: string) {
    let position = Math.max(0, ...[...this.items.values()].map((item) => item.position));
    const added: BreedVideo[] = [];
    const existing: string[] = [];
    for (const input of inputs) {
      if ([...this.items.values()].some((item) => item.species === input.species && keyOf(item.breed) === keyOf(input.breed))) { existing.push(input.breed); continue; }
      added.push(this.put({ id: randomUUID(), species: input.species, breed: input.breed, status, position: ++position, requestedBy: input.requestedBy, createdAt: timestamp, updatedAt: timestamp }));
    }
    return { added, existing };
  }
  async list() { return this.sorted().map((item) => structuredClone(item)); }
  async get(id: string) { return structuredClone(this.find(id)); }
  async start(id: string, timestamp: string) {
    const item = this.find(id);
    if (item.status !== "QUEUED") throw notQueued();
    return this.put({ ...item, status: "PENDING", updatedAt: timestamp });
  }
  async startWeekly(week: string, perWeek: number, timestamp: string) {
    const done = [...this.items.values()].filter((item) => item.scheduledWeek === week).length;
    const next = this.sorted().filter((item) => item.status === "QUEUED" && item.species !== "IDEA").slice(0, Math.max(0, perWeek - done));
    for (const item of next) this.put({ ...item, status: "PENDING", scheduledWeek: week, updatedAt: timestamp });
    return next.length;
  }
  async claimNext(timestamp: string) {
    const next = [...this.items.values()].filter((item) => item.status === "PENDING").sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.position - b.position)[0];
    return next ? this.put({ ...InMemoryBreedVideoStore.without(next, "error"), status: "RUNNING", updatedAt: timestamp }) : undefined;
  }
  async finish(id: string, outcome: Outcome, timestamp: string) {
    const item = this.find(id);
    if (item.status !== "RUNNING") return;
    if ("factSheet" in outcome) this.put({ ...InMemoryBreedVideoStore.without(item, "error"), status: "READY", factSheet: outcome.factSheet, usage: outcome.usage, updatedAt: timestamp });
    else this.put({ ...item, status: "FAILED", error: outcome.error.slice(0, 500), ...(outcome.usage ? { usage: outcome.usage } : {}), updatedAt: timestamp });
  }
  async saveSheet(id: string, updatedAt: string, factSheet: BreedFactSheet, status: "READY" | "APPROVED", timestamp: string) {
    const item = this.find(id);
    if (item.updatedAt !== updatedAt || (item.status !== "READY" && item.status !== "APPROVED")) throw changed();
    return this.put({ ...item, factSheet, status, updatedAt: timestamp });
  }
  async queue(id: string, timestamp: string) {
    const item = this.find(id);
    if (item.status === "QUEUED") throw notQueued();
    if (item.status === "RUNNING" || item.status === "PENDING" || item.status.startsWith("PLAN_")) throw busy();
    this.put({ ...InMemoryBreedVideoStore.without(item, "error"), status: "PENDING", updatedAt: timestamp });
  }
  async remove(id: string) { const status = this.find(id).status; if (status === "RUNNING" || status === "PLAN_RUNNING") throw busy(); this.items.delete(id); }
  async failInterrupted(timestamp: string) {
    const running = [...this.items.values()].filter((item) => item.status === "RUNNING" || item.status === "PLAN_RUNNING");
    for (const item of running) this.put({ ...item, status: "FAILED", error: item.status === "RUNNING" ? INTERRUPTED : PLAN_INTERRUPTED, updatedAt: timestamp });
    return running.length;
  }
  async addIdea(input: Readonly<{ breed: string; brief: string; requestedBy: string }>, timestamp: string) {
    const position = Math.max(0, ...[...this.items.values()].map((item) => item.position)) + 1;
    return this.put({ id: randomUUID(), species: "IDEA", breed: input.breed, brief: input.brief, status: "PLAN_PENDING", position, requestedBy: input.requestedBy, createdAt: timestamp, updatedAt: timestamp });
  }
  async claimNextPlan(timestamp: string) {
    const next = [...this.items.values()].filter((item) => item.status === "PLAN_PENDING").sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.position - b.position)[0];
    return next ? this.put({ ...InMemoryBreedVideoStore.without(next, "error"), status: "PLAN_RUNNING", updatedAt: timestamp }) : undefined;
  }
  async finishPlan(id: string, outcome: PlanOutcome, timestamp: string) {
    const item = this.find(id);
    if (item.status !== "PLAN_RUNNING") return;
    if ("plan" in outcome) this.put({ ...InMemoryBreedVideoStore.without(item, "error"), status: "PLAN_READY", plan: outcome.plan, breed: outcome.plan.title, usage: outcome.usage, updatedAt: timestamp });
    else this.put({ ...item, status: "FAILED", error: outcome.error.slice(0, 500), ...(outcome.usage ? { usage: outcome.usage } : {}), updatedAt: timestamp });
  }
  async savePlan(id: string, updatedAt: string, plan: IdeaPlan, research: boolean, timestamp: string) {
    const item = this.find(id);
    if (item.updatedAt !== updatedAt || item.status !== "PLAN_READY") throw changed();
    return this.put({ ...item, plan, breed: plan.title, status: research ? "PENDING" : "PLAN_READY", updatedAt: timestamp });
  }
  async replan(id: string, brief: string, timestamp: string) {
    const item = this.find(id);
    if (item.species !== "IDEA" || !["PLAN_READY", "FAILED", "READY", "APPROVED"].includes(item.status)) throw planBusy();
    return this.put({ ...InMemoryBreedVideoStore.without(item, "error"), status: "PLAN_PENDING", brief, updatedAt: timestamp });
  }
  async schedule() { return { ...this.plan }; }
  async setSchedule(schedule: BreedSchedule) { this.plan = { ...schedule }; return { ...this.plan }; }
}
