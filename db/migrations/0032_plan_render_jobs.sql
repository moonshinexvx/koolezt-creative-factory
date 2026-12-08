-- Render jobs for plan videos: the VPS prepares a recipe (voice, music, scene media), then a desktop worker
-- (or the VPS itself as the backup) renders it under a renewable lease.
CREATE TABLE plan_render_jobs (
  id uuid PRIMARY KEY,
  video_id uuid NOT NULL REFERENCES winner_videos(id) ON DELETE CASCADE,
  operation_key text NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('WAITING', 'CLAIMED', 'RENDERING', 'UPLOADING', 'SUCCEEDED', 'FAILED')),
  recipe jsonb NOT NULL,
  worker_id text,
  lease_token_hash char(64),
  lease_expires_at timestamptz,
  progress_stage text,
  progress_percent integer CHECK (progress_percent IS NULL OR progress_percent BETWEEN 0 AND 100),
  encoder text,
  output_upload_asset_id uuid REFERENCES media_assets(id) ON DELETE SET NULL,
  output_asset_id uuid REFERENCES media_assets(id) ON DELETE SET NULL,
  output_sha256 char(64),
  output_duration_ms integer,
  failure_code text,
  failure_message text,
  server_attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX plan_render_jobs_claim_idx ON plan_render_jobs (state, lease_expires_at, created_at);
CREATE INDEX plan_render_jobs_video_idx ON plan_render_jobs (video_id, created_at DESC);
