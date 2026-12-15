-- Idea videos (2026-12-15): any video idea the owner types. The agent plans it (plan, PLAN_* statuses), the owner edits
-- and approves the plan, then the breed flow does the rest: research, checked facts, scripts, papercut art and videos.
-- species IDEA; brief: the owner's idea; plan: the agent's plan as approved. Its art is a paper scene for the hook
-- (prop:N:h) and each line (prop:N:M), or a framed free-licence photo (photo:N:M). Ideas are never planned weekly nor
-- posted by the autopilot. An idea's breed_key is its own id, so two ideas may share a title.
ALTER TABLE breed_videos ADD COLUMN IF NOT EXISTS brief text CHECK (brief IS NULL OR char_length(brief) <= 2000);
ALTER TABLE breed_videos ADD COLUMN IF NOT EXISTS plan jsonb;
ALTER TABLE breed_videos DROP CONSTRAINT IF EXISTS breed_videos_species_check;
ALTER TABLE breed_videos ADD CONSTRAINT breed_videos_species_check CHECK (species IN ('DOG', 'CAT', 'IDEA'));
ALTER TABLE breed_videos DROP CONSTRAINT IF EXISTS breed_videos_status_check;
ALTER TABLE breed_videos ADD CONSTRAINT breed_videos_status_check CHECK (status IN ('QUEUED', 'PENDING', 'RUNNING', 'READY', 'FAILED', 'APPROVED', 'PLAN_PENDING', 'PLAN_RUNNING', 'PLAN_READY'));
ALTER TABLE breed_art DROP CONSTRAINT IF EXISTS breed_art_key_check;
ALTER TABLE breed_art ADD CONSTRAINT breed_art_key_check CHECK (key ~ '^(pose:(sit|wave|side|happy)|prop:[0-9]+:([0-9]+|h)|photo:[0-9]+:[0-9]+)$');
