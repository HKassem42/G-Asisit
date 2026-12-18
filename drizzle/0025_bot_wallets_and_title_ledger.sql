CREATE TABLE bot_wallets (
  name text PRIMARY KEY,
  style text NOT NULL,
  stack integer NOT NULL,
  seeded_stack integer NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE bot_wallet_txns (
  id integer PRIMARY KEY AUTOINCREMENT,
  bot_name text NOT NULL,
  duel_id integer,
  type text NOT NULL,
  amount integer NOT NULL,
  balance_after integer NOT NULL,
  label text NOT NULL DEFAULT '',
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE title_state (
  id integer PRIMARY KEY,
  belt_holder_kind text NOT NULL DEFAULT 'bot',
  belt_holder_name text NOT NULL DEFAULT 'Nova',
  belt_defenses integer NOT NULL DEFAULT 0,
  belt_since integer,
  defense_due_at integer,
  defense_deadline_at integer,
  challenger_name text,
  shot_reset_after_duel_id integer NOT NULL DEFAULT 0,
  crown_holder_kind text NOT NULL DEFAULT 'bot',
  crown_holder_name text NOT NULL DEFAULT 'HodlQueen',
  crown_stack integer NOT NULL DEFAULT 2500,
  crown_since integer,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE title_history (
  id integer PRIMARY KEY AUTOINCREMENT,
  title text NOT NULL,
  event text NOT NULL,
  from_kind text,
  from_name text,
  to_kind text NOT NULL,
  to_name text NOT NULL,
  opponent text,
  score text,
  amount_from integer,
  amount_to integer,
  detail text NOT NULL DEFAULT '',
  created_at integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE duels ADD COLUMN title_kind text;
--> statement-breakpoint
ALTER TABLE duels ADD COLUMN bot_escrow_debited integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE duels ADD COLUMN bot_bounty_escrow integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE duels ADD COLUMN bot_stack_settled integer NOT NULL DEFAULT 0;
