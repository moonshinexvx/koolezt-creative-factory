-- Marketing Manager (2026-12-17): Claude reviews a product's finished ad videos and picks the ones to run first, using
-- the Meta results of the ads that run them. Video ids are not foreign keys: a deleted video keeps its history.

-- One review of a product's videos (paid; never repeated by itself: one cut off by a restart becomes FAILED).
CREATE TABLE IF NOT EXISTS marketing_reviews (
  id uuid PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'READY', 'FAILED')),
  pick_count integer NOT NULL CHECK (pick_count BETWEEN 1 AND 10),
  video_ids uuid[] NOT NULL,
  notes jsonb, picks jsonb, usage jsonb,
  error text CHECK (error IS NULL OR char_length(error) <= 1000),
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS marketing_reviews_product_idx ON marketing_reviews (product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS marketing_reviews_waiting_idx ON marketing_reviews (status, created_at) WHERE status IN ('PENDING', 'RUNNING');

-- The manager's notes on one video file (a remade video gets new notes).
CREATE TABLE IF NOT EXISTS video_manager_notes (
  video_id uuid NOT NULL,
  output_asset_id text NOT NULL,
  notes jsonb NOT NULL,
  model text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (video_id, output_asset_id)
);

-- Results of each Meta ad that runs a Creative Factory video (read-only copies, refreshed daily).
CREATE TABLE IF NOT EXISTS video_ad_results (
  ad_id text PRIMARY KEY CHECK (ad_id ~ '^[0-9]{5,25}$'),
  video_id uuid NOT NULL,
  account_id text NOT NULL,
  ad_name text NOT NULL,
  campaign_name text, adset_name text, status text, currency text,
  lifetime jsonb NOT NULL, last_7_days jsonb,
  date_start text, date_end text,
  synced_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS video_ad_results_video_idx ON video_ad_results (video_id);

-- The Page post behind each hidden Facebook video Publisher made (looked up once).
CREATE TABLE IF NOT EXISTS video_ad_posts (
  facebook_video_id text PRIMARY KEY CHECK (facebook_video_id ~ '^[0-9]{5,25}$'),
  video_id uuid NOT NULL,
  story_id text NOT NULL CHECK (story_id ~ '^[0-9]+_[0-9]+$'),
  checked_at timestamptz NOT NULL DEFAULT now()
);

-- The last results sync (one row).
CREATE TABLE IF NOT EXISTS ad_results_sync (
  id integer PRIMARY KEY CHECK (id = 1),
  synced_at timestamptz NOT NULL,
  ok boolean NOT NULL,
  error text CHECK (error IS NULL OR char_length(error) <= 1000),
  ads integer NOT NULL, videos integer NOT NULL
);
