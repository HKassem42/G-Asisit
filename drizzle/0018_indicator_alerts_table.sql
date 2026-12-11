CREATE TABLE `indicator_alerts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`rsi_period` integer,
	`macd_fast` integer,
	`macd_slow` integer,
	`macd_signal` integer,
	`ema_fast` integer,
	`ema_slow` integer,
	`created_at` integer NOT NULL
);
