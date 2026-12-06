-- Ad Research: winning US ads that Muse lists weekly in a Google Sheet, one row per Ad Library ad,
-- with Claude's marketing notes for Koolezt products.
CREATE TABLE IF NOT EXISTS ad_research_ads (
  id uuid PRIMARY KEY,
  library_id text NOT NULL UNIQUE CHECK (library_id ~ '^[0-9]{5,25}$'),
  week text NOT NULL,
  checked_on date,
  niche text NOT NULL DEFAULT '',
  advertiser text NOT NULL DEFAULT '',
  product text NOT NULL DEFAULT '',
  running_since date,
  months_running numeric,
  video_length text NOT NULL DEFAULT '',
  hook text NOT NULL DEFAULT '',
  headline text NOT NULL DEFAULT '',
  main_text text NOT NULL DEFAULT '',
  ad_copies integer,
  landing_page text NOT NULL DEFAULT '',
  platforms text NOT NULL DEFAULT '',
  ad_link text NOT NULL,
  image_url text,
  image_checked boolean NOT NULL DEFAULT false,
  analysis_status text NOT NULL DEFAULT 'PENDING' CHECK (analysis_status IN ('PENDING', 'RUNNING', 'DONE', 'FAILED')),
  analysis jsonb,
  analysis_error text,
  first_seen_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS ad_research_ads_pending_idx ON ad_research_ads (first_seen_at) WHERE analysis_status = 'PENDING';
