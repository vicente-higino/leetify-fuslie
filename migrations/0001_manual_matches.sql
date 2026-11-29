CREATE TABLE IF NOT EXISTS manual_matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finished_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('win', 'loss', 'tie')),
  rank INTEGER NOT NULL CHECK (rank BETWEEN 0 AND 50000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS manual_matches_finished_at_idx
  ON manual_matches (finished_at DESC, id DESC);
