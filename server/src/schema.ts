// Drizzle schema for the G-Asisit Trading Dashboard.
//
// Tables mirror the data model in the project's Production Blueprint (V3)
// (~/workspace/g-asisit-work/README.md): Wallet + CoinTransaction ledger,
// Position as the source of truth for P/L, Trade history, Duel records,
// plus the prototype's ML Signals board and the 8-week build-order
// checklist. This artifact is the duel game only.

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// The player's own card, created in the onboarding flow (welcome →
// sign-in / sign-up → player-card setup). One row (id = 1) in this
// single-player edition. onboarded_at is set when setup completes;
// until then the app shows the new-player flow instead of the tabs.
export const playerProfile = sqliteTable("player_profile", {
  id: integer("id").primaryKey(),
  handle: text("handle").notNull().default(""),
  homeMarket: text("home_market").notNull().default(""),
  // Illustrated avatar + ring color picked in the avatar picker
  // (Profile tab). Ids index the client-side avatar catalog; the
  // server validates them against the same id lists in updateAvatar.
  avatarId: text("avatar_id").notNull().default("crown"),
  ringColor: text("ring_color").notNull().default("lime"),
  // Cosmetics shop (Profile → Customize): the equipped player-card
  // frame and standings nameplate style. Plain ids into the shop
  // catalog (server/src/actions.ts COSMETIC_CATALOG): cardFrame is
  // "default" | "lime" | "violet" | "gold"; nameplateStyle is
  // "default" | "violet" | "gold" | "glow". Ownership of every
  // purchasable piece lives in cosmetic_purchases; ring_color above
  // doubles as the equipped ring (free ids from the picker, or a
  // shop ring's suffix once bought). Purely cosmetic — no gameplay
  // code path ever reads these columns.
  cardFrame: text("card_frame").notNull().default("default"),
  nameplateStyle: text("nameplate_style").notNull().default("default"),
  // Trade-chart indicator settings as one JSON object (periods,
  // toggles, active oscillator pane). The server validates every
  // field in updateIndicatorSettings and getState returns it parsed;
  // the default below is the factory chart setup.
  indicatorSettings: text("indicator_settings")
    .notNull()
    .default(
      '{"emaOn":true,"emaPeriod":20,"rsiPeriod":14,"macdFast":12,"macdSlow":26,"macdSignal":9,"bbOn":false,"bbPeriod":20,"bbStdDev":2,"stochKPeriod":14,"stochDPeriod":3,"oscillator":"rsi"}',
    ),
  onboardedAt: integer("onboarded_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Cosmetics shop purchases: one row per item owned, forever. The
// unique index on item_id makes a second purchase of the same item
// impossible at the storage layer, on top of the buy action's own
// check. The price paid is stamped on the row; the coin spend itself
// is a wallet ledger row (type "cosmetic_purchase"). Ownership is
// the ONLY thing this table grants — items are cosmetic and never
// feed any duel, trade, or stat computation.
export const cosmeticPurchases = sqliteTable("cosmetic_purchases", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  itemId: text("item_id").notNull(), // catalog id, e.g. "ring-teal"
  price: integer("price").notNull(), // coins paid at purchase time
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const wallet = sqliteTable("wallet", {
  id: integer("id").primaryKey(),
  // Coins are integers — no floats (blueprint §1 key DB rules).
  balance: integer("balance").notNull().default(0),
  mmr: integer("mmr").notNull().default(1000),
});

export const walletTxns = sqliteTable("wallet_txns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  type: text("type").notNull(), // starter_grant | duel_entry | duel_win | duel_refund | adjustment | opponent_escrow | opponent_escrow_release | cosmetic_purchase | pattern_hunter
  amount: integer("amount").notNull(), // signed: + credit, - debit
  label: text("label").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const positions = sqliteTable("positions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  symbol: text("symbol").notNull(),
  qty: real("qty").notNull().default(0),
  avgCost: real("avg_cost").notNull().default(0),
  currentPrice: real("current_price").notNull().default(0),
  source: text("source").notNull().default("user"), // prototype | user
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const trades = sqliteTable("trades", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  symbol: text("symbol").notNull(),
  side: text("side", { enum: ["buy", "sell"] }).notNull(),
  qty: real("qty").notNull(),
  price: real("price").notNull(),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const duels = sqliteTable("duels", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  opponent: text("opponent").notNull(),
  wager: integer("wager").notNull(),
  durationLabel: text("duration_label").notNull().default("30 min"),
  status: text("status", {
    enum: ["open", "active", "completed", "void"],
  })
    .notNull()
    .default("open"),
  // Bot rival's matched escrow, recorded when the bot accepts (startDuel).
  // Creator escrow = wager (deducted at create). Pot = wager + opponentEscrow.
  // The bot's escrow is game-side, never deducted from the user's wallet.
  opponentEscrow: integer("opponent_escrow").notNull().default(0),
  opponentEscrowAt: integer("opponent_escrow_at", { mode: "timestamp_ms" }),
  winner: text("winner"), // "you" | "opponent" | null
  yourScore: real("your_score"),
  oppScore: real("opp_score"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
});

// Daily quest reward claims. One row per (Detroit calendar day,
// quest) — the unique index in migration 0011 makes a second claim
// for the same quest on the same day impossible at the storage
// layer, on top of the claim action's own check. The reward itself
// is paid through the wallet ledger (type "quest_reward"); this
// table is only the paid-once proof.
export const questClaims = sqliteTable("quest_claims", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  questDate: text("quest_date").notNull(), // Detroit day key YYYY-MM-DD
  questKey: text("quest_key").notNull(),
  reward: integer("reward").notNull(), // coins paid
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Streak saves: one row per missed day that a streak freeze covered.
// kind "auto_freeze" = the week's one free forgiveness, applied by
// the server the first time it sees a single missed day in a week
// with no save yet; kind "bought" = a later same-week miss the
// player paid coins to buy back (the spend is a wallet ledger row,
// type "streak_freeze"). day_key is the missed Detroit calendar day.
export const streakSaves = sqliteTable("streak_saves", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  dayKey: text("day_key").notNull(), // missed Detroit day key YYYY-MM-DD
  kind: text("kind", { enum: ["auto_freeze", "bought"] }).notNull(),
  cost: integer("cost").notNull().default(0), // coins paid (0 for auto_freeze)
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One-shot BTC/USD price alerts set from the Trade chart. A row is
// an ACTIVE alert: firing (firePriceAlert) and deleting both remove
// the row, so a stored alert can fire at most once and a deleted one
// never fires. Max 3 active rows — enforced in createPriceAlert.
// Alerts are evaluated client-side against the live Coinbase spot
// price only (getBtcSpot); nothing else ever reads this table.
export const priceAlerts = sqliteTable("price_alerts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  level: real("level").notNull(), // BTC/USD price level in dollars
  direction: text("direction", { enum: ["up", "down"] }).notNull(), // crossing up | crossing down
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One-shot BTC/USD limit orders set from the Trade chart. A row is
// an ACTIVE order: filling (fillLimitOrder) and deleting both remove
// the row, so a stored order can fill at most once and a deleted one
// never fills. side "buy" spends `coins` whole coins from the wallet
// when the live Coinbase spot touches `level` from above; side
// "sell" closes `coins` coins' worth of the open BTC position when
// the live spot touches `level` from below. Max 3 active rows —
// enforced in createLimitOrder. Orders are evaluated client-side
// against the live Coinbase spot only (getBtcSpot), and the fill
// itself re-fetches the live spot server-side and fills at that
// price — never a client-supplied or replayed price.
export const limitOrders = sqliteTable("limit_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  side: text("side", { enum: ["buy", "sell"] }).notNull(),
  level: real("level").notNull(), // BTC/USD touch level in dollars
  coins: integer("coins").notNull(), // whole coins the fill moves
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Pattern Hunter daily chart quiz (Home tab). One row per round of
// a day's quiz — the row IS the day's play: rounds are generated once
// per Detroit day from real Coinbase hourly candles and stored here
// (question, the three choices, the correct choice, the indicator
// line, the actual outcome), so a day's three snippets can never be
// re-rolled or farmed twice. chosen/correct/reward/answered_at stay
// null until the player answers; the reward (5 coins per correct
// read, 25 total for a perfect 3/3) is paid through the wallet
// ledger (type "pattern_hunter") by answerPatternRound only.
export const patternHunterPlays = sqliteTable("pattern_hunter_plays", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  dayKey: text("day_key").notNull(), // Detroit day key YYYY-MM-DD
  roundIndex: integer("round_index").notNull(), // 0 | 1 | 2
  cutTs: integer("cut_ts").notNull(), // epoch seconds: first candle AFTER the snippet (the cut point)
  kind: text("kind", { enum: ["direction", "pattern"] }).notNull(),
  question: text("question").notNull(),
  choices: text("choices").notNull(), // JSON array of the three choice labels
  correctChoice: text("correct_choice").notNull(),
  indicatorLine: text("indicator_line").notNull(),
  outcomePct: real("outcome_pct").notNull(), // actual % move across the 6 candles after the cut
  chosen: text("chosen"), // the player's pick, once answered
  correct: integer("correct"), // 1 | 0 once answered
  reward: integer("reward").notNull().default(0), // coins actually paid for this round (0 | 5 | 15)
  answeredAt: integer("answered_at", { mode: "timestamp_ms" }),
});

// OCO bracket order on the open BTC position (Trade tab). At most
// ONE row exists: the row IS the active bracket, attached to the
// single open BTC position. take_profit sits above the position's
// entry and stop_loss below it (long-only game). Whichever leg the
// live Coinbase spot touches first closes the WHOLE position at the
// real live price (fillBracketLeg); filling deletes the row in the
// same server step, so the other leg is cancelled by construction
// and can never fill, and the position can never close twice.
// Cancelling (deleteBracket) also just deletes the row. entry_price
// and qty snapshot the position the bracket was set against, so the
// chart and sheet can describe it exactly; the fill always re-reads
// the live position, never these snapshots.
export const bracketOrders = sqliteTable("bracket_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  takeProfit: real("take_profit").notNull(), // BTC/USD level above entry
  stopLoss: real("stop_loss").notNull(), // BTC/USD level below entry
  entryPrice: real("entry_price").notNull(), // position avg cost at set time
  qty: real("qty").notNull(), // position qty at set time
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Daily BTC Direction Pick (Home tab). One row per Detroit day —
// the row IS the day's pick: `pick` is the player's free call (up /
// down) for whether BTC closes that Detroit day above where it
// opened it (midnight-to-midnight Detroit, real Coinbase hourly
// candles). Picks are only accepted before noon Detroit; the row is
// written once and never edited (a second pick for the day is
// refused, and the unique index on day_key makes a duplicate
// impossible at the storage layer). reference_price is the real
// Coinbase price at the day's opening midnight, captured when the
// pick is made (or at settlement if Coinbase was unreachable then);
// settlement_price / outcome / correct / reward / settled_at stay
// null until the pick settles — settlement runs lazily on the next
// getDailyPick read after the day's closing midnight, pays exactly
// 10 coins through the wallet ledger (type "daily_pick") on a
// correct call, and never debits anything on a miss. A settled row
// can never settle twice: settled_at is the claim.
export const dailyPicks = sqliteTable("daily_picks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  dayKey: text("day_key").notNull(), // Detroit day key YYYY-MM-DD the pick is FOR
  pick: text("pick", { enum: ["up", "down"] }).notNull(),
  pickedAt: integer("picked_at", { mode: "timestamp_ms" }).notNull(),
  referencePrice: real("reference_price"), // BTC/USD at the day's opening midnight (Coinbase)
  settlementPrice: real("settlement_price"), // BTC/USD at the day's closing midnight (Coinbase)
  outcome: text("outcome", { enum: ["up", "down", "flat"] }), // settlement vs reference
  correct: integer("correct"), // 1 | 0 once settled
  reward: integer("reward").notNull().default(0), // coins paid (10 | 0)
  settledAt: integer("settled_at", { mode: "timestamp_ms" }),
});

// One-shot BTC/USD indicator alerts (Trade tab). A row is an
// ACTIVE alert: firing (fireIndicatorAlert) and deleting both
// remove the row, so a stored alert can fire at most once and a
// deleted one never fires. The row carries the indicator settings
// BOUND at set time (rsi_period for the RSI kinds; macd_fast /
// macd_slow / macd_signal for the MACD cross; ema_fast / ema_slow
// are the fixed 9 / 21 pair for the EMA cross) — evaluation always
// uses these stored settings, never the player's current ones, so
// an alert set on RSI(2) keeps watching RSI(2) after the player
// changes their chart to RSI(14). Evaluation happens in the app
// against real Coinbase hourly candles (getBtcCandles) with the
// game's own indicator math; the server only stores the bound
// settings and confirms fires. Max 3 active rows — enforced in
// createIndicatorAlert, its OWN cap (price alerts have their own
// separate max of 3).
export const indicatorAlerts = sqliteTable("indicator_alerts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", {
    enum: ["rsi_cross_30", "rsi_cross_70", "macd_cross", "ema_cross"],
  }).notNull(),
  rsiPeriod: integer("rsi_period"), // bound RSI period (RSI kinds only)
  macdFast: integer("macd_fast"), // bound MACD params (macd_cross only)
  macdSlow: integer("macd_slow"),
  macdSignal: integer("macd_signal"),
  emaFast: integer("ema_fast"), // fixed pair 9 (ema_cross only)
  emaSlow: integer("ema_slow"), // fixed pair 21 (ema_cross only)
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const signals = sqliteTable("signals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  symbol: text("symbol").notNull(),
  signal: text("signal").notNull(), // STRONG BUY | BUY | HOLD | SELL | STRONG SELL
  confidence: integer("confidence").notNull().default(50), // 0..100
  note: text("note").notNull().default(""),
  source: text("source").notNull().default("user"), // prototype | user
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Legacy table from the old prototype snapshot. Project-Mine is a
// separate project of Kass's and is NOT part of this game: no action
// reads or writes this table and it is not part of the game's state.
// The definition stays so the existing stored rows are not destroyed.
export const miningLogs = sqliteTable("mining_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  logDate: text("log_date").notNull(), // user-entered calendar date YYYY-MM-DD (or snapshot label date)
  hashrate: real("hashrate").notNull().default(0), // MH/s
  kasEarned: real("kas_earned").notNull().default(0),
  usdValue: real("usd_value").notNull().default(0),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const milestones = sqliteTable("milestones", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  week: integer("week").notNull(),
  label: text("label").notNull(),
  detail: text("detail").notNull().default(""),
  done: integer("done").notNull().default(0), // 0 | 1 — the user's own tracker checkbox
  // Verified build status, stored on the record so every UI surface
  // (Home chip, build-plan badges, Deploy Line list) reads the same
  // source: ready = built & verified here; app-scope = built for this
  // app edition with the named shipped-app limit in statusNote;
  // deploy-step = only happens at deploy; mixed = partly ready (Week 8:
  // prices ready, store submission is a deploy step).
  status: text("status", {
    enum: ["ready", "app-scope", "deploy-step", "mixed"],
  })
    .notNull()
    .default("deploy-step"),
  statusNote: text("status_note").notNull().default(""),
  sort: integer("sort").notNull().default(0),
});
