CREATE TABLE rush_sessions (
  id integer PRIMARY KEY AUTOINCREMENT,
  day_key text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  windows text NOT NULL,
  current_index integer NOT NULL DEFAULT 0,
  score integer NOT NULL DEFAULT 0,
  attempted integer NOT NULL DEFAULT 0,
  current_streak integer NOT NULL DEFAULT 0,
  best_streak integer NOT NULL DEFAULT 0,
  scored_eligible integer NOT NULL DEFAULT 0,
  credit_awarded integer NOT NULL DEFAULT 0,
  started_at integer NOT NULL,
  completed_at integer
);
--> statement-breakpoint
CREATE TABLE rush_credits (
  id integer PRIMARY KEY AUTOINCREMENT,
  day_key text NOT NULL,
  session_id integer NOT NULL,
  xp integer NOT NULL DEFAULT 10,
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `rush_credits_once_per_day` ON `rush_credits` (`day_key`);
