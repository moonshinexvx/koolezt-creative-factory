-- Script fixes may now change pictures (2026-12-18): an approved fix that makes new AI scene images remakes the
-- video once they are ready.
ALTER TABLE video_script_fixes ADD COLUMN IF NOT EXISTS remake_when_ready boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS video_script_fixes_remake_idx ON video_script_fixes (updated_at) WHERE remake_when_ready;
