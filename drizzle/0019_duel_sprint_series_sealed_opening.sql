ALTER TABLE `duels` ADD `series_id` text;--> statement-breakpoint
ALTER TABLE `duels` ADD `game_number` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `duels` ADD `phase` text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE `duels` ADD `buying_power` integer DEFAULT 1000 NOT NULL;--> statement-breakpoint
ALTER TABLE `duels` ADD `accept_deadline_at` integer;--> statement-breakpoint
ALTER TABLE `duels` ADD `accepted_at` integer;--> statement-breakpoint
ALTER TABLE `duels` ADD `sealed_ends_at` integer;--> statement-breakpoint
ALTER TABLE `duels` ADD `sprint_started_at` integer;--> statement-breakpoint
ALTER TABLE `duels` ADD `sprint_ends_at` integer;--> statement-breakpoint
ALTER TABLE `duels` ADD `your_pick_pct` integer;--> statement-breakpoint
ALTER TABLE `duels` ADD `opp_pick_pct` integer;--> statement-breakpoint
ALTER TABLE `duels` ADD `pick_revealed_at` integer;--> statement-breakpoint
ALTER TABLE `duels` ADD `opening_price` real;--> statement-breakpoint
ALTER TABLE `duels` ADD `your_cash` real DEFAULT 1000 NOT NULL;--> statement-breakpoint
ALTER TABLE `duels` ADD `your_btc` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `duels` ADD `opp_cash` real DEFAULT 1000 NOT NULL;--> statement-breakpoint
ALTER TABLE `duels` ADD `opp_btc` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `duels` ADD `bot_moves_done` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `duels` ADD `result_reason` text;--> statement-breakpoint
CREATE TABLE `duel_trades` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`duel_id` integer NOT NULL,
	`side` text NOT NULL,
	`kind` text NOT NULL,
	`coins` real NOT NULL,
	`qty` real NOT NULL,
	`price` real NOT NULL,
	`qualifying` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);--> statement-breakpoint
CREATE INDEX `duel_trades_duel_idx` ON `duel_trades` (`duel_id`);--> statement-breakpoint
CREATE TABLE `duel_ticks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`duel_id` integer NOT NULL,
	`price` real NOT NULL,
	`your_equity` real NOT NULL,
	`opp_equity` real NOT NULL,
	`created_at` integer NOT NULL
);--> statement-breakpoint
CREATE INDEX `duel_ticks_duel_idx` ON `duel_ticks` (`duel_id`);
