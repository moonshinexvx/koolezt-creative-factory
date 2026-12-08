/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { DomainError } from "@koolezt/domain";
import type { BreedFactSheet, BreedResearchUsage, BreedSpecies, BreedVideo, BreedVideoRepository } from "@koolezt/domain";

const iso = (value: unknown) => new Date(value as string).toISOString();
const keyOf = (breed: string) => breed.toLowerCase();
const notFound = () => new DomainError("BREED_NOT_FOUND", "This breed was not found.");
const exists = (breed: string) => new DomainError("BREED_EXISTS", `${breed} is already on the list.`);
const busy = () => new DomainError("BREED_BUSY", "The Marketing Agent is researching this breed right now.");
const mapRow = (r: any): BreedVideo => ({
  id: r.id, species: r.species, breed: r.breed, status: r.status,
  ...(r.fact_sheet ? { factSheet: r.fact_sheet as BreedFactSheet } : {}), ...(r.error ? { error: r.error } : {}), ...(r.usage ? { usage: r.usage as BreedResearchUsage } : {}),
  requestedBy: r.requested_by, ...(r.approved_by ? { approvedBy: r.approved_by } : {}), ...(r.approved_at ? { approvedAt: iso(r.approved_at) } : {}),
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at)
});

export class PostgresBreedVideoStore implements BreedVideoRepository {
  constructor(private readonly pool: Pool) {}
  async create(input: Readonly<{ species: BreedSpecies; breed: string; requestedBy: string }>, timestamp: string) {
    const q = await this.pool.query(`INSERT INTO breed_videos(id,species,breed,breed_key,requested_by,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$6)
      ON CONFLICT (species, breed_key) DO NOTHING RETURNING *`, [randomUUID(), input.species, input.breed, keyOf(input.breed), input.requestedBy, timestamp]);
    if (!q.rows[0]) throw exists(input.breed);
    return mapRow(q.rows[0]);
  }
  async list() { return (await this.pool.query("SELECT * FROM breed_videos ORDER BY created_at DESC LIMIT 1000")).rows.map(mapRow); }
  async get(id: string) {
    const q = await this.pool.query("SELECT * FROM breed_videos WHERE id=$1", [id]);
    if (!q.rows[0]) throw notFound();
    return mapRow(q.rows[0]);
  }
  async claimNext(timestamp: string) {
    const q = await this.pool.query(`UPDATE breed_videos SET status='RUNNING',error=NULL,updated_at=$1
      WHERE id=(SELECT id FROM breed_videos WHERE status='PENDING' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [timestamp]);
    return q.rows[0] ? mapRow(q.rows[0]) : undefined;
  }
  async finish(id: string, outcome: Readonly<{ factSheet: BreedFactSheet; usage: BreedResearchUsage } | { error: string; usage?: BreedResearchUsage }>, timestamp: string) {
    if ("factSheet" in outcome) await this.pool.query("UPDATE breed_videos SET status='READY',fact_sheet=$2::jsonb,usage=$3::jsonb,error=NULL,updated_at=$4 WHERE id=$1 AND status='RUNNING'", [id, JSON.stringify(outcome.factSheet), JSON.stringify(outcome.usage), timestamp]);
    else await this.pool.query("UPDATE breed_videos SET status='FAILED',error=$2,usage=COALESCE($3::jsonb,usage),updated_at=$4 WHERE id=$1 AND status='RUNNING'", [id, outcome.error.slice(0, 500), outcome.usage ? JSON.stringify(outcome.usage) : null, timestamp]);
  }
  async queue(id: string, timestamp: string) {
    const q = await this.pool.query("UPDATE breed_videos SET status='PENDING',error=NULL,approved_by=NULL,approved_at=NULL,updated_at=$2 WHERE id=$1 AND status<>'RUNNING' AND status<>'PENDING'", [id, timestamp]);
    if (!q.rowCount) { await this.get(id); throw busy(); }
  }
  async approve(id: string, actor: string, timestamp: string) {
    const q = await this.pool.query("UPDATE breed_videos SET status='APPROVED',approved_by=$2,approved_at=$3,updated_at=$3 WHERE id=$1 AND status='READY' AND fact_sheet IS NOT NULL RETURNING *", [id, actor, timestamp]);
    if (!q.rows[0]) { await this.get(id); throw new DomainError("BREED_NOT_READY", "Only a finished fact sheet can be approved."); }
    return mapRow(q.rows[0]);
  }
  async remove(id: string) {
    const q = await this.pool.query("DELETE FROM breed_videos WHERE id=$1 AND status<>'RUNNING'", [id]);
    if (!q.rowCount) { await this.get(id); throw busy(); }
  }
  async failInterrupted(timestamp: string) {
    const q = await this.pool.query("UPDATE breed_videos SET status='FAILED',error='Stopped by a restart. Click Research again.',updated_at=$1 WHERE status='RUNNING'", [timestamp]);
    return q.rowCount ?? 0;
  }
}

export class InMemoryBreedVideoStore implements BreedVideoRepository {
  private readonly items = new Map<string, BreedVideo>();
  private find(id: string) { const item = this.items.get(id); if (!item) throw notFound(); return item; }
  private put(item: BreedVideo) { this.items.set(item.id, item); return structuredClone(item); }
  private static strip(item: BreedVideo, keys: readonly (keyof BreedVideo)[]): BreedVideo { const copy: Record<string, unknown> = { ...item }; for (const key of keys) delete copy[key]; return copy as BreedVideo; }
  async create(input: Readonly<{ species: BreedSpecies; breed: string; requestedBy: string }>, timestamp: string) {
    if ([...this.items.values()].some((item) => item.species === input.species && keyOf(item.breed) === keyOf(input.breed))) throw exists(input.breed);
    return this.put({ id: randomUUID(), species: input.species, breed: input.breed, status: "PENDING", requestedBy: input.requestedBy, createdAt: timestamp, updatedAt: timestamp });
  }
  async list() { return [...this.items.values()].reverse().map((item) => structuredClone(item)); }
  async get(id: string) { return structuredClone(this.find(id)); }
  async claimNext(timestamp: string) {
    const next = [...this.items.values()].find((item) => item.status === "PENDING");
    return next ? this.put({ ...InMemoryBreedVideoStore.strip(next, ["error"]), status: "RUNNING", updatedAt: timestamp }) : undefined;
  }
  async finish(id: string, outcome: Readonly<{ factSheet: BreedFactSheet; usage: BreedResearchUsage } | { error: string; usage?: BreedResearchUsage }>, timestamp: string) {
    const item = this.find(id);
    if (item.status !== "RUNNING") return;
    if ("factSheet" in outcome) this.put({ ...InMemoryBreedVideoStore.strip(item, ["error"]), status: "READY", factSheet: outcome.factSheet, usage: outcome.usage, updatedAt: timestamp });
    else this.put({ ...item, status: "FAILED", error: outcome.error.slice(0, 500), ...(outcome.usage ? { usage: outcome.usage } : {}), updatedAt: timestamp });
  }
  async queue(id: string, timestamp: string) {
    const item = this.find(id);
    if (item.status === "RUNNING" || item.status === "PENDING") throw busy();
    this.put({ ...InMemoryBreedVideoStore.strip(item, ["error", "approvedBy", "approvedAt"]), status: "PENDING", updatedAt: timestamp });
  }
  async approve(id: string, actor: string, timestamp: string) {
    const item = this.find(id);
    if (item.status !== "READY" || !item.factSheet) throw new DomainError("BREED_NOT_READY", "Only a finished fact sheet can be approved.");
    return this.put({ ...item, status: "APPROVED", approvedBy: actor, approvedAt: timestamp, updatedAt: timestamp });
  }
  async remove(id: string) { if (this.find(id).status === "RUNNING") throw busy(); this.items.delete(id); }
  async failInterrupted(timestamp: string) {
    const running = [...this.items.values()].filter((item) => item.status === "RUNNING");
    for (const item of running) this.put({ ...item, status: "FAILED", error: "Stopped by a restart. Click Research again.", updatedAt: timestamp });
    return running.length;
  }
}
