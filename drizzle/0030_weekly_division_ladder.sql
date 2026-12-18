CREATE TABLE division_state (
  id integer PRIMARY KEY,
  division text NOT NULL DEFAULT 'Bronze',
  anchor_week_key text NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE division_history (
  id integer PRIMARY KEY AUTOINCREMENT,
  week_key text NOT NULL,
  from_division text NOT NULL,
  to_division text NOT NULL,
  outcome text NOT NULL,
  rank integer NOT NULL,
  points real NOT NULL,
  finished_duels integer NOT NULL,
  detail text NOT NULL DEFAULT '',
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `division_history_once_per_week` ON `division_history` (`week_key`);
