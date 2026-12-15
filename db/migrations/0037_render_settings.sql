-- Where ad (plan) videos render (owner's choice, 2026-12-15): SERVER, the new VPS that runs only Creative Factory and
-- Publisher, renders them at once and the PC is never given them; PC: the PC renders them, the server is the backup.
-- No row means SERVER. Papercut (breed and idea) videos always render on the PC.
CREATE TABLE IF NOT EXISTS render_settings (
  id integer PRIMARY KEY CHECK (id = 1),
  ad_videos text NOT NULL CHECK (ad_videos IN ('SERVER', 'PC')),
  updated_at timestamptz NOT NULL
);
