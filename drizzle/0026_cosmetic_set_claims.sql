CREATE TABLE cosmetic_set_claims (
  id integer PRIMARY KEY AUTOINCREMENT,
  set_id text NOT NULL,
  bonus integer NOT NULL,
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `cosmetic_set_claims_set` ON `cosmetic_set_claims` (`set_id`);
