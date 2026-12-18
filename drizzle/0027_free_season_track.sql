CREATE TABLE seasons (
  id integer PRIMARY KEY,
  start_day_key text NOT NULL,
  end_day_key text NOT NULL,
  final_points integer,
  final_standings text,
  closed_at integer,
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE season_claims (
  id integer PRIMARY KEY AUTOINCREMENT,
  season_id integer NOT NULL,
  milestone_id text NOT NULL,
  reward_coins integer NOT NULL DEFAULT 0,
  claimed_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `season_claims_once` ON `season_claims` (`season_id`, `milestone_id`);
