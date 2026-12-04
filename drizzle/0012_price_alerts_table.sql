CREATE TABLE `price_alerts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`level` real NOT NULL,
	`direction` text NOT NULL,
	`created_at` integer NOT NULL
);
