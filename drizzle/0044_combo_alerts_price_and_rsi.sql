CREATE TABLE combo_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level REAL NOT NULL,
  direction TEXT NOT NULL,
  rsi_threshold INTEGER NOT NULL,
  rsi_direction TEXT NOT NULL,
  rsi_period INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
