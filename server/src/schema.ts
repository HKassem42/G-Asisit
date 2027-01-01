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
      '{"emaOn":true,"emaPeriod":20,"rsiPeriod":14,"macdFast":12,"macdSlow":26,"macdSignal":9,"bbOn":false,"bbPeriod":20,"bbStdDev":2,"stochKPeriod":14,"stochDPeriod":3,"oscillator":"rsi","vwapOn":false,"vwapAnchor":"day","vwapBands":false}',
    ),
  // Trade-chart candle theme (Templates sheet): "classic" is the
  // locked lime/red look; "blue_orange" is the color-blind set;
  // "hollow" reads by fill (hollow up / solid down), hue-free.
  // Applies to the Trade chart's candles only — no other surface
  // reads this column.
  candleTheme: text("candle_theme", {
    enum: ["classic", "blue_orange", "hollow"],
  })
    .notNull()
    .default("classic"),
  onboardedAt: integer("onboarded_at", { mode: "timestamp_ms" }),
  // Coached first duel (duel clarity D6): "pending" = the one-time
  // 90-second free practice duel is still offered; "skipped" (the
  // player tapped Skip) and "done" (played it to the bell) both end
  // coaching forever. Server-persisted so it survives devices.
  coachDuelState: text("coach_duel_state", {
    enum: ["pending", "skipped", "done"],
  })
    .notNull()
    .default("pending"),
  // Avatar Reactions (Battle): 1 = bot reaction bubbles muted.
  // Cosmetic preference only — no duel, coin, score, or settlement
  // code path reads this column; it only silences the bot's preset
  // reply bubble in the duel surfaces.
  botReactionsMuted: integer("bot_reactions_muted").notNull().default(0),
  // Trophy Showcase pins (Profile fighter card): JSON array of up
  // to 3 earned-moment ids the player pinned to the card, in slot
  // order. Cosmetic/identity only — no coin, score, XP, or
  // settlement path reads this column; setShowcasePins validates
  // every id against the server-derived earned set before writing.
  showcasePins: text("showcase_pins").notNull().default("[]"),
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
  type: text("type").notNull(), // starter_grant | duel_entry | duel_win | duel_refund | adjustment | opponent_escrow | opponent_escrow_release | cosmetic_purchase | cosmetic_set_bonus | pattern_hunter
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
  // 5-part badge score totals (result-screen badges/breakdown only
  // since the duel-clarity rules — they decide nothing).
  yourScore: real("your_score"),
  oppScore: real("opp_score"),
  // Final sprint points (return; 1 pt = 0.01%) — the number that
  // settled the duel. Null on duels settled before points ruled.
  yourPoints: real("your_points"),
  oppPoints: real("opp_points"),
  // Sprint duels (Stage 1 duel rebuild): every new duel is game 1 of
  // a best-of-3 series (series_id groups the games; a void game
  // replays at the same game_number) and runs sealed opening (10s)
  // -> 3-minute sprint. phase: legacy (pre-sprint rows) | open | sealed |
  // live | done. Both sides trade an isolated duel portfolio with
  // IDENTICAL buying power (1,000 duel coins) regardless of wallet
  // size — your_cash/your_btc and opp_cash/opp_btc are that
  // portfolio, never the wallet or the Trade-tab position.
  // opp_pick_pct is generated server-side when the bot accepts and
  // is never returned to the client until pick_revealed_at is set.
  // accept_deadline_at carries the 30s human accept window for the
  // shipped multiplayer build; bot rivals accept instantly, so
  // accepted_at lands in the same step the room goes live.
  seriesId: text("series_id"),
  gameNumber: integer("game_number").notNull().default(1),
  phase: text("phase", { enum: ["legacy", "open", "sealed", "live", "done"] })
    .notNull()
    .default("legacy"),
  buyingPower: integer("buying_power").notNull().default(1000),
  acceptDeadlineAt: integer("accept_deadline_at", { mode: "timestamp_ms" }),
  acceptedAt: integer("accepted_at", { mode: "timestamp_ms" }),
  sealedEndsAt: integer("sealed_ends_at", { mode: "timestamp_ms" }),
  sprintStartedAt: integer("sprint_started_at", { mode: "timestamp_ms" }),
  sprintEndsAt: integer("sprint_ends_at", { mode: "timestamp_ms" }),
  yourPickPct: integer("your_pick_pct"), // 0 | 25 | 50 | 100 once picked
  oppPickPct: integer("opp_pick_pct"), // hidden until reveal
  pickRevealedAt: integer("pick_revealed_at", { mode: "timestamp_ms" }),
  openingPrice: real("opening_price"), // one live price both sealed fills used
  yourCash: real("your_cash").notNull().default(1000),
  yourBtc: real("your_btc").notNull().default(0),
  oppCash: real("opp_cash").notNull().default(1000),
  oppBtc: real("opp_btc").notNull().default(0),
  botMovesDone: integer("bot_moves_done").notNull().default(0),
  // Final bell (Stage 2): the settlement price is the average of the
  // real Coinbase ticks sampled over the final 10 seconds, stored
  // with how many ticks went into it so the result can show its work.
  // Null until a sprint duel settles (feed-stall voids store the tick
  // count that fell short, with settlement_price null).
  settlementPrice: real("settlement_price"),
  settlementTickCount: integer("settlement_tick_count"),
  // Stage 3: kind standard | comeback (free, win pays 25, no MMR) |
  // title (free best-of-3 for the belt) | gauntlet (Weekend
  // Tournament Gauntlet round: fixed 25-coin stake, 50 pot, single
  // duel — never a best-of-3 series, never a bounty, never a
  // rematch; the bracket lives in gauntlet_entries).
  // The coached practice duel is NOT a duel row: it stakes nothing,
  // so it runs client-side on live prices and only its completion
  // state persists (player_profile.coach_duel_state).
  // bounty_coins/bounty_holder: a 3+ win-streak holder carries a
  // bounty worth 20% of the wager, separate from the 2x pot; beating
  // the holder pays it once per pair per Detroit day. When the
  // player is the holder the bounty escrows with the wager at
  // creation. xp_bonus: extra XP stamped at settlement (Nemesis
  // double XP = +25), read by the derived Trader Level exactly
  // once because settlement writes it once. earned_titles: comma
  // list (revenge, comeback, bank_breaker) stamped at settlement.
  // bank_broken: this win emptied the bot's 500-coin daily bank.
  kind: text("kind", { enum: ["standard", "comeback", "title", "gauntlet"] })
    .notNull()
    .default("standard"),
  bountyCoins: integer("bounty_coins").notNull().default(0),
  bountyHolder: text("bounty_holder", { enum: ["you", "opponent"] }),
  xpBonus: integer("xp_bonus").notNull().default(0),
  earnedTitles: text("earned_titles").notNull().default(""),
  bankBroken: integer("bank_broken").notNull().default(0),
  // Coins actually credited to the player's wallet at settlement,
  // stamped once by the settle path: standard win = pot + bounty
  // collected + bounty escrow returned; comeback win = 25, or 0
  // when the day's paid-win cap was already banked; loss/void =
  // refund credited (void) or 0. Null on duels settled before this
  // column existed — result copy falls back to the pot / 25 there.
  // This is the number result copy must state, never a recomputed
  // pot (a comeback pot is 0 and read as "you took the 0-coin pot").
  payoutCoins: integer("payout_coins"),
  // Massive Upgrade Phase 1 (bot wallets + titles): title_kind marks a
  // Champion Belt game ("shot" = player challenging the holder,
  // "defense" = player defending vs a bot challenger); wager is 0 and
  // no escrow moves either side. bot_escrow_debited / bot_bounty_escrow
  // / bot_stack_settled make the bot-stack money path exactly-once:
  // the wager (+ a bot-carried bounty) leaves the bot's real stack when
  // it accepts, and settlement credits the stack back only under the
  // bot_stack_settled claim. Pre-Phase-1 rows keep 0s — their escrow
  // was game-side and never touches a bot stack retroactively.
  titleKind: text("title_kind", { enum: ["shot", "defense"] }),
  botEscrowDebited: integer("bot_escrow_debited").notNull().default(0),
  botBountyEscrow: integer("bot_bounty_escrow").notNull().default(0),
  botStackSettled: integer("bot_stack_settled").notNull().default(0),
  resultReason: text("result_reason"), // score | forfeit_you | forfeit_opponent | void_both_under_3 | void_feed_stall | legacy
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
});

