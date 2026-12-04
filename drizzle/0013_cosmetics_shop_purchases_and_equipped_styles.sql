ALTER TABLE `player_profile` ADD COLUMN `card_frame` text DEFAULT 'default' NOT NULL;
--> statement-breakpoint
ALTER TABLE `player_profile` ADD COLUMN `nameplate_style` text DEFAULT 'default' NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `cosmetic_purchases` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`item_id` text NOT NULL,
	`price` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `cosmetic_purchases_item` ON `cosmetic_purchases` (`item_id`);
