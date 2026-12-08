-- Breed fact videos: the Marketing Agent researches one dog or cat breed on the web (Claude with web search),
-- keeps only facts that two independent sources agree on, and writes a short script the owner approves
-- before the Creator Agent makes the video.
CREATE TABLE IF NOT EXISTS breed_videos (
  id uuid PRIMARY KEY,
  species text NOT NULL CHECK (species IN ('DOG', 'CAT')),
  breed text NOT NULL CHECK (char_length(breed) BETWEEN 2 AND 80),
  breed_key text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RUNNING', 'READY', 'FAILED', 'APPROVED')),
  fact_sheet jsonb,
  error text,
  usage jsonb,
  requested_by text NOT NULL,
  approved_by text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (species, breed_key)
);
CREATE INDEX IF NOT EXISTS breed_videos_pending_idx ON breed_videos (created_at) WHERE status = 'PENDING';