// Every trade inside a sprint duel, both sides. coins is the duel-coin
// value moved (buy spend / sell proceeds). qualifying is a legacy
// flag (moved at least 10% of buying power) kept for the historical
// record — since the duel-clarity rules it decides nothing: points
// settle, and only never tapping at all forfeits. Taps are read from
// these rows plus the sealed pick.
export const duelTrades = sqliteTable("duel_trades", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  duelId: integer("duel_id").notNull(),
  side: text("side", { enum: ["you", "opponent"] }).notNull(),
  kind: text("kind", { enum: ["sealed_open", "buy", "sell"] }).notNull(),
  coins: real("coins").notNull(),
  qty: real("qty").notNull(),
  price: real("price").notNull(),
  qualifying: integer("qualifying").notNull().default(0), // 0 | 1
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Real Coinbase spot ticks sampled while a sprint is live (the live
// room polls; the server records at most one tick per ~2s). These draw
// the sprint line and feed the risk/consistency score components, so
// both survive a reload exactly as observed — never reconstructed.
export const duelTicks = sqliteTable("duel_ticks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  duelId: integer("duel_id").notNull(),
  price: real("price").notNull(),
  yourEquity: real("your_equity").notNull(),
  oppEquity: real("opp_equity").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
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

// Daily quest reroll: at most one row per Detroit calendar day —
// the unique index in migration 0035 makes a second swap the same
// day impossible at the storage layer, on top of the swap action's
// own check. from_key is the unstarted board quest that was swapped
// out, to_key its same-reward-tier replacement; the day's effective
// board is the deterministic daily board with that one substitution.
// A swap moves no coins and writes no ledger row.
export const questRerolls = sqliteTable("quest_rerolls", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  questDate: text("quest_date").notNull(), // Detroit day key YYYY-MM-DD
  fromKey: text("from_key").notNull(),
  toKey: text("to_key").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Weekly quest reward claims. One row per Mon–Sun Detroit week
// (week_start is that Monday's day key) — the unique index in
// migration 0035 makes a second claim for the same week impossible
// at the storage layer. The reward itself is paid through the
// wallet ledger (type "weekly_quest_reward"); this table is only
// the paid-once proof. A week with no row simply expired unclaimed.
export const weeklyQuestClaims = sqliteTable("weekly_quest_claims", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  weekStart: text("week_start").notNull(), // Monday Detroit day key YYYY-MM-DD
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
// never fires. Max 3 active rows — enforced in createPriceAlert and
// toggleDrawingAlert (drawing-cross alerts count in the same 3).
// Alerts are evaluated client-side against the live Coinbase spot
// price only (getBtcSpot); nothing else ever reads this table.
// A drawing-cross alert carries drawing_id/drawing_kind: it watches
// that drawing's line (a ray's fixed price, or a trendline's price
// extrapolated to now from its time+price anchors) instead of the
// static level, which only records the line price when it was set.
// Deleting the drawing deletes its alert in the same action.
export const priceAlerts = sqliteTable("price_alerts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  level: real("level").notNull(), // BTC/USD price level in dollars
  direction: text("direction", { enum: ["up", "down"] }).notNull(), // crossing up | crossing down
  drawingId: integer("drawing_id"), // chart_drawings.id for a drawing-cross alert, else null
  drawingKind: text("drawing_kind", { enum: ["ray", "trendline"] }),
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

// One-shot BTC/USD combo alerts (Trade tab, Dec 31 nightly): a
// price condition AND an RSI condition, both of which must be true
// at the same evaluation. A row is an ACTIVE alert: firing
// (fireComboAlert, which re-verifies both conditions server-side
// against the live Coinbase spot and closed hourly candles) and
// deleting both remove the row, so it fires at most once and a
// deleted combo never fires. rsi_period is BOUND at set time from
// the player's live RSI period shown in the set-flow — changing
// the chart RSI period later never changes this row. A combo
// counts inside BOTH existing caps (price alerts max 3 and
// indicator alerts max 3; no cap is raised), enforced in
// createComboAlert and in the price/indicator/drawing creates.
export const comboAlerts = sqliteTable("combo_alerts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  level: real("level").notNull(), // BTC/USD price level in dollars
  direction: text("direction", { enum: ["up", "down"] }).notNull(), // price at-or-past level in this direction
  rsiThreshold: integer("rsi_threshold").notNull(), // 30 | 70
  rsiDirection: text("rsi_direction", { enum: ["up", "down"] }).notNull(), // RSI at-or-past threshold in this direction
  rsiPeriod: integer("rsi_period").notNull(), // bound RSI period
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

// ---------- Massive Upgrade Phase 1: bot wallets + title ledger ----------
// The six named rivals hold REAL finite coin stacks. Seeded once (see
// ensureTitleFoundation in actions.ts) at the published opening stacks;
// after that a stack moves ONLY through duel escrow/settlement — no
// top-ups in a season. The 500/day bot bank cap is a separate derived
// limit and stays exactly as it was. House coins (Comeback room +25,
// quest/pick/quiz rewards, starter grant) come from the league house,
// never from a bot stack, so bot stacks stay honest.
export const botWallets = sqliteTable("bot_wallets", {
  name: text("name").primaryKey(), // Nova | BearTrap | KasKing | SteadyEddie | PixelPete | HodlQueen
  style: text("style").notNull(),
  stack: integer("stack").notNull(), // free coins right now (escrowed coins are already out)
  seededStack: integer("seeded_stack").notNull(), // opening stack, for the permanent record
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Every coin that enters or leaves a bot stack, one row per move with
// the balance after — the bot-side mirror of wallet_txns. amount is
// signed from the bot's side (escrow debit negative, winnings back
// positive). duel_id names the duel that moved it (null only for the
// opening seed row).
export const botWalletTxns = sqliteTable("bot_wallet_txns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  botName: text("bot_name").notNull(),
  duelId: integer("duel_id"),
  type: text("type").notNull(), // seed | escrow | escrow_release | duel_win | bounty_win
  amount: integer("amount").notNull(),
  balanceAfter: integer("balance_after").notNull(),
  label: text("label").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// The two titles' current state, one row (id = 1). Champion Belt:
// Nova opens as House Champion (BOT), 0 defenses. Richest Crown:
// HodlQueen opens at 2,500. Holder kind "you" | "bot"; holder name is
// the bot's name or the player's handle at transfer time.
// shot_reset_after_duel_id is the title-shot epoch: the player's shot
// streak derives from completed wagered duels after that id, so losing
// a title fight (or winning the belt) resets the shot by moving the
// epoch — progress can never drift from the duel record.
// defense_due_at / defense_deadline_at / challenger_name only apply
// while the player holds the belt: due 3 days after the title fight,
// 7 more days to play it or the belt returns to the house (Nova).
// crown_stack is the holder's stack at the last crown check (checks
// run only when a duel settles or a sale closes).
export const titleState = sqliteTable("title_state", {
  id: integer("id").primaryKey(),
  beltHolderKind: text("belt_holder_kind", { enum: ["you", "bot"] })
    .notNull()
    .default("bot"),
  beltHolderName: text("belt_holder_name").notNull().default("Nova"),
  beltDefenses: integer("belt_defenses").notNull().default(0),
  beltSince: integer("belt_since", { mode: "timestamp_ms" }),
  defenseDueAt: integer("defense_due_at", { mode: "timestamp_ms" }),
  defenseDeadlineAt: integer("defense_deadline_at", { mode: "timestamp_ms" }),
  challengerName: text("challenger_name"),
  shotResetAfterDuelId: integer("shot_reset_after_duel_id")
    .notNull()
    .default(0),
  crownHolderKind: text("crown_holder_kind", { enum: ["you", "bot"] })
    .notNull()
    .default("bot"),
  crownHolderName: text("crown_holder_name").notNull().default("HodlQueen"),
  crownStack: integer("crown_stack").notNull().default(2500),
  crownSince: integer("crown_since", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Permanent title history: every belt/crown opening, transfer, defense,
// and house return, with dates, opponent, series score, and the stacks
// involved. Rows are never edited or deleted.
export const titleHistory = sqliteTable("title_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // "season" rows are the Free Season Track's title-history flair
  // (flair earned / track completed), written once by the claim.
  title: text("title", { enum: ["belt", "crown", "season"] }).notNull(),
  event: text("event").notNull(), // opened | won | defended | lost | returned_to_house | transferred
  fromKind: text("from_kind"),
  fromName: text("from_name"),
  toKind: text("to_kind").notNull(),
  toName: text("to_name").notNull(),
  opponent: text("opponent"),
  score: text("score"), // series score for belt events, e.g. "2–1"
  amountFrom: integer("amount_from"), // crown: old holder stack at check
  amountTo: integer("amount_to"), // crown: new holder stack at check
  detail: text("detail").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Cosmetic Collection Sets (Profile → Customize): one row per set
// whose one-time completion bonus has been paid. The unique index on
// set_id (migration 0026) makes a second payment for the same set
// impossible at the storage layer, on top of the claim action's own
// check — re-opening, reloading, or re-buying can never re-pay. The
// bonus itself moves through the wallet ledger (type
// "cosmetic_set_bonus"); this table is only the paid-once proof.
// Set state is read by NOTHING in duel/trade/scoring code paths.
export const cosmeticSetClaims = sqliteTable("cosmetic_set_claims", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  setId: text("set_id").notNull(), // set id, e.g. "lime-surge"
  bonus: integer("bonus").notNull(), // coins paid at claim time
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Saved Looks (Profile → Customize → Try-On Locker chip row): up to
// three named outfit presets, one row per slot (1..3). Each row is
// only a reference to a combo — avatar id + the equip values for
// ring / card frame / nameplate, exactly as stored on player_profile.
// A preset may reference a shop piece the player does not own yet
// (saved from a Try-On preview); that grants nothing — ownership
// still lives only in cosmetic_purchases, equipping a look skips
// unowned pieces, and no coin ever moves here. Cosmetic-only: no
// duel, trade, scoring, or collection-set path reads this table;
// set progress counts owned pieces only.
export const savedLooks = sqliteTable("saved_looks", {
  slot: integer("slot").primaryKey(), // 1 | 2 | 3
  name: text("name").notNull().default(""), // player name, ≤16 chars
  avatarId: text("avatar_id").notNull().default("crown"),
  ringColor: text("ring_color").notNull().default("lime"),
  cardFrame: text("card_frame").notNull().default("default"),
  nameplateStyle: text("nameplate_style").notNull().default("default"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------- Free Season Track (Home row → sheet; Profile flair) ----------
// One row per season: a 14-Detroit-day window. Season 1 anchors on
// the first Detroit day the track is live in the player's game (the
// first getSeasonState read creates it); each later season anchors
// the same way on the first read after the previous window ends.
// Season Points are DERIVED from the real record inside the window
// (finished duels, quest claims, settled Daily Picks, answered
// Pattern Hunter rounds, BTC sales) — never stored while a season
// runs, so they can always be hand-recomputed. At close (first read
// past end_day_key) final_points + final_standings (JSON snapshot:
// points, milestones/coins claimed, league stacks) are stamped once
// and the next season starts clean the day after the previous end;
// past seasons stay viewable forever as archive cards, and
// unclaimed milestones expire at season end (claimed coins/flair
// are kept). Free-only forever: no
// premium track, points cannot be bought.
export const seasons = sqliteTable("seasons", {
  id: integer("id").primaryKey(), // season number: 1, 2, ...
  startDayKey: text("start_day_key").notNull(), // Detroit day key, day 1
  endDayKey: text("end_day_key").notNull(), // start + 13 days (day 14)
  finalPoints: integer("final_points"), // stamped at close
  finalStandings: text("final_standings"), // JSON snapshot at close
  closedAt: integer("closed_at", { mode: "timestamp_ms" }),
  // Season-end ceremony bookkeeping: stamped when the exactly-once
  // ceremony sheet is shown (claimSeasonCeremony). No coins move —
  // this only stops the ceremony re-firing on reopen/reload. The
  // archive card stays viewable forever after.
  ceremonySeenAt: integer("ceremony_seen_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per claimed season milestone — the paid-once proof. The
// unique index on (season_id, milestone_id) in migration 0027 makes
// a second claim impossible at the storage layer, on top of the
// claim action's own check. Coin prizes move through the wallet
// ledger (type "season_reward") in the same batch; the flair
// milestone pays 0 coins and its row IS the flair ownership record
// (Profile reads it). Nothing auto-pays: a row exists only after
// the player's own claim tap.
export const seasonClaims = sqliteTable("season_claims", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  seasonId: integer("season_id").notNull(),
  milestoneId: text("milestone_id").notNull(), // e.g. "m1".."m10"
  rewardCoins: integer("reward_coins").notNull().default(0),
  claimedAt: integer("claimed_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Season Contract (Season 2): the player's own 3 picked goals from
// the fixed printed menu, one row per contract season. goal_keys is
// a JSON array of exactly 3 goal keys (enforced server-side on every
// save); picks change freely until the season's day 1, then lock —
// the lock is derived from the seasons window, never stored, so it
// can never drift from the real season dates. Progress is DERIVED
// from the real in-window record on every read, never stored.
// flair_granted_at stamps the exactly-once "Contract Kept" flair
// grant (cosmetic only, no coins); the title-history row written in
// the same step is the permanent record. No coin path reads this.
export const seasonContracts = sqliteTable("season_contracts", {
  seasonId: integer("season_id").primaryKey(), // contract season: 2
  goalKeys: text("goal_keys").notNull(), // JSON array of 3 goal keys
  savedAt: integer("saved_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  flairGrantedAt: integer("flair_granted_at", { mode: "timestamp_ms" }),
});

// ---------- Chart Bar Replay Trainer (Trade tab) ----------
// TradingView-style bar replay on REAL historical Coinbase hourly
// candles. The server picks a random past window (24 history candles
// shown + 12 replay steps), stores the FULL window here, and only
// ever sends the player the candles revealed so far — timestamps
// stay server-side until the end-screen reveal, so the date is
// genuinely hidden, not just unrendered. The practice stack (1,000
// practice coins, cash + BTC qty below) is physically separate from
// the wallet: no replay code path reads or writes wallet /
// wallet_txns / positions / trades, so playing can never win, lose,
// or spend a wallet coin. Buy = all-in at the last shown close,
// Sell = all-out at the last shown close, Hold = keep the position;
// each step then reveals the next real candle and marks the stack
// at its real close. calls is the JSON record of every call with
// its execution close, the revealed close, and the marked equity.
export const replaySessions = sqliteTable("replay_sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  dayKey: text("day_key").notNull(), // Detroit day the session started
  status: text("status", { enum: ["active", "completed", "abandoned"] })
    .notNull()
    .default("active"),
  stepIndex: integer("step_index").notNull().default(0), // future candles revealed, 0..12
  cash: real("cash").notNull().default(1000), // practice coins, never wallet coins
  btcQty: real("btc_qty").notNull().default(0),
  candles: text("candles").notNull(), // JSON: full 36-candle window incl. timestamps (server-only until reveal)
  calls: text("calls").notNull().default("[]"), // JSON call record
  scoredEligible: integer("scored_eligible").notNull().default(0), // no credit yet today at start
  creditAwarded: integer("credit_awarded").notNull().default(0), // this session won today's XP credit
  finalEquity: real("final_equity"), // practice coins at the final close
  buyHoldEquity: real("buy_hold_equity"), // 1,000 held from the cut close to the final close
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
});

// One scored replay per Detroit day: the first completed replay of
// the day inserts the day's credit row (unique day_key in migration
// 0028 makes a second credit impossible at the storage layer, even
// for simultaneous completions) and Trader Level XP derives from
// counting these rows — no coin prize, no farming. Later replays
// the same day are practice-only and insert nothing.
export const replayCredits = sqliteTable("replay_credits", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  dayKey: text("day_key").notNull(), // Detroit day the credit was earned
  sessionId: integer("session_id").notNull(),
  xp: integer("xp").notNull().default(10),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------- Pattern Rush 60s (Home tab) ----------
// A 60-second speed-read run on REAL historical Coinbase hourly
// candles. The server deals a shuffled pool of windows (12 candles
// shown + the 3 that decide the answer) and stores the FULL pool
// here; the player only ever receives the current window's 12 shown
// candles (timestamps stripped) and, after tapping, that window's 3
// reveal candles plus the next window's 12 shown. Future candles
// never reach the device before the tap. Practice only: no rush
// code path reads or writes wallet / ledger / positions / trades,
// so no coin can be won, lost, or spent here. started_at is the
// server's own clock start — the 60-second deadline and the answer
// grace are validated against it server-side, never the device
// clock. status: active | completed (clock ran out — the only
// state that counts toward bests) | quit (abandoned mid-run:
// scores nothing, earns nothing, updates no best).
export const rushSessions = sqliteTable("rush_sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  dayKey: text("day_key").notNull(), // Detroit day the run started
  status: text("status", { enum: ["active", "completed", "quit"] })
    .notNull()
    .default("active"),
  windows: text("windows").notNull(), // JSON: dealt pool, each 15 candles incl. timestamps (server-only)
  currentIndex: integer("current_index").notNull().default(0), // window being read
  score: integer("score").notNull().default(0), // correct reads
  attempted: integer("attempted").notNull().default(0), // reads tapped
  currentStreak: integer("current_streak").notNull().default(0),
  bestStreak: integer("best_streak").notNull().default(0),
  scoredEligible: integer("scored_eligible").notNull().default(0), // no rush credit yet today at start
  creditAwarded: integer("credit_awarded").notNull().default(0), // this run won today's XP credit
  startedAt: integer("started_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
});

// One scored rush per Detroit day: the first COMPLETED rush of the
// day inserts the day's credit row (unique day_key in migration
// 0041 makes a second credit impossible at the storage layer, even
// for simultaneous finishes) and Trader Level XP derives from
// counting these rows — no coin prize, no farming. Later rushes
// the same day are practice-only and insert nothing.
export const rushCredits = sqliteTable("rush_credits", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  dayKey: text("day_key").notNull(), // Detroit day the credit was earned
  sessionId: integer("session_id").notNull(),
  xp: integer("xp").notNull().default(10),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------- Weekend Tournament Gauntlet (Battle tab) ----------
// One entry per Fri–Sun Detroit weekend: weekend_key is the Friday
// Detroit day key, unique-indexed in migration 0029 so a second
// entry the same weekend is impossible at the storage layer. seeds
// is the JSON seeding snapshot locked at entry (you + the six bot
// rivals in Power Rankings order, each with its basis) — the bracket
// never re-seeds mid-weekend. Only the player's path is real:
// quarterfinal -> semifinal -> final Sprint duels (kind "gauntlet",
// fixed 25-coin stake) vs the weakest, middle, and top bot seeds;
// the other seeded rivals are shown awaiting and no bot-vs-bot
// result exists anywhere. qf/sf/final_duel_id link the latest
// attempt at each round (a void attempt is replaced when the round
// is replayed; a loss eliminates, a win advances current_round).
// status: active | champion | eliminated | expired (unfinished at
// Sunday midnight Detroit — a duel still live then settles normally
// for its pot, but no champion bonus). bonus_coins stamps the
// one-time +50 house champion bonus once paid.
export const gauntletEntries = sqliteTable("gauntlet_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  weekendKey: text("weekend_key").notNull(), // Friday Detroit day key YYYY-MM-DD
  status: text("status", {
    enum: ["active", "champion", "eliminated", "expired"],
  })
    .notNull()
    .default("active"),
  currentRound: integer("current_round").notNull().default(0), // 0 QF | 1 SF | 2 Final | 3 done
  seeds: text("seeds").notNull(), // JSON seeding snapshot locked at entry
  qfDuelId: integer("qf_duel_id"),
  sfDuelId: integer("sf_duel_id"),
  finalDuelId: integer("final_duel_id"),
  eliminatedRound: integer("eliminated_round"), // round the run ended, when eliminated/expired
  bonusCoins: integer("bonus_coins").notNull().default(0),
  championAt: integer("champion_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// The champion bonus's paid-once proof: one row per weekend, unique
// weekend_key in migration 0029. The +50 house bonus moves through
// the wallet ledger (type "gauntlet_bonus") in the same batch as
// this insert, so a second payment — reopen, reload, double settle,
// simultaneous reads — is refused by the storage layer and the whole
// batch rolls back. The trophy itself is the champion entry row
// (weekend_key + champion_at), read by the bracket sheet and the
// Profile trophy shelf.
export const gauntletBonusClaims = sqliteTable("gauntlet_bonus_claims", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  weekendKey: text("weekend_key").notNull(), // Friday Detroit day key
  coins: integer("coins").notNull(), // house bonus paid (50)
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------- Weekly Division Ladder (League row -> sheet) ----------
// One row (id = 1): the player's current division on the Bronze ->
// Diamond ladder and the league week the ladder started judging.
// anchor_week_key is the Monday Detroit day key of the first week
// the ladder ever read — weeks before it are never judged, so a
// player starts in Bronze in the current week instead of being
// moved retroactively for duels finished before the ladder
// existed. The weekly table itself is derived from the duel record
// on every read (see divisionLogic.ts); only the current division
// and the judged-week history below are stored. No coins move here.
export const divisionState = sqliteTable("division_state", {
  id: integer("id").primaryKey(),
  division: text("division", {
    enum: ["Bronze", "Silver", "Gold", "Sapphire", "Ruby", "Diamond"],
  })
    .notNull()
    .default("Bronze"),
  anchorWeekKey: text("anchor_week_key").notNull(), // Monday Detroit day key
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per judged league week — the dated history ("Week of
// Dec 14 — Gold, promoted") and the exactly-once proof: week_key
// (the week's Monday Detroit day key) is unique-indexed in
// migration 0030, and the history insert lands in the same batch as
// the division_state update, so a week-end move can apply at most
// once however many reads race it — reopen, reload, simultaneous
// loads. rank/points/finished_duels snapshot the player's judged
// week so the row can be checked against the duel record forever.
export const divisionHistory = sqliteTable("division_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  weekKey: text("week_key").notNull(), // Monday Detroit day key of the judged week
  fromDivision: text("from_division").notNull(),
  toDivision: text("to_division").notNull(),
  outcome: text("outcome", { enum: ["promoted", "demoted", "held"] }).notNull(),
  rank: integer("rank").notNull(), // player's table rank that week, 1..7
  points: real("points").notNull(), // best-5 weekly points that week
  finishedDuels: integer("finished_duels").notNull(),
  detail: text("detail").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------- Saved Chart Templates (Trade -> Templates sheet) ----------
// One row per saved template (max 5, enforced in saveChartTemplate):
// the player's name plus the FULL indicator-settings object as JSON
// — which overlays are on, the oscillator pane choice, and every
// exact number (periods, VWAP anchor + bands, Fib lookback, ATR
// planner settings) — so applying a template restores the setup
// exactly, not approximately. Names are unique case-insensitively
// (unique index on lower(name) in migration 0031): saving under an
// existing name overwrites that template instead of taking a second
// slot. Templates are chart state only — applying one writes the
// player card's indicator_settings and can never place an order or
// move coins.
export const chartTemplates = sqliteTable("chart_templates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  settings: text("settings").notNull(), // JSON IndicatorSettings
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------- Personal Records + Tiered Medals (Profile row -> sheet) ----------
// One row (id = 1): the last Personal Records snapshot the player has
// already had their one-time moment for, as JSON
// { record_key: { value, tier } }, plus a version counter. The claim
// action compares the freshly derived records against this snapshot
// and advances it with a conditional update on `version` (or the
// first insert), so a new-PR / tier-up moment can be claimed exactly
// once however many Profile opens race it. This table is celebration
// bookkeeping only: no coin, duel, trade, or record code path reads
// it, and claiming writes nothing else.
export const personalRecordMoments = sqliteTable("personal_record_moments", {
  id: integer("id").primaryKey(),
  snapshot: text("snapshot").notNull(), // JSON { key: { value: number|null, tier: number } }
  version: integer("version").notNull().default(1),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------- Journal trade tags (Trade -> Journal sheet) ----------
// One row per tagged closed trade, keyed by sell_id — the FIFO
// closed slice's sell trade id, unique-indexed in migration 0033 —
// so a tag always lands back on the same closed trade the journal
// derived, across reloads. setup_tag / mood are the fixed lists
// the save action validates (Trend Follow / Breakout / Dip Buy /
// Range / News Move / Gut Call; Calm / Confident / FOMO / Tilted /
// Bored); plan_followed is 1/0; note is capped at 140 characters
// by the action's request schema. Annotation only: no coin, wallet,
// ledger, position, or P&L code path reads this table — tagging a
// close moves no coins and rewrites nothing it annotates.
export const journalTradeTags = sqliteTable("journal_trade_tags", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sellId: integer("sell_id").notNull(),
  setupTag: text("setup_tag", {
    enum: [
      "Trend Follow",
      "Breakout",
      "Dip Buy",
      "Range",
      "News Move",
      "Gut Call",
    ],
  }).notNull(),
  planFollowed: integer("plan_followed").notNull(), // 1 = followed, 0 = not
  mood: text("mood", {
    enum: ["Calm", "Confident", "FOMO", "Tilted", "Bored"],
  }).notNull(),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------- Trailing stop on the open BTC position (Trade tab) ----------
// At most ONE row exists: the row IS the active trailing stop,
// attached to the single open BTC position (never alongside an OCO
// bracket — createTrailingStop / createBracket refuse each other).
// trail_pct is the trail distance in percent; high_water is the
// highest live Coinbase spot seen since the stop was set (ratcheted
// server-side by ratchetTrailingStop, persisted so a reload shows
// the ratcheted stop, never a reset one); stop_price is always
// high_water × (1 − trail_pct/100) and only ever moves up. Touch
// (live spot at or below stop_price) closes the WHOLE position at
// the real live price exactly once (fillTrailingStop deletes the
// row as its claim, same market close-all math as the bracket).
// entry_price / qty snapshot the guarded position; any other
// position-changing trade dissolves the stop in the same step.
export const trailingStops = sqliteTable("trailing_stops", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  trailPct: real("trail_pct").notNull(), // percent below the high-water mark
  highWater: real("high_water").notNull(), // highest live spot since set
  stopPrice: real("stop_price").notNull(), // high_water × (1 − trail_pct/100)
  entryPrice: real("entry_price").notNull(), // position avg cost at set time
  qty: real("qty").notNull(), // position qty at set time
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------- Chart drawings (Trade tab) ----------
// Player-drawn chart annotations, max 5 rows (enforced in
// createChartDrawing). A horizontal ray anchors at one candle
// (t1 epoch seconds, p1 = that candle's real close) and runs
// right; a trendline anchors at two candles (t1/p1, t2/p2, both
// magneted to real closes) and extends right through both points.
// Anchors are time+price, so a drawing renders at the same prices
// across the 24H / 7D / 1M ranges and survives reload. Drawings
// are a local chart job only: no order, coin, or duel code path
// ever reads this table.
export const chartDrawings = sqliteTable("chart_drawings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["ray", "trendline"] }).notNull(),
  t1: integer("t1").notNull(), // first anchor candle time, epoch seconds
  p1: real("p1").notNull(), // first anchor price (that candle's close)
  t2: integer("t2"), // trendline second anchor time (null for a ray)
  p2: real("p2"), // trendline second anchor price (null for a ray)
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});


// ---------- Chart note pins (Trade tab) ----------
// The player's own words pinned to one candle (anchor_t = that
// candle's time in epoch seconds, anchor_price = the close the
// scrub readout showed), max 10 rows and 80 characters each
// (enforced in createChartNote / updateChartNote). Notes are
// annotations only: no order, coin, duel, or scoring code path
// ever reads this table.
export const chartNotes = sqliteTable("chart_notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  anchorT: integer("anchor_t").notNull(), // pinned candle time, epoch seconds
  anchorPrice: real("anchor_price").notNull(), // pinned candle close
  text: text("text").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
