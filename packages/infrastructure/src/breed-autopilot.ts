/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Pool } from "pg";
import type { BreedAutopilotRepository, BreedAutopilotSettings, BreedNotice, BreedPost } from "@koolezt/domain";

const iso = (value: unknown) => new Date(value as string).toISOString();
const json = <T>(value: unknown): T => (typeof value === "string" ? JSON.parse(value) : value) as T;
const mapPost = (r: any): BreedPost => ({
  clipId: r.clip_id, breedVideoId: r.breed_video_id, scheduledAt: iso(r.scheduled_at), status: r.status,
  ...(r.publisher_post_id ? { publisherPostId: r.publisher_post_id } : {}), ...(r.links ? { links: json<string[]>(r.links) } : {}),
  ...(r.error ? { error: r.error } : {}), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at)
});
const mapNotice = (r: any): BreedNotice => ({ key: r.key, message: r.message, createdAt: iso(r.created_at), ...(r.sent_at ? { sentAt: iso(r.sent_at) } : {}) });

export class PostgresBreedAutopilotStore implements BreedAutopilotRepository {
  constructor(private readonly pool: Pool) {}
  async settings(): Promise<BreedAutopilotSettings> {
    const r = (await this.pool.query("SELECT enabled, account_ids, enabled_at, updated_at FROM breed_autopilot WHERE id=1")).rows[0];
    return r ? { enabled: Boolean(r.enabled), accountIds: json<string[]>(r.account_ids) ?? [], ...(r.enabled_at ? { enabledAt: iso(r.enabled_at) } : {}), updatedAt: iso(r.updated_at) } : { enabled: false, accountIds: [] };
  }
  async saveSettings(settings: BreedAutopilotSettings) {
    await this.pool.query(`INSERT INTO breed_autopilot(id,enabled,account_ids,enabled_at,updated_at) VALUES(1,$1,$2,$3,now())
      ON CONFLICT (id) DO UPDATE SET enabled=EXCLUDED.enabled,account_ids=EXCLUDED.account_ids,enabled_at=EXCLUDED.enabled_at,updated_at=EXCLUDED.updated_at`,
    [settings.enabled, JSON.stringify(settings.accountIds), settings.enabledAt ?? null]);
    return this.settings();
  }
  async posts() { return (await this.pool.query("SELECT * FROM breed_posts ORDER BY scheduled_at")).rows.map(mapPost); }
  async savePost(post: BreedPost) {
    await this.pool.query(`INSERT INTO breed_posts(clip_id,breed_video_id,scheduled_at,status,publisher_post_id,links,error,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (clip_id) DO UPDATE SET scheduled_at=EXCLUDED.scheduled_at,status=EXCLUDED.status,publisher_post_id=EXCLUDED.publisher_post_id,links=EXCLUDED.links,error=EXCLUDED.error,updated_at=EXCLUDED.updated_at`,
    [post.clipId, post.breedVideoId, post.scheduledAt, post.status, post.publisherPostId ?? null, post.links ? JSON.stringify(post.links) : null, post.error ?? null, post.createdAt, post.updatedAt]);
  }
  async addNotice(key: string, message: string, timestamp: string) {
    const q = await this.pool.query("INSERT INTO breed_notices(key,message,created_at) VALUES($1,$2,$3) ON CONFLICT (key) DO NOTHING", [key.slice(0, 300), message, timestamp]);
    return (q.rowCount ?? 0) > 0;
  }
  async unsentNotices(since: string, limit: number) {
    return (await this.pool.query("SELECT * FROM breed_notices WHERE sent_at IS NULL AND created_at > $1 ORDER BY created_at LIMIT $2", [since, limit])).rows.map(mapNotice);
  }
  async markNoticeSent(key: string, timestamp: string) { await this.pool.query("UPDATE breed_notices SET sent_at=$2 WHERE key=$1", [key, timestamp]); }
  async notices(limit: number) { return (await this.pool.query("SELECT * FROM breed_notices ORDER BY created_at DESC LIMIT $1", [limit])).rows.map(mapNotice); }
}

export class InMemoryBreedAutopilotStore implements BreedAutopilotRepository {
  private value: BreedAutopilotSettings = { enabled: false, accountIds: [] };
  readonly postRows = new Map<string, BreedPost>();
  readonly noticeRows = new Map<string, BreedNotice>();
  async settings() { return structuredClone(this.value); }
  async saveSettings(settings: BreedAutopilotSettings) { this.value = structuredClone(settings); return this.settings(); }
  async posts() { return [...this.postRows.values()].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt)).map((post) => structuredClone(post)); }
  async savePost(post: BreedPost) { this.postRows.set(post.clipId, structuredClone(post)); }
  async addNotice(key: string, message: string, timestamp: string) {
    if (this.noticeRows.has(key)) return false;
    this.noticeRows.set(key, { key, message, createdAt: timestamp });
    return true;
  }
  async unsentNotices(since: string, limit: number) { return [...this.noticeRows.values()].filter((notice) => !notice.sentAt && notice.createdAt > since).slice(0, limit); }
  async markNoticeSent(key: string, timestamp: string) { const notice = this.noticeRows.get(key); if (notice) this.noticeRows.set(key, { ...notice, sentAt: timestamp }); }
  async notices(limit: number) { return [...this.noticeRows.values()].reverse().slice(0, limit); }
}
