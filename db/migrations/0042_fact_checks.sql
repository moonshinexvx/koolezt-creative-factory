-- The Marketing Manager checks a product's plans and videos against its facts and photos (2026-12-18), for example
-- after the owner corrects the description; each video that no longer matches gets a script fix with the reasons.
CREATE TABLE IF NOT EXISTS product_fact_checks (
  id uuid PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'READY', 'FAILED')),
  video_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  result jsonb,
  usage jsonb,
  error text CHECK (error IS NULL OR char_length(error) <= 1000),
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS product_fact_checks_waiting_idx ON product_fact_checks (created_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS product_fact_checks_product_idx ON product_fact_checks (product_id, created_at DESC);
ALTER TABLE video_script_fixes ADD COLUMN IF NOT EXISTS reasons jsonb;
