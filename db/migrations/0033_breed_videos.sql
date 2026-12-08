-- Breed fact videos: the Marketing Agent researches one dog or cat breed on the web (Claude with web search),
-- keeps only facts that two independent websites agree on, and writes three short scripts the owner approves
-- before the Creator Agent makes the videos. A weekly plan takes the next breed from the list.
CREATE TABLE IF NOT EXISTS breed_videos (
  id uuid PRIMARY KEY,
  species text NOT NULL CHECK (species IN ('DOG', 'CAT')),
  breed text NOT NULL CHECK (char_length(breed) BETWEEN 2 AND 80),
  breed_key text NOT NULL,
  position integer NOT NULL,
  status text NOT NULL CHECK (status IN ('QUEUED', 'PENDING', 'RUNNING', 'READY', 'FAILED', 'APPROVED')),
  scheduled_week text,
  fact_sheet jsonb,
  error text,
  usage jsonb,
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (species, breed_key)
);
CREATE INDEX IF NOT EXISTS breed_videos_pending_idx ON breed_videos (created_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS breed_videos_queue_idx ON breed_videos (position) WHERE status = 'QUEUED';
CREATE INDEX IF NOT EXISTS breed_videos_week_idx ON breed_videos (scheduled_week) WHERE scheduled_week IS NOT NULL;

-- One row: whether the weekly plan is on and how many breeds it starts a week.
CREATE TABLE IF NOT EXISTS breed_video_schedule (
  id integer PRIMARY KEY CHECK (id = 1),
  enabled boolean NOT NULL,
  per_week integer NOT NULL CHECK (per_week BETWEEN 1 AND 7),
  updated_at timestamptz NOT NULL
);
INSERT INTO breed_video_schedule (id, enabled, per_week, updated_at) VALUES (1, false, 1, now()) ON CONFLICT (id) DO NOTHING;
