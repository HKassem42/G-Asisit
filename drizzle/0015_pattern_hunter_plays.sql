CREATE TABLE IF NOT EXISTS `pattern_hunter_plays` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`day_key` text NOT NULL,
	`round_index` integer NOT NULL,
	`cut_ts` integer NOT NULL,
	`kind` text NOT NULL,
	`question` text NOT NULL,
	`choices` text NOT NULL,
	`correct_choice` text NOT NULL,
	`indicator_line` text NOT NULL,
	`outcome_pct` real NOT NULL,
	`chosen` text,
	`correct` integer,
	`reward` integer NOT NULL DEFAULT 0,
	`answered_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `pattern_hunter_day_round` ON `pattern_hunter_plays` (`day_key`, `round_index`);
