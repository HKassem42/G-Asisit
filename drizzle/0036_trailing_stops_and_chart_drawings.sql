CREATE TABLE trailing_stops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trail_pct REAL NOT NULL,
  high_water REAL NOT NULL,
  stop_price REAL NOT NULL,
  entry_price REAL NOT NULL,
  qty REAL NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE chart_drawings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  t1 INTEGER NOT NULL,
  p1 REAL NOT NULL,
  t2 INTEGER,
  p2 REAL,
  created_at INTEGER NOT NULL
);
