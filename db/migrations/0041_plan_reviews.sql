-- The Marketing Manager may review a written plan before its video is made (2026-12-18): the review is kept with
-- the script fix it wrote.
ALTER TABLE video_script_fixes ADD COLUMN IF NOT EXISTS notes jsonb;
