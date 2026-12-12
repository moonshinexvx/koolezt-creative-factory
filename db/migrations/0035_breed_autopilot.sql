-- Breed autopilot: the weekly breed goes from research to posted Reels without clicks (owner's choice, 2026-12-12).
-- One settings row; one row per video sent to Publisher; and the notices (failures) sent to the owner, once per key.
CREATE TABLE IF NOT EXISTS breed_autopilot (
  id integer PRIMARY KEY CHECK (id = 1),
  enabled boolean NOT NULL,
  account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  enabled_at timestamptz,
  updated_at timestamptz NOT NULL
);
INSERT INTO breed_autopilot (id, enabled, updated_at) VALUES (1, false, now()) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS breed_posts (
  clip_id uuid PRIMARY KEY REFERENCES breed_clips(id) ON DELETE CASCADE,
  breed_video_id uuid NOT NULL REFERENCES breed_videos(id) ON DELETE CASCADE,
  scheduled_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('SENDING', 'SCHEDULED', 'POSTED', 'FAILED')),
  publisher_post_id text,
  links jsonb,
  error text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS breed_notices (
  key text PRIMARY KEY CHECK (char_length(key) <= 300),
  message text NOT NULL,
  created_at timestamptz NOT NULL,
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS breed_notices_unsent_idx ON breed_notices (created_at) WHERE sent_at IS NULL;
