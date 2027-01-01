CREATE TABLE chart_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  anchor_t INTEGER NOT NULL,
  anchor_price REAL NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
