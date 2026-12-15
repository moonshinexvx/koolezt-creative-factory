import type { Pool } from "pg";
import type { AdRenderPlace, RenderSettingsRepository } from "@koolezt/domain";

/** One row (migration 0037); without it ad videos render on the server. */
export class PostgresRenderSettingsStore implements RenderSettingsRepository {
  constructor(private readonly pool: Pool) {}
  async adVideos(): Promise<AdRenderPlace> {
    const row = (await this.pool.query("SELECT ad_videos FROM render_settings WHERE id=1")).rows[0];
    return row?.ad_videos === "PC" ? "PC" : "SERVER";
  }
  async setAdVideos(place: AdRenderPlace): Promise<AdRenderPlace> {
    await this.pool.query(`INSERT INTO render_settings(id,ad_videos,updated_at) VALUES(1,$1,now())
      ON CONFLICT (id) DO UPDATE SET ad_videos=EXCLUDED.ad_videos,updated_at=EXCLUDED.updated_at`, [place]);
    return this.adVideos();
  }
}

export class InMemoryRenderSettingsStore implements RenderSettingsRepository {
  private place: AdRenderPlace = "SERVER";
  async adVideos() { return this.place; }
  async setAdVideos(place: AdRenderPlace) { this.place = place; return this.place; }
}
