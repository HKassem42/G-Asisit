CREATE TABLE `bracket_orders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`take_profit` real NOT NULL,
	`stop_loss` real NOT NULL,
	`entry_price` real NOT NULL,
	`qty` real NOT NULL,
	`created_at` integer NOT NULL
);
