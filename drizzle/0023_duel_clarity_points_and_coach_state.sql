ALTER TABLE duels ADD COLUMN your_points REAL;
--> statement-breakpoint
ALTER TABLE duels ADD COLUMN opp_points REAL;
--> statement-breakpoint
ALTER TABLE player_profile ADD COLUMN coach_duel_state TEXT NOT NULL DEFAULT 'pending';
