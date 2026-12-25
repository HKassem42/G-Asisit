CREATE TABLE journal_trade_tags (
  id integer PRIMARY KEY AUTOINCREMENT,
  sell_id integer NOT NULL,
  setup_tag text NOT NULL,
  plan_followed integer NOT NULL,
  mood text NOT NULL,
  note text NOT NULL DEFAULT '',
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `journal_trade_tags_sell_unique` ON `journal_trade_tags` (`sell_id`);
