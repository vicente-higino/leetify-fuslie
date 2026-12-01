ALTER TABLE manual_matches ADD COLUMN leetify_match_id TEXT;

CREATE UNIQUE INDEX manual_matches_leetify_match_id_idx
  ON manual_matches (leetify_match_id)
  WHERE leetify_match_id IS NOT NULL;
