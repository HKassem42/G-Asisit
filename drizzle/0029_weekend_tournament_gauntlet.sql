CREATE TABLE gauntlet_entries (
  id integer PRIMARY KEY AUTOINCREMENT,
  weekend_key text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  current_round integer NOT NULL DEFAULT 0,
  seeds text NOT NULL,
  qf_duel_id integer,
  sf_duel_id integer,
  final_duel_id integer,
  eliminated_round integer,
  bonus_coins integer NOT NULL DEFAULT 0,
  champion_at integer,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `gauntlet_entries_once_per_weekend` ON `gauntlet_entries` (`weekend_key`);
--> statement-breakpoint
CREATE TABLE gauntlet_bonus_claims (
  id integer PRIMARY KEY AUTOINCREMENT,
  weekend_key text NOT NULL,
  coins integer NOT NULL,
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `gauntlet_bonus_once_per_weekend` ON `gauntlet_bonus_claims` (`weekend_key`);
