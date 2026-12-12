-- Creator Agent for breed fact videos. breed_art: the images an image model makes for one breed (four poses of the
-- breed and one prop per fact line), each one paid call made from a click, never repeated automatically.
-- breed_clips: one papercut video per approved script; the server makes the voice, a PC render worker records the
-- video under a lease (the same rules as plan_render_jobs), and the server checks the upload before it is READY.
CREATE TABLE IF NOT EXISTS breed_art (
  id uuid PRIMARY KEY,
  breed_video_id uuid NOT NULL REFERENCES breed_videos(id) ON DELETE CASCADE,
  key text NOT NULL CHECK (key ~ '^(pose:(sit|wave|side|happy)|prop:[0-9]+:[0-9]+)$'),
  prompt text NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'READY', 'FAILED')),
  asset_id text,
  model text,
  error text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (breed_video_id, key)
);
CREATE INDEX IF NOT EXISTS breed_art_pending_idx ON breed_art (created_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS breed_clips (
  id uuid PRIMARY KEY,
  breed_video_id uuid NOT NULL REFERENCES breed_videos(id) ON DELETE CASCADE,
  script_index integer NOT NULL CHECK (script_index BETWEEN 0 AND 9),
  status text NOT NULL CHECK (status IN ('QUEUED', 'PREPARING', 'WAITING', 'RENDERING', 'READY', 'FAILED')),
  recipe jsonb,
  worker_id text,
  lease_token_hash text,
  lease_expires_at timestamptz,
  progress_stage text,
  progress_percent integer,
  output_upload_asset_id text,
  output_asset_id text,
  output_duration_ms integer,
  error text,
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (breed_video_id, script_index)
);
CREATE INDEX IF NOT EXISTS breed_clips_queued_idx ON breed_clips (updated_at) WHERE status = 'QUEUED';
CREATE INDEX IF NOT EXISTS breed_clips_render_idx ON breed_clips (updated_at) WHERE status IN ('WAITING', 'RENDERING');
