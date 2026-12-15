-- Place videos (2026-12-15): a town, ward or landmark told through its history, in the breed video flow. species PLACE;
-- its art is a paper scene for the hook (prop:N:h) and each line (prop:N:M), or a framed free-licence photo (photo:N:M).
-- Place videos are never planned weekly nor posted by the autopilot.
ALTER TABLE breed_videos DROP CONSTRAINT IF EXISTS breed_videos_species_check;
ALTER TABLE breed_videos ADD CONSTRAINT breed_videos_species_check CHECK (species IN ('DOG', 'CAT', 'PLACE'));
ALTER TABLE breed_art DROP CONSTRAINT IF EXISTS breed_art_key_check;
ALTER TABLE breed_art ADD CONSTRAINT breed_art_key_check CHECK (key ~ '^(pose:(sit|wave|side|happy)|prop:[0-9]+:([0-9]+|h)|photo:[0-9]+:[0-9]+)$');
