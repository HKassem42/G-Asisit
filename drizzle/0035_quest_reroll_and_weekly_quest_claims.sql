CREATE TABLE IF NOT EXISTS `quest_rerolls` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `quest_date` text NOT NULL,
  `from_key` text NOT NULL,
  `to_key` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `quest_rerolls_date` ON `quest_rerolls` (`quest_date`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `weekly_quest_claims` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `week_start` text NOT NULL,
  `quest_key` text NOT NULL,
  `reward` integer NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `weekly_quest_claims_week` ON `weekly_quest_claims` (`week_start`);
