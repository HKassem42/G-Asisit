CREATE TABLE `limit_orders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`side` text NOT NULL,
	`level` real NOT NULL,
	`coins` integer NOT NULL,
	`created_at` integer NOT NULL
);
