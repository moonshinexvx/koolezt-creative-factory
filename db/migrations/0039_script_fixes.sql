-- Marketing Manager script fixes (2026-12-18): Claude rewrites a reviewed video's script from the review's notes;
-- the owner approves (possibly after editing) or discards. Paid; never repeated by itself.
CREATE TABLE IF NOT EXISTS video_script_fixes (
  id uuid PRIMARY KEY,
  video_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'PROPOSED', 'APPLIED', 'DISCARDED', 'FAILED')),
  based_on timestamptz NOT NULL,
  before jsonb NOT NULL, after jsonb, changes jsonb, by_hand jsonb, usage jsonb,
  error text CHECK (error IS NULL OR char_length(error) <= 1000),
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS video_script_fixes_video_idx ON video_script_fixes (video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS video_script_fixes_waiting_idx ON video_script_fixes (status, created_at) WHERE status IN ('PENDING', 'RUNNING');
