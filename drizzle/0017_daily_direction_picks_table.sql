CREATE TABLE `daily_picks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`day_key` text NOT NULL,
	`pick` text NOT NULL,
	`picked_at` integer NOT NULL,
	`reference_price` real,
	`settlement_price` real,
	`outcome` text,
	`correct` integer,
	`reward` integer DEFAULT 0 NOT NULL,
	`settled_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `daily_picks_day_key_unique` ON `daily_picks` (`day_key`);
