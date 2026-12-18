CREATE TABLE replay_sessions (
  id integer PRIMARY KEY AUTOINCREMENT,
  day_key text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  step_index integer NOT NULL DEFAULT 0,
  cash real NOT NULL DEFAULT 1000,
  btc_qty real NOT NULL DEFAULT 0,
  candles text NOT NULL,
  calls text NOT NULL DEFAULT '[]',
  scored_eligible integer NOT NULL DEFAULT 0,
  credit_awarded integer NOT NULL DEFAULT 0,
  final_equity real,
  buy_hold_equity real,
  created_at integer NOT NULL,
  completed_at integer
);
--> statement-breakpoint
CREATE TABLE replay_credits (
  id integer PRIMARY KEY AUTOINCREMENT,
  day_key text NOT NULL,
  session_id integer NOT NULL,
  xp integer NOT NULL DEFAULT 10,
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `replay_credits_once_per_day` ON `replay_credits` (`day_key`);
