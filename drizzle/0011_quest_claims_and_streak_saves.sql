CREATE TABLE IF NOT EXISTS `quest_claims` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `quest_date` text NOT NULL,
  `quest_key` text NOT NULL,
  `reward` integer NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `quest_claims_date_quest` ON `quest_claims` (`quest_date`, `quest_key`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `streak_saves` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `day_key` text NOT NULL,
  `kind` text NOT NULL,
  `cost` integer NOT NULL DEFAULT 0,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `streak_saves_day` ON `streak_saves` (`day_key`);
