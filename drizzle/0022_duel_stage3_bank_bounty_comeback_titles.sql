ALTER TABLE duels ADD COLUMN kind text NOT NULL DEFAULT 'standard';
--> statement-breakpoint
ALTER TABLE duels ADD COLUMN bounty_coins integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE duels ADD COLUMN bounty_holder text;
--> statement-breakpoint
ALTER TABLE duels ADD COLUMN xp_bonus integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE duels ADD COLUMN earned_titles text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE duels ADD COLUMN bank_broken integer NOT NULL DEFAULT 0;
