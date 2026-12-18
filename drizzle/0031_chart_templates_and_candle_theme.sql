CREATE TABLE chart_templates (
  id integer PRIMARY KEY AUTOINCREMENT,
  name text NOT NULL,
  settings text NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `chart_templates_name_unique` ON `chart_templates` (lower(`name`));
--> statement-breakpoint
ALTER TABLE player_profile ADD COLUMN candle_theme text NOT NULL DEFAULT 'classic';
