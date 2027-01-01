// Actions for the G-Asisit Trading Dashboard.
//
// Logic follows the project's Production Blueprint (V3):
// - Wallet coins are integers; every balance change writes a ledger row.
// - Positions are the source of truth for P/L; avg cost is a weighted
//   average recomputed on every buy (blueprint §5.1).
// - Unrealized P/L = (current_price - avg_cost) x qty (blueprint §5.3),
//   computed client-side from the rows returned here.
// - Creating a duel escrows the wager; completing it pays the pot
//   (2 x wager) to the winner; voiding refunds the wager (§3/§4).

import {
defineAction,
z,
type ActionsModule,
type Ctx,
} from "@hatch/space-sdk";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import {
  BOT_DAILY_BANK,
  BOUNTY_MIN_STREAK,
  COMEBACK_MAX_PAID_WINS_PER_DAY,
  COMEBACK_WALLET_UNDER,
  COMEBACK_WIN_COINS,
  NEMESIS_XP_BONUS,
  DUEL_BUYING_POWER,
  LAP_COUNT,
  LAP_INTERVAL_SEC,
  MAX_DUELS_PER_HOUR,
  MAX_TRADES_PER_HOUR,
  ORDER_LOCK_SEC,
  REVEAL_PAUSE_MS,
  RIVAL_REVEAL_DELAY_SEC,
  SEALED_SECONDS,
  SNAPSHOT_SEC,
  SPRINT_SECONDS,
  assessSettlementWindow,
  bankState,
  botMoveOffsetsSec,
  botPickPct,
  botStyleFor,
  bountyDecision,
  botSeed,
  botTargetPct,
  clampN,
  comebackPaidWinsOnDay,
  crownTransfer,
  shotStreak,
  computeLaps,
  consistencyRawFromEquities,
  isQualifyingTrade,
  opponentCapReached,
  opponentGamesLast24h,
  pointsFromReturnPct,
  quarterRequirement,
  quarterRuleOk,
  riskRawFromEquities,
  rivalryStatus,
  scoreParts,
  seededRnd,
  seriesState,
  settleDecision,
  sideTapped,
  bestWinStreak,
  winStreak,
  type DuelRecordRow,
  type DuelTickPoint,
} from "./duelLogic";
import {
  DIVISIONS,
  DIVISION_BEST_N,
  DIVISION_MIN_DUELS,
  divisionDecision,
  divisionIndex,
  divisionTable,
  leagueWeekKey,
  type DivisionDuel,
} from "./divisionLogic";

const okResponse = z.object({ ok: z.boolean(), message: z.string() });

// The one live BTC/USD spot read (free Coinbase public API): the
// price alerts are checked against, and the price a drawing-cross
// alert's direction is auto-set from. Never invents a price — a
// failed read comes back ok:false with the reason.
async function fetchCoinbaseSpot(): Promise<{
  ok: boolean;
  price: number | null;
  message: string;
}> {
  try {
    const res = await fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot", {
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      return {
        ok: false,
        price: null,
        message: `Coinbase quote source returned ${res.status} — alerts keep waiting on the last live price.`,
      };
    }
    const json = (await res.json()) as {
      data?: { amount?: string; base?: string; currency?: string };
    };
    if (json.data?.base === "BTC" && json.data?.currency === "USD") {
      const amount = Number(json.data.amount);
      if (Number.isFinite(amount) && amount > 0) {
        return { ok: true, price: amount, message: "Live BTC/USD spot from Coinbase." };
      }
    }
    return {
      ok: false,
      price: null,
      message: "Coinbase sent no usable BTC/USD spot price — alerts keep waiting on the last live price.",
    };
  } catch {
    return {
      ok: false,
      price: null,
      message: "Couldn't reach the Coinbase quote source — alerts keep waiting on the last live price.",
    };
  }
}

// A drawing's line price at a moment in time (epoch seconds): a
// horizontal ray is its fixed anchor price; a trendline is the
// straight line through its two time+price anchors, extrapolated
// to that moment. Anchors are time+price, never candle index.
function drawingLinePriceAt(
  d: { kind: "ray" | "trendline"; t1: number; p1: number; t2: number | null; p2: number | null },
  atSec: number,
): number {
  if (d.kind === "trendline" && d.t2 != null && d.p2 != null && d.t2 !== d.t1) {
    return d.p1 + ((d.p2 - d.p1) * (atSec - d.t1)) / (d.t2 - d.t1);
  }
  return d.p1;
}

// Illustrated avatar catalog ids + ring colors. The artwork itself is
// client-side inline SVG (client/src/avatars.tsx); the server stores
// only the chosen ids on the player card and validates against these
// exact lists, so a stored choice always names a real avatar.
const AVATAR_IDS = [
  "crown",
  "bull",
  "bear",
  "owl",
  "fox",
  "cat",
  "whale",
  "robot",
  "rocket",
  "ninja",
  "astro",
  "phoenix",
  "shark",
  "knight",
] as const;
const RING_COLORS = ["lime", "violet", "gold", "sky", "pink"] as const;

// ---------- cosmetics shop catalog (Profile → Customize) ----------
// The game's coin sink beyond duel wagers and the streak buyback.
// Every item is purely cosmetic: a ring color, a player-card frame,
// or a standings nameplate style. Prices are flat coin amounts,
// charged server-side through the wallet ledger (type
// "cosmetic_purchase"); ownership is one row per item in
// cosmetic_purchases and lasts forever. `equip` is the value stored
// on the player card when the item is worn: ring_color for rings,
// card_frame for frames, nameplate_style for nameplates. Nothing in
// this catalog is read by any duel, trade, scoring, or stat code
// path — buying or wearing an item cannot change an outcome.
const COSMETIC_CATALOG = [
  { id: "ring-teal", kind: "ring", name: "Teal ring", price: 50, equip: "teal" },
  { id: "ring-frost", kind: "ring", name: "Frost ring", price: 60, equip: "frost" },
  { id: "ring-crimson", kind: "ring", name: "Crimson ring", price: 75, equip: "crimson" },
  { id: "ring-ember", kind: "ring", name: "Ember ring", price: 100, equip: "ember" },
  { id: "frame-lime", kind: "frame", name: "Lime Surge frame", price: 40, equip: "lime" },
  { id: "frame-violet", kind: "frame", name: "Violet Aura frame", price: 60, equip: "violet" },
  { id: "frame-gold", kind: "frame", name: "Champion Gold frame", price: 100, equip: "gold" },
  { id: "plate-violet", kind: "nameplate", name: "Violet nameplate", price: 25, equip: "violet" },
  { id: "plate-gold", kind: "nameplate", name: "Gold nameplate", price: 50, equip: "gold" },
  { id: "plate-glow", kind: "nameplate", name: "Lime Glow nameplate", price: 75, equip: "glow" },
] as const;

type CosmeticItem = (typeof COSMETIC_CATALOG)[number];

function cosmeticById(id: string): CosmeticItem | undefined {
  return COSMETIC_CATALOG.find((i) => i.id === id);
}

// ---------- cosmetic collection sets (Profile → Customize) ----------
// Three named sets grouping the shop + Trader Level cosmetics: each
// set is one ring + one frame + one nameplate that belong together.
// Every piece is in COSMETIC_CATALOG, so every piece is buyable in
// the shop today and (all nine) also granted free on the level
// ladder — no piece sits behind an unbuilt feature. ring-ember is
// deliberately in no set: it stays the shop's coin-only top ring,
// exactly as the level ladder already treats it. Completing a set
// pays its fixed bonus ONCE, claimed by the player's own tap in the
// Customize sheet (claimCosmeticSet) through the wallet ledger;
// cosmetic_set_claims' unique set_id makes a second payment
// impossible. Set state is read by nothing in duel/trade/scoring
// code — the bonus is the only coin movement sets ever cause.
const COSMETIC_SETS = [
  {
    id: "lime-surge",
    name: "Lime Surge",
    bonus: 25,
    itemIds: ["ring-teal", "frame-lime", "plate-glow"],
  },
  {
    id: "violet-aura",
    name: "Violet Aura",
    bonus: 30,
    itemIds: ["ring-frost", "frame-violet", "plate-violet"],
  },
  {
    id: "champion-gold",
    name: "Champion Gold",
    bonus: 50,
    itemIds: ["ring-crimson", "frame-gold", "plate-gold"],
  },
] as const;

type CosmeticSet = (typeof COSMETIC_SETS)[number];

function cosmeticSetById(id: string): CosmeticSet | undefined {
  return COSMETIC_SETS.find((set) => set.id === id);
}

// Trade-chart indicator settings (stored as JSON on the player card).
// Every period is bounded to the range the settings sheet offers, so
// a stored setting always names a computable indicator: RSI runs the
// full 2–100, EMA 2–200, MACD fast/slow/signal, Bollinger period +
// standard deviations, Stochastic %K/%D. `oscillator` picks the ONE
// sub-panel pane shown under the price chart (rsi | macd | stoch).
// VWAP is a main-chart overlay: vwapOn toggles the anchored
// volume-weighted line, vwapAnchor names where its accumulation
// starts (Detroit day / week / month, or the last hourly swing
// high / low), and vwapBands toggles its ±1σ bands.
const indicatorSettingsSchema = z.object({
  emaOn: z.boolean(),
  emaPeriod: z.number().int().min(2).max(200),
  rsiPeriod: z.number().int().min(2).max(100),
  macdFast: z.number().int().min(2).max(50),
  macdSlow: z.number().int().min(3).max(100),
  macdSignal: z.number().int().min(2).max(50),
  bbOn: z.boolean(),
  bbPeriod: z.number().int().min(2).max(100),
  bbStdDev: z.number().min(0.5).max(5),
  stochKPeriod: z.number().int().min(2).max(100),
  stochDPeriod: z.number().int().min(1).max(50),
  oscillator: z.enum(["rsi", "macd", "stoch"]),
  vwapOn: z.boolean(),
  vwapAnchor: z.enum(["day", "week", "month", "swing_high", "swing_low"]),
  vwapBands: z.boolean(),
  // ATR Risk Planner (Trade → Read → ATR Risk Planner): Wilder ATR
  // period on closed hourly candles, the stop multiplier, and the
  // flat-coin risk budget the buy size is solved from.
  atrPeriod: z.number().int().min(2).max(100),
  atrMultiplier: z.number().min(0.5).max(3),
  atrRiskCoins: z.number().int().min(1).max(1000),
  // Auto Fibonacci Levels (Trade main-chart overlay): fibOn toggles
  // the retracement lines, fibLookback is how many CLOSED hourly
  // candles back the swing high/low anchors scan (168 = one week).
  fibOn: z.boolean(),
  fibLookback: z.number().int().min(24).max(720),
  // Supertrend (Trade main-chart overlay): stOn toggles the
  // trailing band, stPeriod is the Wilder ATR period on CLOSED
  // hourly candles, stMultiplier scales that ATR off the candle
  // midpoint (hl2 ± multiplier·ATR). The band flips only when an
  // hourly candle CLOSES through it — the forming hour never
  // repaints it.
  stOn: z.boolean(),
  stPeriod: z.number().int().min(2).max(100),
  stMultiplier: z.number().min(0.5).max(10),
  // ADX trend strength (Trade sub-chart pane): adxOn toggles its
  // own pane under the oscillator pane, adxPeriod is the Wilder
  // smoothing period on CLOSED hourly candles. ADX + the +DI/−DI
  // lines move only when an hourly candle closes — the forming
  // hour never repaints them.
  adxOn: z.boolean(),
  adxPeriod: z.number().int().min(2).max(100),
  // OBV + Volume pane (Trade sub-chart pane): obvOn toggles its
  // own pane under the oscillator/ADX panes — volume bars plus the
  // On-Balance Volume line from CLOSED hourly candles only.
  // obvEmaPeriod is the optional EMA smoothing on the OBV line:
  // 0 = Raw (the line is OBV itself), 2-50 = EMA of that period.
  obvOn: z.boolean(),
  obvEmaPeriod: z.number().int().min(0).max(50),
  // Ichimoku Cloud (Trade main-chart overlay): cloudOn toggles
  // the displaced Senkou span cloud, cloudTenkan / cloudKijun /
  // cloudSenkou are its three midpoint periods on CLOSED hourly
  // candles. The cloud is displaced cloudKijun candles forward,
  // so the spans under the newest closed candle were computed
  // cloudKijun candles ago — closed history, never repainted by
  // the forming hour.
  cloudOn: z.boolean(),
  cloudTenkan: z.number().int().min(2).max(100),
  cloudKijun: z.number().int().min(2).max(200),
  cloudSenkou: z.number().int().min(2).max(300),
  // Pivot Points (Trade main-chart overlay): pivotOn toggles the
  // classic floor levels P / R1–R3 / S1–S3, pivotPeriod picks the
  // prior period they are computed from — the prior UTC day or
  // the prior UTC week (Mon–Sun), from real Coinbase daily
  // candles. Display-only: no alerting is bound to them.
  pivotOn: z.boolean(),
  pivotPeriod: z.enum(["daily", "weekly"]),
  // My Trade Markers (Trade main chart): the player's own BTC
  // fills drawn at their exact time + fill price. Display-only —
  // markers never place orders or move coins.
  tradeMarkersOn: z.boolean(),
  // Market Structure Map (Trade main-chart overlay): structureOn
  // toggles the swing labels (HH/HL/LH/LL), BOS/CHoCH break lines
  // and flip level; structureLength is the swing length N — a
  // swing high/low must beat the N closed hourly candles on each
  // side and is only labeled once its N right-side candles have
  // closed, so labels never repaint. Only 3 / 5 / 8 are offered.
  structureOn: z.boolean(),
  structureLength: z.union([z.literal(3), z.literal(5), z.literal(8)]),
  // Donchian Channels (Trade main-chart overlay): dcOn toggles the
  // breakout channel, dcPeriod is how many PRIOR closed hourly
  // candles set its edges — upper = highest high, lower = lowest
  // low, mid = their average. The forming hour never counts, so a
  // close beyond an edge is a true new dcPeriod-hour high/low.
  dcOn: z.boolean(),
  dcPeriod: z.number().int().min(5).max(100),
});

type IndicatorSettings = z.infer<typeof indicatorSettingsSchema>;

const DEFAULT_INDICATOR_SETTINGS: IndicatorSettings = {
  emaOn: true,
  emaPeriod: 20,
  rsiPeriod: 14,
  macdFast: 12,
  macdSlow: 26,
  macdSignal: 9,
  bbOn: false,
  bbPeriod: 20,
  bbStdDev: 2,
  stochKPeriod: 14,
  stochDPeriod: 3,
  oscillator: "rsi",
  // VWAP ships OFF with the session (Detroit day) anchor, so a
  // profile stored before VWAP existed loads with its chart
  // unchanged until the player taps the VWAP chip.
  vwapOn: false,
  vwapAnchor: "day",
  vwapBands: false,
  // ATR Risk Planner factory setup: ATR(14), a 1.5× stop, and a
  // 10-coin risk budget — a profile stored before the planner
  // existed loads with exactly this plan.
  atrPeriod: 14,
  atrMultiplier: 1.5,
  atrRiskCoins: 10,
  // Fib ships OFF at the one-week (168 closed hourly candles)
  // lookback, so a profile stored before it existed loads with
  // its chart unchanged until the player taps the Fib chip.
  fibOn: false,
  fibLookback: 168,
  // Supertrend ships OFF at the classic ATR(10) × 3.0 setup, so a
  // profile stored before it existed loads with its chart
  // unchanged until the player taps the ST chip.
  stOn: false,
  stPeriod: 10,
  stMultiplier: 3,
  // ADX ships OFF at the classic Wilder period 14, so a profile
  // stored before it existed loads with its chart unchanged until
  // the player taps the ADX chip.
  adxOn: false,
  adxPeriod: 14,
  // OBV ships OFF smoothed with EMA9, so a profile stored before
  // it existed loads with its chart unchanged until the player
  // taps the OBV chip.
  obvOn: false,
  obvEmaPeriod: 9,
  // Ichimoku Cloud ships OFF at the classic 9 / 26 / 52 setup,
  // so a profile stored before it existed loads with its chart
  // unchanged until the player taps the Cloud chip.
  cloudOn: false,
  cloudTenkan: 9,
  cloudKijun: 26,
  cloudSenkou: 52,
  // Pivot Points ship OFF on the daily (prior UTC day) period, so
  // a profile stored before they existed loads with its chart
  // unchanged until the player taps the Pivot chip.
  pivotOn: false,
  pivotPeriod: "daily",
  // Trade markers ship ON: a profile stored before they existed
  // loads with its own fills already on the chart (the toggle in
  // the Setup area turns them off, persisted like the rest).
  tradeMarkersOn: true,
  // Market Structure Map ships OFF at swing length 5, so a
  // profile stored before it existed loads with its chart
  // unchanged until the player taps the Structure chip.
  structureOn: false,
  structureLength: 5,
  // Donchian Channels ship OFF at the classic 20 closed hourly
  // candles, so a profile stored before they existed loads with
  // its chart unchanged until the player taps the DC chip.
  dcOn: false,
  dcPeriod: 20,
};

// Stored JSON → typed settings. Anything missing or out of range
// falls back field-by-field to the factory defaults, so a profile
// written before this column existed still loads a valid chart setup.
function parseIndicatorSettings(raw: string): IndicatorSettings {
  try {
    const parsed = indicatorSettingsSchema
      .partial()
      .parse(JSON.parse(raw)) as Partial<IndicatorSettings>;
    return { ...DEFAULT_INDICATOR_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_INDICATOR_SETTINGS };
  }
}

// Saved Chart Templates + Candle Themes (Trade -> Templates sheet).
// A template is a named snapshot of the FULL indicator-settings
// object above — overlays on/off, oscillator pane choice, and every
// exact number (periods, VWAP anchor + bands, Fib lookback,
// Supertrend ATR period/multiplier, ATR
// planner settings) — stored in chart_templates, max 5 rows.
// Saving under an existing name (case-insensitive) overwrites that
// template; the sheet states that rule before the tap. The candle
// theme lives on the player card: classic (locked lime/red),
// blue_orange (color-blind set), hollow (hollow up / solid down,
// hue-independent). Both are chart state only — no coin, order, or
// duel code path reads them.
const candleThemeSchema = z.enum(["classic", "blue_orange", "hollow"]);
type CandleTheme = z.infer<typeof candleThemeSchema>;

const MAX_CHART_TEMPLATES = 5;

const chartTemplatesResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  candle_theme: candleThemeSchema,
  max_templates: z.number(),
  templates: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      settings: indicatorSettingsSchema,
      created_at: z.string(),
      updated_at: z.string(),
    }),
  ),
});
type ChartTemplatesResponse = z.infer<typeof chartTemplatesResponse>;

async function loadChartTemplates(
  ctx: Ctx,
): Promise<ChartTemplatesResponse> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.chartTemplates)
    .orderBy(asc(schema.chartTemplates.id));
  const profRows = await db.select().from(schema.playerProfile);
  const rawTheme = profRows[0]?.candleTheme;
  const theme: CandleTheme =
    rawTheme === "blue_orange" || rawTheme === "hollow"
      ? rawTheme
      : "classic";
  return {
    ok: true,
    message: "Chart templates loaded.",
    candle_theme: theme,
    max_templates: MAX_CHART_TEMPLATES,
    templates: rows.map((r) => ({
      id: r.id,
      name: r.name,
      settings: parseIndicatorSettings(r.settings),
      created_at: r.createdAt.toISOString(),
      updated_at: r.updatedAt.toISOString(),
    })),
  };
}

// Guest access (platform v27) — action classification for this game:
// - Playing the game IS the intended use of this artifact, so the
//   gameplay loop (onboarding/profile, trades, price refresh, duels,
//   signals) is open to whoever can open the app, owner or guest.
//   There are no per-user private rows or blobs to partition: the
//   league is one shared game state by design, as it has been since
//   the first build. Verified in the audit browser session, which
//   carries no owner viewer — the full new-player flow completes
//   there, exactly as it does for the owner locally.
// - Owner-only (guarded below): the admin levers that sit outside
//   play — importPrototype (one-time seed), adjustWallet (arbitrary
//   coin mint/burn), deletePosition (removes a book row outright),
//   toggleMilestone (the owner's own build tracker). A missing viewer
//   is NOT proof of ownership: only an explicit isOwner === true may
//   run them, and a denial returns a clear result, never a throw,
//   and never touches state.
const OWNER_ONLY_MESSAGE =
  "Owner-only: guests can watch the league, but only the owner can change it. Nothing was changed.";
function isOwner(ctx: Ctx): boolean {
  return ctx.viewer?.isOwner === true;
}

function round8(n: number): number {
  return Math.round(n * 1e8) / 1e8;
}

// Indicator-alert naming, shared by the create / delete / fire
// messages so every surface names an alert by its event AND the
// settings bound to it — the binding is the point of the feature,
// so it is never dropped from the label. `indicatorAlertName` is
// the full event phrase ("RSI(2) crossing 30"); `indicatorAlertShort`
// is just the indicator with its bound settings ("RSI(2)").
type IndicatorAlertRowLike = {
  kind: "rsi_cross_30" | "rsi_cross_70" | "macd_cross" | "ema_cross";
  rsiPeriod: number | null;
  macdFast: number | null;
  macdSlow: number | null;
  macdSignal: number | null;
  emaFast: number | null;
  emaSlow: number | null;
};

function indicatorAlertShort(a: IndicatorAlertRowLike): string {
  if (a.kind === "rsi_cross_30" || a.kind === "rsi_cross_70") {
    return `RSI(${a.rsiPeriod ?? "?"})`;
  }
  if (a.kind === "macd_cross") {
    return `MACD(${a.macdFast ?? "?"}, ${a.macdSlow ?? "?"}, ${a.macdSignal ?? "?"})`;
  }
  return `EMA(${a.emaFast ?? 9}) × EMA(${a.emaSlow ?? 21})`;
}

function indicatorAlertName(a: IndicatorAlertRowLike): string {
  if (a.kind === "rsi_cross_30") return `${indicatorAlertShort(a)} crossing 30`;
  if (a.kind === "rsi_cross_70") return `${indicatorAlertShort(a)} crossing 70`;
  if (a.kind === "macd_cross") {
    return `${indicatorAlertShort(a)} crossing its signal line`;
  }
  return `EMA(${a.emaFast ?? 9}) crossing EMA(${a.emaSlow ?? 21})`;
}

// An OCO bracket guards the exact position it was set against
// (entry + qty snapshots taken at set time). Any trade executed
// OUTSIDE the bracket that changes the BTC position — a market buy
// or sell, a limit-order fill, an owner position-row removal —
// dissolves the bracket in the same server step, so its legs can
// never be orphaned onto a changed or closed position, and a later
// position never inherits a stale bracket. Returns true when a
// bracket was cleared. fillBracketLeg additionally re-verifies the
// snapshot before filling, as a second line of defense.
async function clearBracket(ctx: Ctx): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.bracketOrders);
  if (rows.length === 0) return false;
  await db.delete(schema.bracketOrders);
  return true;
}

const BRACKET_CLEARED_NOTE =
  " Your bracket was cancelled — this trade changed the position it guarded, so its legs are cleared.";

// A trailing stop guards the exact position it was set against the
// same way, and never coexists with a bracket (the two create
// actions refuse each other — never two exit systems racing). Any
// position-changing trade outside the stop dissolves it in the
// same server step; a dissolved or cancelled stop can never fire.
async function clearTrailingStop(ctx: Ctx): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.trailingStops);
  if (rows.length === 0) return false;
  await db.delete(schema.trailingStops);
  return true;
}

const TRAILING_CLEARED_NOTE =
  " Your trailing stop was cancelled — this trade changed the position it guarded, so the stop is cleared and will never fire.";

// Dissolve whichever exit guard (bracket or trailing stop) rides
// the position a trade is about to change; returns the plain-words
// note(s) to append to that trade's message ("" when neither).
async function clearPositionGuards(ctx: Ctx): Promise<string> {
  const bracketCleared = await clearBracket(ctx);
  const trailingCleared = await clearTrailingStop(ctx);
  return `${bracketCleared ? BRACKET_CLEARED_NOTE : ""}${trailingCleared ? TRAILING_CLEARED_NOTE : ""}`;
}

// Live BTC/USD spot from the free Coinbase public API (no key). Returns
// null on any failure so callers leave state untouched and say so.
async function fetchBtcSpotPrice(): Promise<number | null> {
  try {
    const res = await fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot", {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      data?: { amount?: string; base?: string; currency?: string };
    };
    if (json.data?.base !== "BTC" || json.data?.currency !== "USD") return null;
    const amount = Number(json.data.amount);
    return Number.isFinite(amount) && amount > 0 ? amount : null;
  } catch {
    return null;
  }
}

// Real BTC/USD candles from Coinbase's free public APIs (no key).
// Two Coinbase hosts serve the same BTC-USD market: Advanced Trade
// market data (api.coinbase.com) is primary and the Exchange API
// (api.exchange.coinbase.com) is the fallback — on 2026-12-19 the
// Exchange host answered 503 "under maintenance" while spot and
// Advanced Trade stayed up, which left the chart empty under a live
// price. Either host's candles are the real market; nothing is
// invented when both fail (null, and callers say so honestly).
// One page per call: callers page in ≤300-candle windows (Advanced
// Trade refuses ≥350 candles per request). Returns candles in the
// host's order (newest first); callers sort/dedupe as they need.
type BtcCandleRow = {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

const CANDLE_GRANULARITY_NAME: Record<number, string> = {
  3600: "ONE_HOUR",
  21600: "SIX_HOUR",
  86400: "ONE_DAY",
};

function usableCandle(c: BtcCandleRow): boolean {
  return (
    Number.isFinite(c.t) &&
    c.t > 0 &&
    [c.open, c.high, c.low, c.close].every(
      (n) => Number.isFinite(n) && n > 0,
    ) &&
    Number.isFinite(c.volume) &&
    c.volume >= 0
  );
}

type CandlePageResult = {
  candles: BtcCandleRow[] | null;
  // Typed failure reason for honest UI copy (which host, what kind:
  // HTTP status / network / empty / unusable shape). Null on success.
  error: string | null;
  // Network / 429 / 5xx failures are worth one quick retry; a 4xx
  // rejection or an empty-but-valid answer is not.
  transient: boolean;
};

async function fetchBtcCandlesPageOnce(
  granularity: number,
  startSec: number,
  endSec: number,
): Promise<CandlePageResult> {
  const headers = {
    accept: "application/json",
    "user-agent": "paper-trading-league",
  };
  const failures: string[] = [];
  let transient = false;
  const noteHttp = (host: string, status: number) => {
    failures.push(`${host} returned ${status}`);
    if (status === 429 || status >= 500) transient = true;
  };
  const noteNetwork = (host: string, e: unknown) => {
    const name = e instanceof Error ? e.name : "network error";
    failures.push(`${host} unreachable (${name})`);
    transient = true;
  };
  // Advanced Trade public market candles. start/end are epoch
  // seconds and both bounds are inclusive (the candle starting at
  // `end` is included) — the same window shape callers already
  // filter against. Clamp the span under its 350-candle cap.
  const name = CANDLE_GRANULARITY_NAME[granularity];
  if (name) {
    const start = Math.max(startSec, endSec - 349 * granularity);
    try {
      const res = await fetch(
        `https://api.coinbase.com/api/v3/brokerage/market/products/BTC-USD/candles?start=${Math.floor(start)}&end=${Math.floor(endSec)}&granularity=${name}`,
        { headers, signal: AbortSignal.timeout(8000) },
      );
      if (!res.ok) {
        noteHttp("Coinbase Advanced Trade", res.status);
      } else {
        const json = (await res.json()) as { candles?: unknown };
        if (Array.isArray(json.candles)) {
          const candles = json.candles
            .map((r) => {
              const row = (r ?? {}) as Record<string, unknown>;
              return {
                t: Number(row.start),
                low: Number(row.low),
                high: Number(row.high),
                open: Number(row.open),
                close: Number(row.close),
                volume: Number(row.volume),
              };
            })
            .filter(usableCandle);
          if (candles.length > 0)
            return { candles, error: null, transient: false };
          failures.push("Coinbase Advanced Trade sent no usable candles");
        } else {
          failures.push("Coinbase Advanced Trade sent an unexpected shape");
        }
      }
    } catch (e) {
      noteNetwork("Coinbase Advanced Trade", e);
    }
  }
  // Exchange public candles: [time, low, high, open, close, volume]
  // arrays, newest first, start/end as ISO instants.
  try {
    const url = `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=${granularity}&start=${encodeURIComponent(new Date(startSec * 1000).toISOString())}&end=${encodeURIComponent(new Date(endSec * 1000).toISOString())}`;
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      noteHttp("Coinbase Exchange", res.status);
    } else {
      const raw = (await res.json()) as unknown;
      if (!Array.isArray(raw)) {
        failures.push("Coinbase Exchange sent an unexpected shape");
      } else {
        const candles = raw
          .filter(
            (r): r is number[] =>
              Array.isArray(r) &&
              r.length >= 6 &&
              r.every((n) => typeof n === "number" && Number.isFinite(n)),
          )
          .map((r) => ({
            t: r[0]!,
            low: r[1]!,
            high: r[2]!,
            open: r[3]!,
            close: r[4]!,
            volume: r[5]!,
          }))
          .filter(usableCandle);
        if (candles.length > 0)
          return { candles, error: null, transient: false };
        failures.push("Coinbase Exchange sent no usable candles");
      }
    }
  } catch (e) {
    noteNetwork("Coinbase Exchange", e);
  }
  return { candles: null, error: failures.join("; "), transient };
}

async function fetchBtcCandlesPage(
  granularity: number,
  startSec: number,
  endSec: number,
): Promise<CandlePageResult> {
  const first = await fetchBtcCandlesPageOnce(granularity, startSec, endSec);
  if (first.candles || !first.transient) return first;
  // One quick retry for a transient failure (network/429/5xx) —
  // never for a 4xx rejection. The client also re-asks every 15s
  // while the chart is in its fallback state.
  await new Promise((r) => setTimeout(r, 800));
  return fetchBtcCandlesPageOnce(granularity, startSec, endSec);
}

// Last good getBtcCandles result per range+limit, held in memory so
// a Coinbase outage after a successful load serves the real candles
// already fetched — labeled stale with their fetch time — instead
// of an empty chart. Never populated with anything but a real
// Coinbase response; a cold start during an outage still fails
// honestly with the typed reason.
const lastGoodCandles = new Map<
  string,
  { candles: BtcCandleRow[]; fetchedAt: string }
>();

// BTC/USD-only edition: BTC is the sole tradable market at launch
// (more pairs arrive in a later edition). Any spelling of the pair
// (BTC, BTCUSD, BTC/USD, BTC-USD) normalizes to the stored symbol
// "BTC"; everything else is rejected server-side, so the rule holds
// no matter what the client sends.
function normalizeTradableSymbol(raw: string): string | null {
  const s = raw.trim().toUpperCase().replace(/[\s/_-]+/g, "");
  return s === "BTC" || s === "BTCUSD" ? "BTC" : null;
}

const BTC_ONLY_MESSAGE =
  "This edition trades BTC/USD only — more pairs arrive in a later edition. Nothing was recorded.";

const stateResponse = z.object({
  // Server clock, so duel countdowns never skew with the client.
  server_now: z.string(),
  profile: z
    .object({
      handle: z.string(),
      home_market: z.string(),
      avatar_id: z.string(),
      ring_color: z.string(),
      card_frame: z.string(),
      nameplate_style: z.string(),
      owned_cosmetics: z.array(z.string()),
      // Owned cosmetics that arrived as Trader Level unlocks
      // (cosmetic_purchases rows at price 0) rather than coin
      // purchases — the shop labels them "Level reward" so the two
      // ways of owning are never confused.
      level_cosmetics: z.array(z.string()),
      // Collection sets whose one-time completion bonus is already
      // paid (cosmetic_set_claims rows) — the Customize sheet shows
      // those as claimed and never offers the bonus again.
      claimed_cosmetic_sets: z.array(z.string()),
      // Saved Looks presets (slots 1..3) — combo references only;
      // a piece named here is owned only if it is also in
      // owned_cosmetics (or a free piece). Cosmetic-only.
      saved_looks: z.array(
        z.object({
          slot: z.number(),
          name: z.string(),
          avatar_id: z.string(),
          ring_color: z.string(),
          card_frame: z.string(),
          nameplate_style: z.string(),
        }),
      ),
      indicator_settings: indicatorSettingsSchema,
      onboarded: z.boolean(),
      // Coached first duel: pending (offered) | skipped | done.
      coach_duel_state: z.string(),
      // Avatar Reactions: true = bot reaction bubbles muted.
      bot_reactions_muted: z.boolean(),
    })
    .nullable(),
  wallet: z.object({ balance: z.number(), mmr: z.number() }),
  walletTxns: z.array(
    z.object({
      id: z.number(),
      type: z.string(),
      amount: z.number(),
      label: z.string(),
      created_at: z.string(),
    }),
  ),
  positions: z.array(
    z.object({
      id: z.number(),
      symbol: z.string(),
      qty: z.number(),
      avg_cost: z.number(),
      current_price: z.number(),
      source: z.string(),
      updated_at: z.string(),
    }),
  ),
  trades: z.array(
    z.object({
      id: z.number(),
      symbol: z.string(),
      side: z.string(),
      qty: z.number(),
      price: z.number(),
      note: z.string(),
      created_at: z.string(),
    }),
  ),
  duels: z.array(
    z.object({
      id: z.number(),
      opponent: z.string(),
      wager: z.number(),
      duration_label: z.string(),
      status: z.string(),
      opponent_escrow: z.number(),
      opponent_escrow_at: z.string().nullable(),
      winner: z.string().nullable(),
      your_score: z.number().nullable(),
      opp_score: z.number().nullable(),
      // Final points — the number that settled the duel (null on
      // duels settled before points ruled).
      your_points: z.number().nullable(),
      opp_points: z.number().nullable(),
      // Sprint/series state. opp_pick_pct stays null until the sealed
      // picks flip — the client can never see the bot's pick early.
      series_id: z.string().nullable(),
      game_number: z.number(),
      phase: z.string(),
      buying_power: z.number(),
      sealed_ends_at: z.string().nullable(),
      sprint_started_at: z.string().nullable(),
      sprint_ends_at: z.string().nullable(),
      your_pick_pct: z.number().nullable(),
      opp_pick_pct: z.number().nullable(),
      opening_price: z.number().nullable(),
      your_cash: z.number(),
      your_btc: z.number(),
      opp_cash: z.number(),
      opp_btc: z.number(),
      result_reason: z.string().nullable(),
      settlement_price: z.number().nullable(),
      settlement_tick_count: z.number().nullable(),
      kind: z.string(),
      title_kind: z.string().nullable(),
      bounty_coins: z.number(),
      bounty_holder: z.string().nullable(),
      xp_bonus: z.number(),
      earned_titles: z.string(),
      bank_broken: z.boolean(),
      payout_coins: z.number().nullable(),
      created_at: z.string(),
      completed_at: z.string().nullable(),
    }),
  ),
  signals: z.array(
    z.object({
      id: z.number(),
      symbol: z.string(),
      signal: z.string(),
      confidence: z.number(),
      note: z.string(),
      source: z.string(),
      created_at: z.string(),
    }),
  ),
  milestones: z.array(
    z.object({
      id: z.number(),
      week: z.number(),
      label: z.string(),
      detail: z.string(),
      done: z.boolean(),
      status: z.enum(["ready", "app-scope", "deploy-step", "mixed"]),
      status_note: z.string(),
    }),
  ),
  // Stage 3 duel meta, derived server-side from the FULL duel record
  // (the duels list above is capped): bot habits + daily banks,
  // rivalry status, streaks/bounties, earned titles, comeback room.
  duel_meta: z.object({
    rivals: z.array(
      z.object({
        name: z.string(),
        style: z.string(),
        habit: z.string(),
        bank_remaining: z.number(),
        bank_lost: z.number(),
        bank_total: z.number(),
        resting: z.boolean(),
        wins: z.number(),
        losses: z.number(),
        meetings: z.number(),
        rivalry: z.string(),
        memory: z.string(),
        bot_streak: z.number(),
        bounty_on_bot: z.boolean(),
        // Real finite stack (Phase 1): free coins right now; duel
        // escrow comes out of it and settlement pays back into it.
        stack: z.number(),
        seeded_stack: z.number(),
      }),
    ),
    player_streak: z.number(),
    // Longest completed-duel win run in the full record (Profile
    // fighter card trio) — derived server-side, never client-capped.
    best_win_streak: z.number(),
    titles: z.array(z.string()),
    solved_vs: z.array(z.string()),
    comeback: z.object({
      eligible: z.boolean(),
      paid_wins_today: z.number(),
      paid_wins_left: z.number(),
      win_coins: z.number(),
    }),
  }),
  // Massive Upgrade Phase 1: the two titles, server-owned. Belt =
  // skill title (Nova opens as House Champion, BOT); Crown = biggest
  // real stack (HodlQueen opens at 2,500). Shot progress derives from
  // the duel record; crown figures are free coins + BTC at cost.
  titles: z.object({
    belt: z.object({
      holder_name: z.string(),
      holder_is_bot: z.boolean(),
      holder_is_you: z.boolean(),
      defenses: z.number(),
      since: z.string().nullable(),
      defense_due_at: z.string().nullable(),
      defense_deadline_at: z.string().nullable(),
      challenger_name: z.string().nullable(),
      defense_overdue: z.boolean(),
    }),
    shot: z.object({
      streak: z.number(),
      rivals_beaten: z.number(),
      progress: z.number(),
      qualified: z.boolean(),
      qualified_via: z.string().nullable(),
      power_rank: z.number().nullable(),
      needs_different_rival: z.boolean(),
    }),
    crown: z.object({
      holder_name: z.string(),
      holder_is_bot: z.boolean(),
      holder_is_you: z.boolean(),
      holder_stack: z.number(),
      player_stack: z.number(),
      player_free_coins: z.number(),
      player_position_cost: z.number(),
      coins_to_crown: z.number(),
      check_pending: z.boolean(),
      since: z.string().nullable(),
    }),
    history: z.array(
      z.object({
        id: z.number(),
        title: z.string(),
        event: z.string(),
        from_kind: z.string().nullable(),
        from_name: z.string().nullable(),
        to_kind: z.string(),
        to_name: z.string(),
        opponent: z.string().nullable(),
        score: z.string().nullable(),
        amount_from: z.number().nullable(),
        amount_to: z.number().nullable(),
        detail: z.string(),
        created_at: z.string(),
      }),
    ),
  }),
});

type StateResponse = z.infer<typeof stateResponse>;

type DuelRow = typeof schema.duels.$inferSelect;

// Record the bot rival's matched escrow. Phase 1: the escrow is REAL
// — the wager (plus a bounty the bot carries, which is the bot's own
// money) leaves the bot's finite stack the moment it accepts, and
// settlement pays back into that stack under the bot_stack_settled
// claim. The zero-amount wallet ledger row stays so both sides of the
// pot are visible in the player's coin ledger without moving the
// player's balance; the bot-side move is ledgered in bot_wallet_txns.
// Returns false when there is nothing to escrow (free rooms) or the
// bot's stack cannot cover the stake — callers must then refuse
// honestly rather than invent coins. Idempotent via bot_escrow_debited
// (pre-Phase-1 rows with opponent_escrow already set are left alone:
// their escrow was game-side and never debits a stack retroactively).
async function recordBotEscrow(ctx: Ctx, d: DuelRow): Promise<boolean> {
  if (d.wager <= 0) return true; // comeback/title: free, no escrow either side
  if (d.botEscrowDebited === 1) return true;
  if (d.opponentEscrow > 0) return true; // legacy escrow, pre-stack
  const db = ctx.db<typeof schema>();
  await ensureTitleFoundation(ctx);
  const botBounty = d.bountyHolder === "opponent" ? d.bountyCoins : 0;
  const debit = d.wager + botBounty;
  const stackAfter = await moveBotStack(
    ctx,
    d.opponent,
    -debit,
    "escrow",
    d.id,
    `${canonicalRivalName(d.opponent)} (BOT) escrows ${d.wager} coins${botBounty > 0 ? ` plus its ${botBounty}-coin bounty` : ""} from its stack — pot ${d.wager * 2}`,
  );
  if (stackAfter == null) return false; // stack cannot cover the stake
  await db
    .update(schema.duels)
    .set({
      opponentEscrow: d.wager,
      opponentEscrowAt: new Date(),
      botEscrowDebited: 1,
      botBountyEscrow: botBounty,
    })
    .where(eq(schema.duels.id, d.id));
  d.opponentEscrow = d.wager;
  d.botEscrowDebited = 1;
  d.botBountyEscrow = botBounty;
  await db.insert(schema.walletTxns).values({
    type: "opponent_escrow",
    amount: 0,
    label: `${d.opponent} (bot rival) accepted & matched escrow — ${d.wager} coins from its own stack into the pot (bot side, not your wallet) · pot now ${d.wager * 2} · ${canonicalRivalName(d.opponent)} stack ${stackAfter.toLocaleString()}`,
  });
  return true;
}

// Release a voided/cancelled duel's bot escrow back into the bot's
// stack, exactly once (bot_stack_settled claim). Legacy escrow that
// never debited a stack only gets the ledger note, as before.
async function releaseBotEscrow(ctx: Ctx, d: DuelRow): Promise<void> {
  if (d.opponentEscrow <= 0 && d.botEscrowDebited !== 1) return;
  const db = ctx.db<typeof schema>();
  if (d.botEscrowDebited === 1 && d.botStackSettled !== 1) {
    const back = d.opponentEscrow + (d.botBountyEscrow ?? 0);
    if (back > 0) {
      await moveBotStack(
        ctx,
        d.opponent,
        back,
        "escrow_release",
        d.id,
        `${canonicalRivalName(d.opponent)} (BOT) escrow of ${back} coins released back to its stack — duel voided`,
      );
    }
    await db
      .update(schema.duels)
      .set({ botStackSettled: 1 })
      .where(eq(schema.duels.id, d.id));
    d.botStackSettled = 1;
  }
  await db.insert(schema.walletTxns).values({
    type: "opponent_escrow_release",
    amount: 0,
    label: `${d.opponent} (bot rival) escrow of ${d.opponentEscrow} coins released back to its stack — duel voided (bot side, not your wallet)`,
  });
}


// ---------- sprint duel engine ----------
// A sprint duel is self-contained: sealed opening (10s secret pick of
// 0/25/50/100% in BTC, both sides fill at ONE live Coinbase price),
// then a 3-minute sprint where both sides trade an isolated duel
// portfolio with identical buying power (DUEL_BUYING_POWER duel
// coins) — never the wallet, never the Trade-tab position, so wallet
// size cannot buy an edge. Bot moves execute lazily on the live
// room's poll (tickDuel) at the real spot price at that moment,
// decided from the bot's published style + the price move since the
// opening fill; they never read the player's pick or exposure.

type DuelTradeRow = typeof schema.duelTrades.$inferSelect;
type DuelTickRow = typeof schema.duelTicks.$inferSelect;

async function loadDuel(ctx: Ctx, id: number): Promise<DuelRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.duels).where(eq(schema.duels.id, id));
  return rows[0] ?? null;
}

// The four named bets, in the player's words. Server messages speak
// these names, never bare percents.
function betName(pct: number): string {
  return pct <= 0 ? "Out" : pct <= 25 ? "¼ in" : pct <= 50 ? "½ in" : "All in";
}
function betDeltaName(deltaPct: number): string {
  const d = Math.abs(Math.round(deltaPct));
  return d >= 100 ? "all" : d >= 75 ? "¾" : d >= 50 ? "½" : "¼";
}

// Move one side's BTC exposure to targetPct of buying power at the
// given live price. Mutates the in-memory duel row's portfolio fields
// (the caller persists them) and records the trade row. Returns the
// duel coins moved (0 when already at the target).
async function applyExposureTrade(
  ctx: Ctx,
  d: DuelRow,
  side: "you" | "opponent",
  targetPct: number,
  price: number,
  kind: "sealed_open" | "buy" | "sell",
): Promise<number> {
  const db = ctx.db<typeof schema>();
  const power = d.buyingPower || DUEL_BUYING_POWER;
  const cash = side === "you" ? d.yourCash : d.oppCash;
  const btc = side === "you" ? d.yourBtc : d.oppBtc;
  const targetValue = (clampN(targetPct, 0, 100) / 100) * power;
  const currentValue = btc * price;
  let coins = 0;
  let qty = 0;
  let tradeKind: "sealed_open" | "buy" | "sell" = kind;
  if (targetValue > currentValue + 0.01) {
    coins = Math.min(targetValue - currentValue, cash);
    if (coins <= 0.01) return 0;
    qty = coins / price;
    if (kind !== "sealed_open") tradeKind = "buy";
    if (side === "you") {
      d.yourCash = cash - coins;
      d.yourBtc = btc + qty;
    } else {
      d.oppCash = cash - coins;
      d.oppBtc = btc + qty;
    }
  } else if (currentValue > targetValue + 0.01) {
    coins = Math.min(currentValue - targetValue, currentValue);
    qty = coins / price;
    if (kind !== "sealed_open") tradeKind = "sell";
    if (side === "you") {
      d.yourCash = cash + coins;
      d.yourBtc = Math.max(0, btc - qty);
    } else {
      d.oppCash = cash + coins;
      d.oppBtc = Math.max(0, btc - qty);
    }
  } else {
    return 0;
  }
  await db.insert(schema.duelTrades).values({
    duelId: d.id,
    side,
    kind: tradeKind,
    coins: Math.round(coins * 100) / 100,
    qty: round8(qty),
    price,
    qualifying: isQualifyingTrade(coins, power, tradeKind) ? 1 : 0,
  });
  return coins;
}

async function persistDuelPortfolio(ctx: Ctx, d: DuelRow): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.duels)
    .set({
      phase: d.phase,
      yourCash: d.yourCash,
      yourBtc: d.yourBtc,
      oppCash: d.oppCash,
      oppBtc: d.oppBtc,
      botMovesDone: d.botMovesDone,
      yourPickPct: d.yourPickPct,
      oppPickPct: d.oppPickPct,
      pickRevealedAt: d.pickRevealedAt,
      openingPrice: d.openingPrice,
      sprintStartedAt: d.sprintStartedAt,
      sprintEndsAt: d.sprintEndsAt,
    })
    .where(eq(schema.duels.id, d.id));
}

async function recordDuelTick(
  ctx: Ctx,
  d: DuelRow,
  price: number,
  force = false,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  if (!force) {
    const ticks = await db
      .select()
      .from(schema.duelTicks)
      .where(eq(schema.duelTicks.duelId, d.id))
      .orderBy(desc(schema.duelTicks.id))
      .limit(1);
    const last = ticks[0];
    // Final bell: from the 2:50 order lock the room polls every
    // second and ticks sample at that rate, so the final-10s
    // settlement average is built from ~1 tick/sec of real prices.
    const inFinalStretch =
      d.sprintEndsAt != null &&
      Date.now() >= d.sprintEndsAt.getTime() - (SPRINT_SECONDS - ORDER_LOCK_SEC) * 1000;
    const minGapMs = inFinalStretch ? 900 : 1800;
    if (last && Date.now() - last.createdAt.getTime() < minGapMs) return;
  }
  await db.insert(schema.duelTicks).values({
    duelId: d.id,
    price,
    yourEquity: d.yourCash + d.yourBtc * price,
    oppEquity: d.oppCash + d.oppBtc * price,
  });
}

// Advance a sprint duel to "now": flip the sealed picks when the
// clock hits zero (both fill at the same live price; the 3 minutes
// start at the fill), execute any due bot moves at the live price,
// and sample a tick for the sprint line. When Coinbase is
// unreachable nothing advances and price comes back null — the duel
// waits rather than filling at an invented price.
async function tickDuel(
  ctx: Ctx,
  d: DuelRow,
): Promise<{ duel: DuelRow; price: number | null; changed: boolean }> {
  if (d.phase !== "sealed" && d.phase !== "live") {
    return { duel: d, price: null, changed: false };
  }
  const now = Date.now();
  if (d.phase === "sealed" && d.sealedEndsAt && now < d.sealedEndsAt.getTime()) {
    const price = await fetchBtcSpotPrice();
    return { duel: d, price, changed: false };
  }
  const price = await fetchBtcSpotPrice();
  if (price == null) return { duel: d, price: null, changed: false };
  let changed = false;
  if (d.phase === "sealed") {
    // Reveal: no pick = 0%. Both fills use this one price.
    const yourPct = d.yourPickPct ?? 0;
    const oppPct = d.oppPickPct ?? 0;
    d.yourPickPct = yourPct;
    d.oppPickPct = oppPct;
    d.pickRevealedAt = new Date(now);
    d.openingPrice = price;
    d.phase = "live";
    // Cards flip + shared fill price land first; the 3-minute clock
    // starts REVEAL_PAUSE_MS later (duelTrade refuses until then).
    d.sprintStartedAt = new Date(now + REVEAL_PAUSE_MS);
    d.sprintEndsAt = new Date(now + REVEAL_PAUSE_MS + SPRINT_SECONDS * 1000);
    await applyExposureTrade(ctx, d, "you", yourPct, price, "sealed_open");
    await applyExposureTrade(ctx, d, "opponent", oppPct, price, "sealed_open");
    await persistDuelPortfolio(ctx, d);
    await recordDuelTick(ctx, d, price, true);
    changed = true;
  }
  if (d.phase === "live" && d.sprintStartedAt && now >= d.sprintStartedAt.getTime()) {
    const startMs = d.sprintStartedAt.getTime();
    const moveOffsets = botMoveOffsetsSec(d.opponent);
    while (
      d.botMovesDone < moveOffsets.length &&
      now >= startMs + (moveOffsets[d.botMovesDone] ?? 0) * 1000
    ) {
      const power = d.buyingPower || DUEL_BUYING_POWER;
      const currentExposurePct = ((d.oppBtc * price) / power) * 100;
      const priceMovePct =
        d.openingPrice && d.openingPrice > 0
          ? ((price - d.openingPrice) / d.openingPrice) * 100
          : 0;
      const target = botTargetPct({
        opponent: d.opponent,
        moveIndex: d.botMovesDone,
        priceMovePct,
        currentExposurePct,
        seed: botSeed(d.id, d.opponent),
      });
      await applyExposureTrade(ctx, d, "opponent", target, price, "buy");
      d.botMovesDone += 1;
      changed = true;
    }
    if (changed) await persistDuelPortfolio(ctx, d);
    await recordDuelTick(ctx, d, price);
  }
  return { duel: d, price, changed };
}

type SprintSideScore = {
  equity: number;
  returnPct: number;
  points: number;
  exposurePct: number;
  // Taps = sealed pick above Out (its trade row) + exposure changes.
  // Feeds the activity badge and the never-tapped forfeit only.
  taps: number;
  tapped: boolean;
  parts: ReturnType<typeof scoreParts>["parts"];
  baseTotal: number;
};

// Live/final score build-up for both sides at a given price, from
// the stored duel portfolios, duel trades, and tick record.
function sprintScores(
  d: DuelRow,
  trades: DuelTradeRow[],
  ticks: DuelTickRow[],
  price: number,
): { you: SprintSideScore; opp: SprintSideScore } {
  const power = d.buyingPower || DUEL_BUYING_POWER;
  const side = (
    cash: number,
    btc: number,
    sideKey: "you" | "opponent",
    equities: number[],
  ): SprintSideScore => {
    const equity = cash + btc * price;
    const returnPct = ((equity - power) / power) * 100;
    const points = pointsFromReturnPct(returnPct);
    const sideTrades = trades.filter((t) => t.side === sideKey);
    const taps = sideTrades.length;
    const tapped = sideTapped({
      pickPct: sideKey === "you" ? d.yourPickPct : d.oppPickPct,
      exposureChanges: sideTrades.filter((t) => t.kind !== "sealed_open").length,
    });
    const { parts, total } = scoreParts({
      points,
      riskRaw: riskRawFromEquities([...equities, equity], power),
      consistencyRaw: consistencyRawFromEquities(equities, power),
      taps,
      winner: false,
    });
    return {
      equity,
      returnPct,
      points,
      exposurePct: ((btc * price) / power) * 100,
      taps,
      tapped,
      parts,
      baseTotal: total,
    };
  };
  return {
    you: side(d.yourCash, d.yourBtc, "you", ticks.map((t) => t.yourEquity)),
    opp: side(d.oppCash, d.oppBtc, "opponent", ticks.map((t) => t.oppEquity)),
  };
}

async function loadDuelTradesTicks(
  ctx: Ctx,
  duelId: number,
): Promise<{ trades: DuelTradeRow[]; ticks: DuelTickRow[] }> {
  const db = ctx.db<typeof schema>();
  const [trades, ticks] = await Promise.all([
    db
      .select()
      .from(schema.duelTrades)
      .where(eq(schema.duelTrades.duelId, duelId))
      .orderBy(asc(schema.duelTrades.id)),
    db
      .select()
      .from(schema.duelTicks)
      .where(eq(schema.duelTicks.duelId, duelId))
      .orderBy(asc(schema.duelTicks.id)),
  ]);
  return { trades, ticks };
}

function tickPoints(ticks: DuelTickRow[]): DuelTickPoint[] {
  return ticks.map((t) => ({
    tMs: t.createdAt.getTime(),
    price: t.price,
    yourEquity: t.yourEquity,
    oppEquity: t.oppEquity,
  }));
}

// The 2:30 holdings snapshot, derived exactly from the stored record:
// each side's BTC quantity from its duel trades at or before the
// snapshot mark, priced at the sampled tick nearest the mark. Null
// before the mark, and null if no tick landed near it (the UI says
// the snapshot was missed rather than inventing holdings).
function duelSnapshot(
  d: DuelRow,
  trades: DuelTradeRow[],
  ticks: DuelTickRow[],
  nowMs: number,
): { yourExposurePct: number; oppExposurePct: number; price: number } | null {
  if (!d.sprintStartedAt) return null;
  const markMs = d.sprintStartedAt.getTime() + SNAPSHOT_SEC * 1000;
  const done = d.status === "completed" || d.status === "void";
  if (!done && nowMs < markMs) return null;
  let best: DuelTickRow | null = null;
  for (const t of ticks) {
    const dt = Math.abs(t.createdAt.getTime() - markMs);
    if (dt > 8000) continue;
    if (!best || dt < Math.abs(best.createdAt.getTime() - markMs)) best = t;
  }
  if (!best) return null;
  const power = d.buyingPower || DUEL_BUYING_POWER;
  const qtyAt = (side: "you" | "opponent") =>
    trades
      .filter((t) => t.side === side && t.createdAt.getTime() <= markMs)
      .reduce(
        (s, t) => s + (t.kind === "sell" ? -t.qty : t.qty),
        0,
      );
  const exposure = (side: "you" | "opponent") =>
    clampN(((Math.max(0, qtyAt(side)) * best.price) / power) * 100, 0, 100);
  return {
    yourExposurePct: exposure("you"),
    oppExposurePct: exposure("opponent"),
    price: best.price,
  };
}

// ---------- duel game review (Battle, finished duels) ----------
// Read-only lap-by-lap review of a finished duel, derived entirely
// from the stored record: the sampled tick equities at each 30s lap
// mark (the same nearest-tick-within-6s rule computeLaps awards lap
// dots by), the duel trades for each side's exposure at the mark,
// and the stamped final points at the bell. Points are carried in
// integer tenths end to end, so the six lap deltas sum EXACTLY to
// the final points gap at the precision the game displays. Lap 6
// is the bell itself: the stamped final points (or, on score-era
// duels settled before points were stamped, the stored portfolios
// valued at the stored settlement price — the same math). A duel
// with no sprint record, or a lap mark no tick landed near, has no
// lap data and says so plainly — snapshots are never reconstructed.
// Nothing here writes: no tickDuel advance, no escrow, no coins.
const duelReviewLapSchema = z.object({
  lap: z.number(),
  mark_sec: z.number(),
  your_points: z.number(),
  opp_points: z.number(),
  gap: z.number(),
  delta: z.number(),
  btc_price: z.number(),
  btc_move_pct: z.number(),
  your_exposure_pct: z.number(),
  opp_exposure_pct: z.number(),
});
const duelReviewSideSchema = z.object({
  equity: z.number(), points: z.number(), return_pct: z.number(),
  exposure_pct: z.number(), taps: z.number(), tapped: z.boolean(), base_total: z.number(),
  parts: z.array(z.object({ key: z.string(), label: z.string(), raw: z.number(), weight: z.number(), contribution: z.number() })),
});
const duelReviewOppSideSchema = z.object({
  equity: z.number(), points: z.number(), return_pct: z.number(),
  exposure_pct: z.number().nullable(), taps: z.number(), tapped: z.boolean(), base_total: z.number(),
  parts: z.array(z.object({ key: z.string(), label: z.string(), raw: z.number(), weight: z.number(), contribution: z.number() })),
});
const duelReviewTradeSchema = z.object({
  id: z.number(), kind: z.string(), coins: z.number(), qty: z.number(),
  price: z.number(), created_at: z.string(),
});
// The sprint payload the shipped turning-point replay chart reads,
// mirrored from getDuelSprint's finished-duel shape so the review
// sheet reuses that exact chart — but loaded read-only here.
const duelReviewSprintSchema = z.object({
  price: z.number().nullable(),
  server_now: z.string(),
  phase: z.string(),
  status: z.string(),
  sealed_ends_at: z.string().nullable(),
  sprint_started_at: z.string().nullable(),
  sprint_ends_at: z.string().nullable(),
  your_pick_pct: z.number().nullable(),
  opp_pick_pct: z.number().nullable(),
  opening_price: z.number().nullable(),
  buying_power: z.number(),
  orders_locked: z.boolean(),
  laps: z.object({
    winners: z.array(z.string().nullable()),
    your_laps: z.number(),
    opp_laps: z.number(),
  }),
  snapshot: z.object({
    your_exposure_pct: z.number(),
    opp_exposure_pct: z.number(),
    price: z.number(),
  }).nullable(),
  settlement_price: z.number().nullable(),
  settlement_tick_count: z.number().nullable(),
  you: duelReviewSideSchema.nullable(),
  opp: duelReviewOppSideSchema.nullable(),
  ticks: z.array(z.object({ t: z.string(), price: z.number(), your_equity: z.number(), opp_equity: z.number() })),
  your_trades: z.array(duelReviewTradeSchema),
  opp_trades: z.array(duelReviewTradeSchema),
  opp_moves: z.array(z.object({
    id: z.number(),
    kind: z.string().nullable(),
    coins: z.number().nullable(),
    price: z.number(),
    created_at: z.string(),
    reveal_at: z.string(),
  })),
});
const duelReviewResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  has_lap_data: z.boolean(),
  duel_id: z.number(),
  opponent: z.string(),
  status: z.string(),
  winner: z.string().nullable(),
  kind: z.string(),
  game_number: z.number(),
  your_points: z.number().nullable(),
  opp_points: z.number().nullable(),
  final_gap: z.number().nullable(),
  best_lap: z.object({ lap: z.number(), delta: z.number() }).nullable(),
  costliest_lap: z.object({ lap: z.number(), delta: z.number() }).nullable(),
  laps: z.array(duelReviewLapSchema),
  sprint: duelReviewSprintSchema.nullable(),
});
type DuelReviewResponse = z.infer<typeof duelReviewResponse>;

// ---------- ghost race (Battle, practice vs your best duel) ----------
// Read-only: the ghost is the player's own best finished duel that
// has a stored lap record — highest final your_points first, ties
// to the most recent. Its real 30s lap points (the exact splits
// Duel Review shows, from loadDuelReview) are the splits to beat.
// No finished duel with lap data = no ghost, said plainly; a ghost
// is never simulated. Nothing here writes.
const ghostRaceResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  ghost: z
    .object({
      duel_id: z.number(),
      opponent: z.string(),
      kind: z.string(),
      game_number: z.number(),
      your_points: z.number(),
      opp_points: z.number().nullable(),
      winner: z.string().nullable(),
      completed_at: z.string().nullable(),
      laps: z.array(
        z.object({
          lap: z.number(),
          mark_sec: z.number(),
          your_points: z.number(),
        }),
      ),
    })
    .nullable(),
});
type GhostRaceResponse = z.infer<typeof ghostRaceResponse>;

async function loadGhostRace(ctx: Ctx): Promise<GhostRaceResponse> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.duels)
    .where(eq(schema.duels.status, "completed"))
    .orderBy(desc(schema.duels.yourPoints), desc(schema.duels.id));
  for (const d of rows) {
    if (d.yourPoints == null) continue;
    const review = await loadDuelReview(ctx, d.id);
    if (!review.has_lap_data || review.laps.length === 0) continue;
    return {
      ok: true,
      message: "Ghost loaded from your best finished duel with a lap record.",
      ghost: {
        duel_id: d.id,
        opponent: d.opponent,
        kind: d.kind,
        game_number: d.gameNumber,
        your_points: review.your_points ?? d.yourPoints,
        opp_points: review.opp_points,
        winner: d.winner ?? null,
        completed_at: d.completedAt ? d.completedAt.toISOString() : null,
        laps: review.laps.map((l) => ({
          lap: l.lap,
          mark_sec: l.mark_sec,
          your_points: l.your_points,
        })),
      },
    };
  }
  return {
    ok: true,
    message:
      "No ghost yet — finish a duel with a lap record and your best one becomes the ghost to race.",
    ghost: null,
  };
}

async function loadDuelReview(ctx: Ctx, duelId: number): Promise<DuelReviewResponse> {
  const empty: DuelReviewResponse = {
    ok: true,
    message: "",
    has_lap_data: false,
    duel_id: duelId,
    opponent: "",
    status: "void",
    winner: null,
    kind: "standard",
    game_number: 1,
    your_points: null,
    opp_points: null,
    final_gap: null,
    best_lap: null,
    costliest_lap: null,
    laps: [],
    sprint: null,
  };
  const d = await loadDuel(ctx, duelId);
  if (!d) return { ...empty, ok: false, message: "Duel not found." };
  const base: DuelReviewResponse = {
    ...empty,
    opponent: d.opponent,
    status: d.status,
    winner: d.winner ?? null,
    kind: d.kind,
    game_number: d.gameNumber,
  };
  if (d.status !== "completed" && d.status !== "void") {
    return { ...base, ok: false, message: "This duel isn't finished yet — the review opens after the bell." };
  }
  // No sprint record (legacy duel, cancelled room): no lap data.
  if (!d.sprintStartedAt || d.openingPrice == null) return base;
  const { trades, ticks } = await loadDuelTradesTicks(ctx, d.id);
  const lastTick = ticks[ticks.length - 1];
  const finalPrice = d.settlementPrice ?? lastTick?.price ?? null;
  if (finalPrice == null || ticks.length < 2) return base;
  const power = d.buyingPower || DUEL_BUYING_POWER;
  const startMs = d.sprintStartedAt.getTime();
  // Integer tenths of a point everywhere, so deltas telescope
  // exactly onto the final gap.
  const tenths = (pts: number) => Math.round(pts * 10);
  const pointsTenthsFromEquity = (equity: number) =>
    tenths(((equity - power) / power) * 10000);
  const stamped = d.yourPoints != null && d.oppPoints != null;
  if (!stamped && d.settlementPrice == null) return base;
  const finalYourT = stamped
    ? tenths(d.yourPoints as number)
    : pointsTenthsFromEquity(d.yourCash + d.yourBtc * finalPrice);
  const finalOppT = stamped
    ? tenths(d.oppPoints as number)
    : pointsTenthsFromEquity(d.oppCash + d.oppBtc * finalPrice);
  const qtyAt = (side: "you" | "opponent", markMs: number) =>
    trades
      .filter((t) => t.side === side && t.createdAt.getTime() <= markMs)
      .reduce((s, t) => s + (t.kind === "sell" ? -t.qty : t.qty), 0);
  const exposureAt = (side: "you" | "opponent", markMs: number, price: number) =>
    clampN(((Math.max(0, qtyAt(side, markMs)) * price) / power) * 100, 0, 100);

  const laps: z.infer<typeof duelReviewLapSchema>[] = [];
  let prevGapT = 0;
  let prevPrice = d.openingPrice;
  for (let lap = 1; lap < LAP_COUNT; lap++) {
    const markMs = startMs + lap * LAP_INTERVAL_SEC * 1000;
    // Same rule as the lap dots: nearest sampled tick within 6s of
    // the mark, or the snapshot does not exist.
    let best: DuelTickRow | null = null;
    for (const t of ticks) {
      const dt = Math.abs(t.createdAt.getTime() - markMs);
      if (dt > 6000) continue;
      if (!best || dt < Math.abs(best.createdAt.getTime() - markMs)) best = t;
    }
    if (!best) return base;
    const yourT = pointsTenthsFromEquity(best.yourEquity);
    const oppT = pointsTenthsFromEquity(best.oppEquity);
    const gapT = yourT - oppT;
    laps.push({
      lap,
      mark_sec: lap * LAP_INTERVAL_SEC,
      your_points: yourT / 10,
      opp_points: oppT / 10,
      gap: gapT / 10,
      delta: (gapT - prevGapT) / 10,
      btc_price: best.price,
      btc_move_pct: (best.price / prevPrice - 1) * 100,
      your_exposure_pct: exposureAt("you", markMs, best.price),
      opp_exposure_pct: exposureAt("opponent", markMs, best.price),
    });
    prevGapT = gapT;
    prevPrice = best.price;
  }
  // Lap 6 is the bell: stamped final points at the settlement
  // price (the final-10s average), closing exposures from the
  // stored portfolios.
  const finalGapT = finalYourT - finalOppT;
  laps.push({
    lap: LAP_COUNT,
    mark_sec: LAP_COUNT * LAP_INTERVAL_SEC,
    your_points: finalYourT / 10,
    opp_points: finalOppT / 10,
    gap: finalGapT / 10,
    delta: (finalGapT - prevGapT) / 10,
    btc_price: finalPrice,
    btc_move_pct: (finalPrice / prevPrice - 1) * 100,
    your_exposure_pct: clampN(((d.yourBtc * finalPrice) / power) * 100, 0, 100),
    opp_exposure_pct: clampN(((d.oppBtc * finalPrice) / power) * 100, 0, 100),
  });
  let bestLap = laps[0] as z.infer<typeof duelReviewLapSchema>;
  let costliestLap = laps[0] as z.infer<typeof duelReviewLapSchema>;
  for (const l of laps) {
    if (l.delta > bestLap.delta) bestLap = l;
    if (l.delta < costliestLap.delta) costliestLap = l;
  }
  const scores = sprintScores(d, trades, ticks, finalPrice);
  const lapDots = computeLaps(tickPoints(ticks), startMs, startMs + SPRINT_SECONDS * 1000);
  const snap = duelSnapshot(d, trades, ticks, Date.now());
  const mapTrade = (t: DuelTradeRow) => ({
    id: t.id, kind: t.kind, coins: t.coins, qty: t.qty, price: t.price,
    created_at: t.createdAt.toISOString(),
  });
  return {
    ...base,
    message: "Lap record loaded from the stored duel record.",
    has_lap_data: true,
    your_points: finalYourT / 10,
    opp_points: finalOppT / 10,
    final_gap: finalGapT / 10,
    best_lap: { lap: bestLap.lap, delta: bestLap.delta },
    costliest_lap: { lap: costliestLap.lap, delta: costliestLap.delta },
    laps,
    sprint: {
      price: finalPrice,
      server_now: new Date().toISOString(),
      phase: d.phase,
      status: d.status,
      sealed_ends_at: d.sealedEndsAt ? d.sealedEndsAt.toISOString() : null,
      sprint_started_at: d.sprintStartedAt.toISOString(),
      sprint_ends_at: d.sprintEndsAt ? d.sprintEndsAt.toISOString() : null,
      your_pick_pct: d.yourPickPct ?? null,
      opp_pick_pct: d.pickRevealedAt ? (d.oppPickPct ?? null) : null,
      opening_price: d.openingPrice,
      buying_power: power,
      orders_locked: false,
      laps: {
        winners: lapDots.winners,
        your_laps: lapDots.yourLaps,
        opp_laps: lapDots.oppLaps,
      },
      snapshot: snap
        ? {
            your_exposure_pct: snap.yourExposurePct,
            opp_exposure_pct: snap.oppExposurePct,
            price: snap.price,
          }
        : null,
      settlement_price: d.settlementPrice ?? null,
      settlement_tick_count: d.settlementTickCount ?? null,
      you: {
        equity: scores.you.equity, points: scores.you.points,
        return_pct: scores.you.returnPct, exposure_pct: scores.you.exposurePct,
        taps: scores.you.taps, tapped: scores.you.tapped, base_total: scores.you.baseTotal,
        parts: scores.you.parts,
      },
      opp: {
        equity: scores.opp.equity, points: scores.opp.points,
        return_pct: scores.opp.returnPct, exposure_pct: scores.opp.exposurePct,
        taps: scores.opp.taps, tapped: scores.opp.tapped, base_total: scores.opp.baseTotal,
        parts: scores.opp.parts,
      },
      ticks: ticks.map((t) => ({
        t: t.createdAt.toISOString(), price: t.price,
        your_equity: t.yourEquity, opp_equity: t.oppEquity,
      })),
      your_trades: trades.filter((t) => t.side === "you").map(mapTrade),
      opp_trades: trades.filter((t) => t.side === "opponent").map(mapTrade),
      opp_moves: trades
        .filter((t) => t.side === "opponent" && t.kind !== "sealed_open")
        .map((t) => ({
          id: t.id,
          kind: t.kind,
          coins: t.coins,
          price: t.price,
          created_at: t.createdAt.toISOString(),
          reveal_at: new Date(t.createdAt.getTime() + RIVAL_REVEAL_DELAY_SEC * 1000).toISOString(),
        })),
    },
  };
}

// ---------- series review (Battle, finished best-of-3) ----------
// Read-only aggregate over a DECIDED run-it-back series (title
// series included), built entirely from the stored per-game lap
// records loadDuelReview already derives: series score, each
// completed game's score and winner, the combined lap deltas of
// the games WITH lap data (integer tenths, so they reconcile
// exactly to the summed points gap of those games), the series
// turning point (the single largest lap swing by magnitude, named
// by game + lap), and the best/costliest lap across the series in
// neutral words. A completed game with no stored lap record is
// listed with its score, named as having no lap data, and excluded
// from every lap figure — the exclusion is returned, never silent.
// A series with no lap data at all returns scores only. Gauntlet
// rounds are bracket duels, never a series. Nothing here writes:
// no tickDuel advance, no escrow, no coins.
const seriesReviewLapRefSchema = z.object({
  duel_id: z.number(),
  game_number: z.number(),
  lap: z.number(),
  delta: z.number(),
});
const seriesReviewResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  opponent: z.string(),
  kind: z.string(),
  your_wins: z.number(),
  opp_wins: z.number(),
  series_winner: z.string().nullable(),
  games: z.array(
    z.object({
      duel_id: z.number(),
      game_number: z.number(),
      winner: z.string().nullable(),
      your_points: z.number().nullable(),
      opp_points: z.number().nullable(),
      your_score: z.number().nullable(),
      opp_score: z.number().nullable(),
      completed_at: z.string().nullable(),
      has_lap_data: z.boolean(),
      lap_deltas: z.array(z.number()),
      final_gap: z.number().nullable(),
    }),
  ),
  lap_game_numbers: z.array(z.number()),
  missing_lap_game_numbers: z.array(z.number()),
  combined_lap_delta: z.number().nullable(),
  summed_gap: z.number().nullable(),
  summed_your_points: z.number().nullable(),
  summed_opp_points: z.number().nullable(),
  turning_point: seriesReviewLapRefSchema.nullable(),
  best_lap: seriesReviewLapRefSchema.nullable(),
  costliest_lap: seriesReviewLapRefSchema.nullable(),
});
type SeriesReviewResponse = z.infer<typeof seriesReviewResponse>;

async function loadSeriesReview(ctx: Ctx, duelId: number): Promise<SeriesReviewResponse> {
  const empty: SeriesReviewResponse = {
    ok: true,
    message: "",
    opponent: "",
    kind: "standard",
    your_wins: 0,
    opp_wins: 0,
    series_winner: null,
    games: [],
    lap_game_numbers: [],
    missing_lap_game_numbers: [],
    combined_lap_delta: null,
    summed_gap: null,
    summed_your_points: null,
    summed_opp_points: null,
    turning_point: null,
    best_lap: null,
    costliest_lap: null,
  };
  const d = await loadDuel(ctx, duelId);
  if (!d) return { ...empty, ok: false, message: "Duel not found." };
  const base: SeriesReviewResponse = { ...empty, opponent: d.opponent, kind: d.kind };
  if (d.kind === "gauntlet") {
    return { ...base, ok: false, message: "Gauntlet rounds are single bracket duels — the bracket is the series, so there is no series review." };
  }
  if (!d.seriesId) {
    return { ...base, ok: false, message: "This duel isn't part of a best-of-3 series, so there is no series review." };
  }
  const db = ctx.db<typeof schema>();
  const seriesGames = await db
    .select()
    .from(schema.duels)
    .where(eq(schema.duels.seriesId, d.seriesId));
  const state = seriesState(seriesGames);
  const completed = seriesGames
    .filter((g) => g.status === "completed")
    .sort((a, b) => a.gameNumber - b.gameNumber || a.id - b.id);
  const scored: SeriesReviewResponse = {
    ...base,
    your_wins: state.yourWins,
    opp_wins: state.oppWins,
    series_winner: state.seriesWinner,
  };
  if (!state.decided) {
    return { ...scored, ok: false, message: "This series isn't finished yet — the Series Review opens when a side takes 2 games." };
  }
  const games: SeriesReviewResponse["games"] = [];
  const lapGameNumbers: number[] = [];
  const missingLapGameNumbers: number[] = [];
  // Integer tenths end to end, so the combined lap deltas sum
  // EXACTLY to the summed points gap of the lap-data games.
  let combinedDeltaT = 0;
  let summedGapT = 0;
  let summedYourT = 0;
  let summedOppT = 0;
  let turningPoint: SeriesReviewResponse["turning_point"] = null;
  let bestLap: SeriesReviewResponse["best_lap"] = null;
  let costliestLap: SeriesReviewResponse["costliest_lap"] = null;
  for (const g of completed) {
    const review = await loadDuelReview(ctx, g.id);
    const hasLapData = review.has_lap_data;
    games.push({
      duel_id: g.id,
      game_number: g.gameNumber,
      winner: g.winner ?? null,
      your_points: review.your_points ?? g.yourPoints ?? null,
      opp_points: review.opp_points ?? g.oppPoints ?? null,
      your_score: g.yourScore ?? null,
      opp_score: g.oppScore ?? null,
      completed_at: g.completedAt ? g.completedAt.toISOString() : null,
      has_lap_data: hasLapData,
      lap_deltas: hasLapData ? review.laps.map((l) => l.delta) : [],
      final_gap: hasLapData ? review.final_gap : null,
    });
    if (!hasLapData) {
      missingLapGameNumbers.push(g.gameNumber);
      continue;
    }
    lapGameNumbers.push(g.gameNumber);
    summedGapT += Math.round((review.final_gap ?? 0) * 10);
    summedYourT += Math.round((review.your_points ?? 0) * 10);
    summedOppT += Math.round((review.opp_points ?? 0) * 10);
    for (const l of review.laps) {
      combinedDeltaT += Math.round(l.delta * 10);
      const ref = { duel_id: g.id, game_number: g.gameNumber, lap: l.lap, delta: l.delta };
      // Ties keep the earliest game + lap.
      if (!turningPoint || Math.abs(l.delta) > Math.abs(turningPoint.delta)) turningPoint = ref;
      if (!bestLap || l.delta > bestLap.delta) bestLap = ref;
      if (!costliestLap || l.delta < costliestLap.delta) costliestLap = ref;
    }
  }
  const hasLapData = lapGameNumbers.length > 0;
  return {
    ...scored,
    message: hasLapData
      ? "Series record loaded from the stored duel record."
      : "No lap data for this series — scores only.",
    games,
    lap_game_numbers: lapGameNumbers,
    missing_lap_game_numbers: missingLapGameNumbers,
    combined_lap_delta: hasLapData ? combinedDeltaT / 10 : null,
    summed_gap: hasLapData ? summedGapT / 10 : null,
    summed_your_points: hasLapData ? summedYourT / 10 : null,
    summed_opp_points: hasLapData ? summedOppT / 10 : null,
    turning_point: turningPoint,
    best_lap: bestLap,
    costliest_lap: costliestLap,
  };
}

// Shared creation guards: 5 duels/hour and 3 games per opponent per
// 24h (series games count, void games don't). Returns the refusal
// message, or null when creation may proceed.
function duelCreationRefusal(
  allDuels: DuelRow[],
  opponent: string,
  nowMs: number,
  opts?: { skipOpponentCap?: boolean },
): string | null {
  const createdLastHour = allDuels.filter(
    (d) => nowMs - d.createdAt.getTime() < 3600_000,
  ).length;
  if (createdLastHour >= MAX_DUELS_PER_HOUR) {
    return "Rate limit: 5 duels per hour max (blueprint anti-abuse). Your existing duels are untouched — try again in a bit.";
  }
  if (!opts?.skipOpponentCap && opponentCapReached(opponentGamesLast24h(allDuels, opponent, nowMs))) {
    return `You've played ${opponent} 3 times in the last 24 hours — that's the per-opponent cap (a full best-of-3 series). Pick another rival, or run it back tomorrow. No coins moved.`;
  }
  return null;
}


// --- Stage 3: bank, bounty, streaks, rivalry -----------------------
// All derived from the stored duel record. A bot's daily bank is its
// NET loss to the player this Detroit day: standard wins cost it the
// wager (plus a bounty it carried), losses to it refill the bank,
// comeback wins cost it 25. Creation refuses a stake whose worst
// case would push net loss past 500, so the cap can never be crossed
// by settlement — and an emptied bank rests the bot until tomorrow.
function completedDuels(all: DuelRow[]): DuelRow[] {
  return all
    .filter((d) => d.status === "completed" && d.winner != null)
    .sort((a, b) => a.id - b.id);
}
function vsOpponent(all: DuelRow[], opponent: string): DuelRow[] {
  const key = opponent.trim().toLowerCase();
  return completedDuels(all).filter((d) => d.opponent.trim().toLowerCase() === key);
}
function recordRows(all: DuelRow[]): DuelRecordRow[] {
  return all.map((d) => ({
    opponent: d.opponent,
    status: d.status,
    winner: d.winner,
    wager: d.wager,
    kind: d.kind,
    bountyCoins: d.bountyCoins,
    bountyHolder: d.bountyHolder,
    completedDayKey: d.completedAt ? detroitDayKey(d.completedAt) : null,
  }));
}
function playerWinStreak(all: DuelRow[]): number {
  return winStreak(recordRows(all), "you");
}
function botWinStreakVs(all: DuelRow[], opponent: string): number {
  return winStreak(recordRows(all), "opponent", opponent);
}
function botBank(all: DuelRow[], opponent: string, dayKey: string) {
  return bankState(recordRows(all), opponent, dayKey);
}
function bountyPaidToday(all: DuelRow[], opponent: string, dayKey: string): boolean {
  return recordRows(all).some(
    (d) =>
      d.opponent.trim().toLowerCase() === opponent.trim().toLowerCase() &&
      (d.bountyCoins ?? 0) > 0 &&
      d.bountyHolder != null &&
      d.winner !== d.bountyHolder &&
      d.status === "completed" &&
      d.completedDayKey === dayKey,
  );
}
function bountyForNewDuel(all: DuelRow[], opponent: string, wager: number, dayKey: string) {
  return bountyDecision(recordRows(all), opponent, wager, dayKey);
}
function botWorstCaseLoss(
  wager: number,
  bounty: { holder: string; coins: number } | null,
): number {
  return wager + (bounty?.holder === "opponent" ? bounty.coins : 0) -
    (bounty?.holder === "you" ? bounty.coins : 0);
}
function comebackPaidWinsToday(all: DuelRow[], dayKey: string): number {
  return comebackPaidWinsOnDay(recordRows(all), dayKey);
}
const RIVAL_NAMES = ["Nova", "BearTrap", "KasKing", "SteadyEddie", "PixelPete", "HodlQueen"];
function duelMeta(all: DuelRow[], balance: number, wallets: BotWalletRow[] = []) {
  const dayKey = detroitDayKey(new Date());
  const titles = new Set<string>();
  for (const d of all) {
    for (const t of (d.earnedTitles ?? "").split(",")) if (t) titles.add(t);
    if (d.bankBroken === 1) titles.add("bank_breaker");
  }
  // Solved is a standing title: leading any rival by 3.
  const solvedVs: string[] = [];
  const rivals = RIVAL_NAMES.map((name) => {
    const meetings = vsOpponent(all, name);
    const wins = meetings.filter((d) => d.winner === "you").length;
    const losses = meetings.length - wins;
    const status = rivalryStatus(wins, losses);
    if (status === "solved") solvedVs.push(name);
    const bank = botBank(all, name, dayKey);
    const last = meetings[meetings.length - 1];
    const margin =
      last && last.yourPoints != null && last.oppPoints != null
        ? Math.round(Math.abs(last.yourPoints - last.oppPoints) * 10) / 10
        : last && last.yourScore != null && last.oppScore != null
          ? Math.round(Math.abs(last.yourScore - last.oppScore) * 10) / 10
          : null;
    const memory = !last
      ? "First meeting — no history yet."
      : last.winner === "you"
        ? `You beat ${name} last time${margin != null ? ` by ${margin} points` : ""}.`
        : `${name} beat you last time${margin != null ? ` by ${margin} points` : ""}.`;
    const botStreak = botWinStreakVs(all, name);
    return {
      name,
      style: botStyleFor(name).style,
      habit: botStyleFor(name).habit,
      bank_remaining: bank.remaining,
      bank_lost: bank.lost,
      bank_total: BOT_DAILY_BANK,
      resting: bank.resting,
      wins,
      losses,
      meetings: meetings.length,
      rivalry: status,
      memory,
      bot_streak: botStreak,
      bounty_on_bot: botStreak >= BOUNTY_MIN_STREAK && !bountyPaidToday(all, name, dayKey),
      stack: wallets.find((w) => w.name === name)?.stack ?? 0,
      seeded_stack: wallets.find((w) => w.name === name)?.seededStack ?? 0,
    };
  });
  if (solvedVs.length > 0) titles.add("solved");
  const paidWins = comebackPaidWinsToday(all, dayKey);
  return {
    rivals,
    player_streak: playerWinStreak(all),
    best_win_streak: bestWinStreak(recordRows(all), "you"),
    titles: [...titles],
    solved_vs: solvedVs,
    comeback: {
      eligible: balance < COMEBACK_WALLET_UNDER,
      paid_wins_today: paidWins,
      paid_wins_left: Math.max(0, COMEBACK_MAX_PAID_WINS_PER_DAY - paidWins),
      win_coins: COMEBACK_WIN_COINS,
    },
  };
}

// Stage 3 creation guards for a standard (wagered) duel: quarter
// rule, bot bank (resting / stake would cross the 500 daily cap).
// Returns the refusal, or the bounty this duel carries.
function standardCreationCheck(
  all: DuelRow[],
  opponent: string,
  wager: number,
  balance: number,
  botStack: number | null = null,
): { refusal: string } | { bounty: ReturnType<typeof bountyForNewDuel> } {
  if (!quarterRuleOk(balance, wager)) {
    return {
      refusal: `Quarter rule: a ${wager}-coin stake needs ${quarterRequirement(wager).toLocaleString()} coins in your wallet (stake at most 25% of your wallet) — you have ${balance.toLocaleString()} free. No coins moved.`,
    };
  }
  const dayKey = detroitDayKey(new Date());
  const bank = botBank(all, opponent, dayKey);
  if (bank.resting) {
    return {
      refusal: `${opponent}'s bank is broken — it has lost its 500 coins for today and rests until tomorrow. Pick another rival. No coins moved.`,
    };
  }
  const bounty = bountyForNewDuel(all, opponent, wager, dayKey);
  // Phase 1: the bot's real finite stack must cover the stake (plus a
  // bounty it carries). No top-ups — a short stack honestly cannot
  // take the room.
  if (botStack != null) {
    const botNeeds = wager + (bounty?.holder === "opponent" ? bounty.coins : 0);
    if (botStack < botNeeds) {
      return {
        refusal: `${opponent} (BOT) has ${botStack.toLocaleString()} coins in its stack — it cannot cover a ${wager}-coin stake${bounty?.holder === "opponent" ? ` plus its ${bounty.coins}-coin bounty` : ""}. Stake ${botStack.toLocaleString()} or less, or pick another rival. No coins moved.`,
      };
    }
  }
  const worst = botWorstCaseLoss(wager, bounty);
  if (worst > bank.remaining) {
    return {
      refusal: `${opponent} has ${bank.remaining} coins left in today's bank — a ${wager}-coin stake${bounty?.holder === "opponent" ? ` plus its ${bounty.coins}-coin bounty` : ""} could take ${worst}, past the 500-a-day cap. Stake ${bank.remaining} or less, or pick another rival. No coins moved.`,
    };
  }
  return { bounty };
}

// Put a duel into the sealed opening: bot escrow matched, identical
// buying power both sides, the bot's secret pick generated now from
// its style + seed (never from the player's pick), 10s sealed clock
// (plus the VS-intro grace the client plays over the transition).
async function beginSealedOpening(ctx: Ctx, d: DuelRow): Promise<DuelRow | null> {
  const db = ctx.db<typeof schema>();
  const escrowed = await recordBotEscrow(ctx, d);
  if (!escrowed) return null; // bot stack cannot cover the stake
  const now = Date.now();
  const patch = {
    status: "active" as const,
    phase: "sealed" as const,
    buyingPower: DUEL_BUYING_POWER,
    yourCash: DUEL_BUYING_POWER,
    yourBtc: 0,
    oppCash: DUEL_BUYING_POWER,
    oppBtc: 0,
    botMovesDone: 0,
    yourPickPct: null,
    oppPickPct: botPickPct(d.opponent, botSeed(d.id, d.opponent)),
    pickRevealedAt: null,
    openingPrice: null,
    sprintStartedAt: null,
    sprintEndsAt: null,
    settlementPrice: null,
    settlementTickCount: null,
    acceptedAt: new Date(now),
    acceptDeadlineAt: new Date(now + 30_000),
    sealedEndsAt: new Date(now + (SEALED_SECONDS + 1.2) * 1000),
  };
  await db.update(schema.duels).set(patch).where(eq(schema.duels.id, d.id));
  return { ...d, ...patch, opponentEscrow: d.wager };
}

// Write only the profile's cosmetic columns (ring color, card
// frame, nameplate style), creating the profile row first if the
// player somehow has none — the same upsert shape updateAvatar
// uses. Handle, market, onboarding, and every other column are
// left exactly as they were.
async function setProfileCosmetics(
  ctx: Ctx,
  patch: { ringColor?: string; cardFrame?: string; nameplateStyle?: string },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const existing = await db.select().from(schema.playerProfile);
  if (existing.length === 0) {
    await db.insert(schema.playerProfile).values({ id: 1, ...patch });
  } else {
    await db
      .update(schema.playerProfile)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(schema.playerProfile.id, 1));
  }
}

// Wear a catalog item: each kind writes its own cosmetic column.
async function applyCosmeticEquip(ctx: Ctx, item: CosmeticItem): Promise<void> {
  if (item.kind === "ring") {
    await setProfileCosmetics(ctx, { ringColor: item.equip });
  } else if (item.kind === "frame") {
    await setProfileCosmetics(ctx, { cardFrame: item.equip });
  } else {
    await setProfileCosmetics(ctx, { nameplateStyle: item.equip });
  }
}

// ---------- Saved Looks presets (Profile → Customize chip row) ----------
// Three named outfit presets (saved_looks slots 1..3): avatar + ring
// + card frame + nameplate stored as the same equip values the
// player card wears. A preset is only a reference to a combo — it
// can name a shop piece saved from a Try-On preview before that
// piece is owned, but referencing is not owning: ownership lives
// only in cosmetic_purchases, equipping a look applies owned/free
// pieces atomically in one profile write and skips unowned ones
// (named plainly in the reply), and no coin ever moves here.
// Nothing in duel/trade/scoring/collection code reads saved_looks.
type LookKind = "ring" | "frame" | "nameplate";
const LOOK_KIND_LABEL: Record<LookKind, string> = {
  ring: "ring",
  frame: "card frame",
  nameplate: "nameplate",
};

function lookPieceItem(kind: LookKind, equip: string): CosmeticItem | undefined {
  return COSMETIC_CATALOG.find((i) => i.kind === kind && i.equip === equip);
}

// A piece value names a real piece: a free ring / default frame or
// nameplate, or a shop catalog item of that kind.
function validLookPiece(kind: LookKind, equip: string): boolean {
  if (kind === "ring" && (RING_COLORS as readonly string[]).includes(equip)) {
    return true;
  }
  if (kind !== "ring" && equip === "default") return true;
  return lookPieceItem(kind, equip) != null;
}

// Owned = free piece, or a shop piece with a cosmetic_purchases row.
function lookPieceOwned(
  kind: LookKind,
  equip: string,
  ownedIds: Set<string>,
): boolean {
  if (kind === "ring" && (RING_COLORS as readonly string[]).includes(equip)) {
    return true;
  }
  if (kind !== "ring" && equip === "default") return true;
  const item = lookPieceItem(kind, equip);
  return item ? ownedIds.has(item.id) : false;
}

async function ownedCosmeticIds(ctx: Ctx): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.cosmeticPurchases);
  return new Set(rows.map((r) => r.itemId));
}

// The unowned shop pieces a combo references, named for plain copy.
function unownedLookPieces(
  combo: { ringColor: string; cardFrame: string; nameplateStyle: string },
  ownedIds: Set<string>,
): Array<{ kind: LookKind; name: string }> {
  const pieces: Array<{ kind: LookKind; equip: string }> = [
    { kind: "ring", equip: combo.ringColor },
    { kind: "frame", equip: combo.cardFrame },
    { kind: "nameplate", equip: combo.nameplateStyle },
  ];
  const out: Array<{ kind: LookKind; name: string }> = [];
  for (const p of pieces) {
    if (!lookPieceOwned(p.kind, p.equip, ownedIds)) {
      const item = lookPieceItem(p.kind, p.equip);
      if (item) out.push({ kind: p.kind, name: item.name });
    }
  }
  return out;
}

// ---------- Massive Upgrade Phase 1: bot wallets + title ledger ----------
// Server foundation for the two titles (FINAL v1 merge record,
// 2026-12-13). The six named rivals hold REAL finite coin stacks,
// seeded once at the published opening amounts. After seeding a stack
// moves ONLY through duel escrow/settlement — no top-ups in a season,
// so the Richest Crown can never be bought. The 500/day bot bank cap
// (derived, above) is a separate limit and stays exactly as-is.
//
// Where house coins come from (so bot stacks stay honest): the
// Comeback room's +25, quest/pick/quiz rewards, and the starter grant
// are paid by the league HOUSE, never debited from a bot stack. A
// bounty a bot carries IS the bot's money: it escrows out of its stack
// with the wager and pays the player only by leaving that stack. A
// bounty the player carries escrows from the player's wallet (as
// before) and credits the bot's stack when the bot collects it.
//
// Champion Belt: Nova opens as House Champion, 0 defenses, BOT-tagged
// everywhere. A title shot is earned with 3 straight wagered-duel wins
// against 2+ different rivals (Comeback/title games never count — the
// shot can't be farmed free) OR the #1 Power Ranking. The title fight
// is a free best-of-3 series vs the holder (run-it-back mechanics, no
// escrow either side). Winning transfers the belt and resets defenses
// to 0; every transfer is a permanent title_history row. While the
// player holds it, a defense is due 3 days after the title fight with
// 7 more days to play it, or the belt returns to the house (Nova) with
// a permanent history entry. Losing a title fight/defense transfers
// the belt to that bot and resets the shot streak (epoch move).
//
// Richest Crown: HodlQueen opens holding at 2,500. Crown value = free
// coins + open BTC position AT COST (never live-marked, so price ticks
// never flip it). Checked ONLY when a duel settles or a sale closes.
// Ties stay with the holder; strictly greater takes it (2,501 takes it
// from 2,500). Transfers are recorded permanently with amounts.

const BOT_OPENING_STACKS: Array<{ name: string; stack: number }> = [
  { name: "Nova", stack: 1800 },
  { name: "BearTrap", stack: 1200 },
  { name: "KasKing", stack: 1000 },
  { name: "SteadyEddie", stack: 800 },
  { name: "PixelPete", stack: 650 },
  { name: "HodlQueen", stack: 2500 },
];
const HOUSE_CHAMPION = "Nova";
const CROWN_OPENING_HOLDER = "HodlQueen";
const CROWN_OPENING_STACK = 2500;
const DEFENSE_DUE_DAYS = 3;
const DEFENSE_GRACE_DAYS = 7;

type BotWalletRow = typeof schema.botWallets.$inferSelect;
type TitleStateRow = typeof schema.titleState.$inferSelect;

function isLeagueRival(name: string): boolean {
  return BOT_OPENING_STACKS.some(
    (b) => b.name.toLowerCase() === name.trim().toLowerCase(),
  );
}
function canonicalRivalName(name: string): string {
  const hit = BOT_OPENING_STACKS.find(
    (b) => b.name.toLowerCase() === name.trim().toLowerCase(),
  );
  return hit?.name ?? name.trim();
}

// Seed bot wallets + title state exactly once. Idempotent: existing
// rows are never rewritten, so re-running (every read calls this)
// changes nothing, and the player's own rows are never touched.
async function ensureTitleFoundation(ctx: Ctx): Promise<{
  wallets: BotWalletRow[];
  title: TitleStateRow;
}> {
  const db = ctx.db<typeof schema>();
  let wallets = await db.select().from(schema.botWallets);
  for (const opening of BOT_OPENING_STACKS) {
    if (wallets.some((w) => w.name === opening.name)) continue;
    await db.insert(schema.botWallets).values({
      name: opening.name,
      style: botStyleFor(opening.name).style,
      stack: opening.stack,
      seededStack: opening.stack,
    });
    await db.insert(schema.botWalletTxns).values({
      botName: opening.name,
      duelId: null,
      type: "seed",
      amount: opening.stack,
      balanceAfter: opening.stack,
      label: `${opening.name} (BOT) opens the season with a ${opening.stack.toLocaleString()}-coin stack — finite, no top-ups`,
    });
  }
  wallets = await db.select().from(schema.botWallets);
  let titleRows = await db.select().from(schema.titleState);
  if (titleRows.length === 0) {
    const now = new Date();
    await db.insert(schema.titleState).values({
      id: 1,
      beltHolderKind: "bot",
      beltHolderName: HOUSE_CHAMPION,
      beltDefenses: 0,
      beltSince: now,
      crownHolderKind: "bot",
      crownHolderName: CROWN_OPENING_HOLDER,
      crownStack: CROWN_OPENING_STACK,
      crownSince: now,
    });
    await db.insert(schema.titleHistory).values([
      {
        title: "belt",
        event: "opened",
        fromKind: null,
        fromName: null,
        toKind: "bot",
        toName: HOUSE_CHAMPION,
        opponent: null,
        score: null,
        detail: `${HOUSE_CHAMPION} (BOT) opens as House Champion — a belt you take beats one you pick up. 0 defenses.`,
      },
      {
        title: "crown",
        event: "opened",
        fromKind: null,
        fromName: null,
        toKind: "bot",
        toName: CROWN_OPENING_HOLDER,
        opponent: null,
        score: null,
        amountFrom: null,
        amountTo: CROWN_OPENING_STACK,
        detail: `${CROWN_OPENING_HOLDER} (BOT) opens holding the Richest Crown at ${CROWN_OPENING_STACK.toLocaleString()} coins — ${(
          CROWN_OPENING_STACK + 1
        ).toLocaleString()} takes it.`,
      },
    ]);
    titleRows = await db.select().from(schema.titleState);
  }
  const title = titleRows[0];
  if (!title) throw new Error("Title state failed to seed.");
  return { wallets, title };
}

async function botStackOf(ctx: Ctx, name: string): Promise<number | null> {
  const { wallets } = await ensureTitleFoundation(ctx);
  const row = wallets.find(
    (w) => w.name.toLowerCase() === name.trim().toLowerCase(),
  );
  return row?.stack ?? null;
}

// Move coins into/out of a bot stack with a ledger row. Returns the
// new stack, or null when the bot is unknown or a debit would take
// the stack negative (stacks are finite — never invented).
async function moveBotStack(
  ctx: Ctx,
  name: string,
  delta: number,
  type: string,
  duelId: number | null,
  label: string,
): Promise<number | null> {
  const db = ctx.db<typeof schema>();
  const canonical = canonicalRivalName(name);
  const rows = await db
    .select()
    .from(schema.botWallets)
    .where(eq(schema.botWallets.name, canonical));
  const row = rows[0];
  if (!row) return null;
  const next = row.stack + delta;
  if (next < 0) return null;
  await db
    .update(schema.botWallets)
    .set({ stack: next, updatedAt: new Date() })
    .where(eq(schema.botWallets.name, canonical));
  await db.insert(schema.botWalletTxns).values({
    botName: canonical,
    duelId,
    type,
    amount: delta,
    balanceAfter: next,
    label,
  });
  return next;
}

// The player's crown stack: free coins + open BTC position at cost
// basis (qty × avg cost, rounded to whole coins). Never live-marked.
async function playerCrownStack(ctx: Ctx): Promise<{
  free: number;
  positionCost: number;
  stack: number;
  handle: string;
}> {
  const db = ctx.db<typeof schema>();
  const [walletRows, positionRows, profileRows] = await Promise.all([
    db.select().from(schema.wallet),
    db.select().from(schema.positions),
    db.select().from(schema.playerProfile),
  ]);
  const free = walletRows[0]?.balance ?? 0;
  const positionCost = Math.round(
    positionRows
      .filter((p) => p.symbol.toUpperCase() === "BTC" && p.qty > 0)
      .reduce((sum, p) => sum + p.qty * p.avgCost, 0),
  );
  return {
    free,
    positionCost,
    stack: free + positionCost,
    handle: profileRows[0]?.handle?.trim() || "You",
  };
}

// Crown check — runs ONLY when a duel settles or a sale closes (the
// callers are the settle path and the sell paths; reads never check).
// Strictly greater than the holder's current stack takes the crown;
// ties stay. Returns a plain-words note when the crown moved (or the
// holder's recorded stack refreshed), else null.
async function runCrownCheck(
  ctx: Ctx,
  trigger: "duel_settle" | "sale_close",
): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const { wallets, title } = await ensureTitleFoundation(ctx);
  const player = await playerCrownStack(ctx);
  type Seat = { kind: "you" | "bot"; name: string; stack: number };
  const seats: Seat[] = [
    { kind: "you", name: player.handle, stack: player.stack },
    ...wallets.map((w) => ({
      kind: "bot" as const,
      name: w.name,
      stack: w.stack,
    })),
  ];
  const holderSeat =
    seats.find(
      (s) =>
        s.kind === title.crownHolderKind &&
        (s.kind === "you" ||
          s.name.toLowerCase() === title.crownHolderName.toLowerCase()),
    ) ?? seats[0];
  if (!holderSeat) return null;
  const best = crownTransfer(seats, title.crownHolderKind, title.crownHolderName);
  if (best) {
    const now = new Date();
    await db
      .update(schema.titleState)
      .set({
        crownHolderKind: best.kind,
        crownHolderName: best.name,
        crownStack: best.stack,
        crownSince: now,
        updatedAt: now,
      })
      .where(eq(schema.titleState.id, 1));
    await db.insert(schema.titleHistory).values({
      title: "crown",
      event: "transferred",
      fromKind: holderSeat.kind,
      fromName: holderSeat.name,
      toKind: best.kind,
      toName: best.name,
      opponent: holderSeat.name,
      amountFrom: holderSeat.stack,
      amountTo: best.stack,
      detail: `${best.name}${best.kind === "bot" ? " (BOT)" : ""} takes the Richest Crown at ${best.stack.toLocaleString()} coins, past ${holderSeat.name}${holderSeat.kind === "bot" ? " (BOT)" : ""} at ${holderSeat.stack.toLocaleString()} — checked when ${trigger === "duel_settle" ? "a duel settled" : "a sale closed"}.`,
    });
    ctx.invalidateQueries();
    return best.kind === "you"
      ? `Richest Crown is yours — your stack of ${best.stack.toLocaleString()} coins passed ${holderSeat.name} (BOT) at ${holderSeat.stack.toLocaleString()}.`
      : `Richest Crown moves to ${best.name} (BOT) at ${best.stack.toLocaleString()} coins.`;
  }
  // No transfer: refresh the holder's recorded stack so the chase
  // meter always counts from the last checked figure.
  if (title.crownStack !== holderSeat.stack) {
    await db
      .update(schema.titleState)
      .set({ crownStack: holderSeat.stack, updatedAt: new Date() })
      .where(eq(schema.titleState.id, 1));
  }
  return null;
}

// Title-shot progress, derived from the duel record: trailing wins in
// completed WAGERED duels after the shot epoch (Comeback and title
// games never count, voids don't break the streak). Qualified at 3+
// straight wins against 2+ different rivals, or #1 Power Ranking.
function titleShotProgress(
  allDuels: DuelRow[],
  epochAfterDuelId: number,
  youMmr: number,
): {
  streak: number;
  rivalsBeaten: number;
  progress: number;
  qualified: boolean;
  qualifiedVia: string | null;
  powerRank: number | null;
  needsDifferentRival: boolean;
} {
  const { streak, rivalsBeaten } = shotStreak(allDuels, epochAfterDuelId);
  const rivals = { size: rivalsBeaten };
  const rankings = powerRankings(allDuels, youMmr);
  const yourRow = rankings.rows.find((r) => r.you);
  const powerRank = yourRow?.power_rank ?? null;
  const byStreak = streak >= 3 && rivals.size >= 2;
  const byPower = powerRank === 1;
  return {
    streak,
    rivalsBeaten: rivals.size,
    progress: Math.min(streak, 3),
    qualified: byStreak || byPower,
    qualifiedVia: byStreak ? "streak" : byPower ? "power_ranking" : null,
    powerRank,
    needsDifferentRival: streak >= 3 && rivals.size < 2,
  };
}

// Next defense challenger: the best bot the player has not yet beaten
// for the title, then by ranking (Power Rankings order among bots,
// MMR card order as the fallback). Bots the player already beat for
// the belt only come back once every other bot has had its shot.
async function nextChallenger(ctx: Ctx, allDuels: DuelRow[], youMmr: number): Promise<string> {
  const db = ctx.db<typeof schema>();
  const history = await db.select().from(schema.titleHistory);
  const beatenForTitle = new Set(
    history
      .filter(
        (h) =>
          h.title === "belt" &&
          h.toKind === "you" &&
          (h.event === "won" || h.event === "defended") &&
          h.opponent,
      )
      .map((h) => canonicalRivalName(h.opponent ?? "")),
  );
  const rankings = powerRankings(allDuels, youMmr);
  const rankedBots = rankings.rows
    .filter((r) => r.bot && r.power_rank != null)
    .sort((a, b) => (a.power_rank ?? 99) - (b.power_rank ?? 99))
    .map((r) => r.name);
  const mmrOrder = [...BOT_LEAGUE_CARDS]
    .sort((a, b) => b.mmr - a.mmr)
    .map((c) => c.name);
  const order = [...rankedBots, ...mmrOrder.filter((n) => !rankedBots.includes(n))];
  return order.find((n) => !beatenForTitle.has(n)) ?? order[0] ?? HOUSE_CHAMPION;
}

// If the player holds the belt and the defense deadline has passed
// with no defense series in progress, the belt returns to the house
// (Nova) with a permanent history entry. Lazy, like daily-pick
// settlement: checked on title reads and title-fight creation.
async function expireDefenseIfDue(ctx: Ctx): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const { title } = await ensureTitleFoundation(ctx);
  if (title.beltHolderKind !== "you" || !title.defenseDeadlineAt) return false;
  if (Date.now() <= title.defenseDeadlineAt.getTime()) return false;
  const allDuels = await db.select().from(schema.duels);
  // A defense series between games is still being played — the
  // belt never returns to the house mid-series.
  const defenseGames = allDuels.filter(
    (d) => d.kind === "title" && d.titleKind === "defense" && d.seriesId != null,
  );
  const latestDefense = [...defenseGames].sort((x, y) => y.id - x.id)[0];
  const defenseInProgress =
    latestDefense != null &&
    !seriesState(
      defenseGames.filter((d) => d.seriesId === latestDefense.seriesId),
    ).decided;
  if (defenseInProgress) return false;
  const player = await playerCrownStack(ctx);
  const now = new Date();
  // The shot epoch moves to the latest duel so the returning champion
  // re-earns the shot from scratch.
  const maxDuelId = allDuels.reduce((m, d) => Math.max(m, d.id), 0);
  await db
    .update(schema.titleState)
    .set({
      beltHolderKind: "bot",
      beltHolderName: HOUSE_CHAMPION,
      beltDefenses: 0,
      beltSince: now,
      defenseDueAt: null,
      defenseDeadlineAt: null,
      challengerName: null,
      shotResetAfterDuelId: Math.max(title.shotResetAfterDuelId, maxDuelId),
      updatedAt: now,
    })
    .where(eq(schema.titleState.id, 1));
  await db.insert(schema.titleHistory).values({
    title: "belt",
    event: "returned_to_house",
    fromKind: "you",
    fromName: player.handle,
    toKind: "bot",
    toName: HOUSE_CHAMPION,
    opponent: title.challengerName,
    score: null,
    detail: `Defense not played within ${DEFENSE_GRACE_DAYS} days of the due date — the Champion Belt returns to the house (${HOUSE_CHAMPION}, BOT). ${title.beltDefenses} defense${title.beltDefenses === 1 ? "" : "s"} on record.`,
  });
  ctx.invalidateQueries();
  return true;
}

// A title series just decided (called from settlement after the
// deciding game lands). Transfers/defends the belt, schedules the
// next defense, resets the shot epoch, and writes permanent history.
// Returns a plain-words note for the settlement message.
async function settleTitleSeries(
  ctx: Ctx,
  decidingDuel: DuelRow,
  seriesGames: DuelRow[],
): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const { title } = await ensureTitleFoundation(ctx);
  const state = seriesState(seriesGames);
  if (!state.decided || !state.seriesWinner) return null;
  const player = await playerCrownStack(ctx);
  const bot = canonicalRivalName(decidingDuel.opponent);
  const score = `${state.yourWins}–${state.oppWins}`;
  const now = new Date();
  const dueAt = new Date(now.getTime() + DEFENSE_DUE_DAYS * 24 * 3600_000);
  const deadlineAt = new Date(
    dueAt.getTime() + DEFENSE_GRACE_DAYS * 24 * 3600_000,
  );
  const allDuels = await db.select().from(schema.duels);
  const walletRows = await db.select().from(schema.wallet);
  const youMmr = walletRows[0]?.mmr ?? 1000;

  if (state.seriesWinner === "you" && decidingDuel.titleKind === "shot") {
    const challenger = await nextChallenger(ctx, allDuels, youMmr);
    await db
      .update(schema.titleState)
      .set({
        beltHolderKind: "you",
        beltHolderName: player.handle,
        beltDefenses: 0,
        beltSince: now,
        defenseDueAt: dueAt,
        defenseDeadlineAt: deadlineAt,
        challengerName: challenger,
        shotResetAfterDuelId: Math.max(
          title.shotResetAfterDuelId,
          decidingDuel.id,
        ),
        updatedAt: now,
      })
      .where(eq(schema.titleState.id, 1));
    await db.insert(schema.titleHistory).values({
      title: "belt",
      event: "won",
      fromKind: "bot",
      fromName: bot,
      toKind: "you",
      toName: player.handle,
      opponent: bot,
      score,
      detail: `${player.handle} took the Champion Belt from ${bot} (BOT), ${score} in the title fight. Defenses reset to 0; first defense due in ${DEFENSE_DUE_DAYS} days vs ${challenger} (BOT).`,
    });
    ctx.invalidateQueries();
    return `NEW CHAMPION — you took the belt from ${bot} (BOT), ${score}. First defense due in ${DEFENSE_DUE_DAYS} days vs ${challenger} (BOT).`;
  }
  if (state.seriesWinner === "you" && decidingDuel.titleKind === "defense") {
    const defenses = title.beltDefenses + 1;
    const challenger = await nextChallenger(ctx, allDuels, youMmr);
    await db
      .update(schema.titleState)
      .set({
        beltDefenses: defenses,
        defenseDueAt: dueAt,
        defenseDeadlineAt: deadlineAt,
        challengerName: challenger,
        updatedAt: now,
      })
      .where(eq(schema.titleState.id, 1));
    await db.insert(schema.titleHistory).values({
      title: "belt",
      event: "defended",
      fromKind: "you",
      fromName: player.handle,
      toKind: "you",
      toName: player.handle,
      opponent: bot,
      score,
      detail: `${player.handle} defended the Champion Belt vs ${bot} (BOT), ${score} — defense #${defenses}. Next defense due in ${DEFENSE_DUE_DAYS} days vs ${challenger} (BOT).`,
    });
    ctx.invalidateQueries();
    return `STILL CHAMPION — defense #${defenses} banked vs ${bot} (BOT), ${score}. Next defense due in ${DEFENSE_DUE_DAYS} days vs ${challenger} (BOT).`;
  }
  // The bot took the series: on a shot the holder keeps the belt; on a
  // defense the challenger takes it. Either way defenses reset to 0
  // for the bot holder and the player's shot streak resets.
  const wasDefense = decidingDuel.titleKind === "defense";
  await db
    .update(schema.titleState)
    .set({
      beltHolderKind: "bot",
      beltHolderName: bot,
      beltDefenses: 0,
      beltSince: wasDefense ? now : title.beltSince,
      defenseDueAt: null,
      defenseDeadlineAt: null,
      challengerName: null,
      shotResetAfterDuelId: Math.max(
        title.shotResetAfterDuelId,
        decidingDuel.id,
      ),
      updatedAt: now,
    })
    .where(eq(schema.titleState.id, 1));
  await db.insert(schema.titleHistory).values({
    title: "belt",
    event: wasDefense ? "lost" : "defended",
    fromKind: wasDefense ? "you" : "bot",
    fromName: wasDefense ? player.handle : bot,
    toKind: "bot",
    toName: bot,
    opponent: bot,
    score,
    detail: wasDefense
      ? `${bot} (BOT) took the Champion Belt from ${player.handle}, ${score} in the defense. Defenses reset to 0; the shot must be re-earned.`
      : `${bot} (BOT) defended the Champion Belt vs ${player.handle}, ${score} in the title fight. The shot streak resets — earn it again.`,
  });
  ctx.invalidateQueries();
  return wasDefense
    ? `${bot} (BOT) took the belt, ${score}. Respect — the shot resets; earn it again.`
    : `${bot} (BOT) keeps the belt, ${score}. Your shot streak resets — 3 straight wins vs 2+ rivals earns another.`;
}

// The titles read model for getState (after seeding + defense expiry).
async function titlesReadModel(
  ctx: Ctx,
  allDuels: DuelRow[],
  youMmr: number,
): Promise<StateResponse["titles"]> {
  const db = ctx.db<typeof schema>();
  await expireDefenseIfDue(ctx);
  const { title } = await ensureTitleFoundation(ctx);
  const player = await playerCrownStack(ctx);
  const shot = titleShotProgress(allDuels, title.shotResetAfterDuelId, youMmr);
  const history = await db
    .select()
    .from(schema.titleHistory)
    .orderBy(desc(schema.titleHistory.id))
    .limit(50);
  const holderStack = title.crownStack;
  const coinsToCrown =
    title.crownHolderKind === "you"
      ? 0
      : Math.max(0, holderStack + 1 - player.stack);
  return {
    belt: {
      holder_name:
        title.beltHolderKind === "you" ? player.handle : title.beltHolderName,
      holder_is_bot: title.beltHolderKind === "bot",
      holder_is_you: title.beltHolderKind === "you",
      defenses: title.beltDefenses,
      since: title.beltSince ? title.beltSince.toISOString() : null,
      defense_due_at: title.defenseDueAt
        ? title.defenseDueAt.toISOString()
        : null,
      defense_deadline_at: title.defenseDeadlineAt
        ? title.defenseDeadlineAt.toISOString()
        : null,
      challenger_name: title.challengerName,
      defense_overdue:
        title.beltHolderKind === "you" &&
        title.defenseDueAt != null &&
        Date.now() > title.defenseDueAt.getTime(),
    },
    shot: {
      streak: shot.streak,
      rivals_beaten: shot.rivalsBeaten,
      progress: shot.progress,
      qualified: shot.qualified && title.beltHolderKind === "bot",
      qualified_via: shot.qualifiedVia,
      power_rank: shot.powerRank,
      needs_different_rival: shot.needsDifferentRival,
    },
    crown: {
      holder_name:
        title.crownHolderKind === "you"
          ? player.handle
          : title.crownHolderName,
      holder_is_bot: title.crownHolderKind === "bot",
      holder_is_you: title.crownHolderKind === "you",
      holder_stack: holderStack,
      player_stack: player.stack,
      player_free_coins: player.free,
      player_position_cost: player.positionCost,
      coins_to_crown: coinsToCrown,
      check_pending:
        title.crownHolderKind === "bot" && player.stack > holderStack,
      since: title.crownSince ? title.crownSince.toISOString() : null,
    },
    history: history.map((h) => ({
      id: h.id,
      title: h.title,
      event: h.event,
      from_kind: h.fromKind,
      from_name: h.fromName,
      to_kind: h.toKind,
      to_name: h.toName,
      opponent: h.opponent,
      score: h.score,
      amount_from: h.amountFrom,
      amount_to: h.amountTo,
      detail: h.detail,
      created_at: h.createdAt.toISOString(),
    })),
  };
}

async function loadState(ctx: Ctx): Promise<StateResponse> {
  const db = ctx.db<typeof schema>();
  // Phase 1 foundation: seed bot wallets/titles once (idempotent,
  // never touches the player's rows), expire an unplayed defense.
  const foundation = await ensureTitleFoundation(ctx);
  await expireDefenseIfDue(ctx);
  let walletRows = await db.select().from(schema.wallet);
  if (walletRows.length === 0) {
    await db.insert(schema.wallet).values({ id: 1, balance: 0, mmr: 1000 });
    walletRows = await db.select().from(schema.wallet);
  }
  const w = walletRows[0] ?? { balance: 0, mmr: 1000 };

  const profileRows = await db.select().from(schema.playerProfile);
  const prof = profileRows[0];

  const ownedCosmetics = await db
    .select()
    .from(schema.cosmeticPurchases)
    .orderBy(asc(schema.cosmeticPurchases.id));

  const setClaims = await db
    .select()
    .from(schema.cosmeticSetClaims)
    .orderBy(asc(schema.cosmeticSetClaims.id));

  const savedLooks = await db
    .select()
    .from(schema.savedLooks)
    .orderBy(asc(schema.savedLooks.slot));

  const allDuelsForMeta = await db.select().from(schema.duels);
  const [txns, positions, trades, duels, signals, milestones] =
    await Promise.all([
      db
        .select()
        .from(schema.walletTxns)
        .orderBy(desc(schema.walletTxns.id))
        .limit(50),
      db.select().from(schema.positions).orderBy(asc(schema.positions.symbol)),
      db
        .select()
        .from(schema.trades)
        .orderBy(desc(schema.trades.id))
        .limit(100),
      db.select().from(schema.duels).orderBy(desc(schema.duels.id)).limit(50),
      db
        .select()
        .from(schema.signals)
        .orderBy(desc(schema.signals.id))
        .limit(50),
      db
        .select()
        .from(schema.milestones)
        .orderBy(asc(schema.milestones.sort)),
    ]);

  return {
    server_now: new Date().toISOString(),
    profile: prof
      ? {
          handle: prof.handle,
          home_market: prof.homeMarket,
          avatar_id: prof.avatarId,
          ring_color: prof.ringColor,
          card_frame: prof.cardFrame,
          nameplate_style: prof.nameplateStyle,
          owned_cosmetics: ownedCosmetics.map((c) => c.itemId),
          level_cosmetics: ownedCosmetics
            .filter((c) => c.price === 0)
            .map((c) => c.itemId),
          claimed_cosmetic_sets: setClaims.map((c) => c.setId),
          saved_looks: savedLooks.map((l) => ({
            slot: l.slot,
            name: l.name,
            avatar_id: l.avatarId,
            ring_color: l.ringColor,
            card_frame: l.cardFrame,
            nameplate_style: l.nameplateStyle,
          })),
          indicator_settings: parseIndicatorSettings(prof.indicatorSettings),
          onboarded: prof.onboardedAt != null,
          coach_duel_state: prof.coachDuelState ?? "pending",
          bot_reactions_muted: prof.botReactionsMuted === 1,
        }
      : null,
    wallet: { balance: w.balance, mmr: w.mmr },
    walletTxns: txns.map((t) => ({
      id: t.id,
      type: t.type,
      amount: t.amount,
      label: t.label,
      created_at: t.createdAt.toISOString(),
    })),
    positions: positions.map((p) => ({
      id: p.id,
      symbol: p.symbol,
      qty: p.qty,
      avg_cost: p.avgCost,
      current_price: p.currentPrice,
      source: p.source,
      updated_at: p.updatedAt.toISOString(),
    })),
    trades: trades.map((t) => ({
      id: t.id,
      symbol: t.symbol,
      side: t.side,
      qty: t.qty,
      price: t.price,
      note: t.note,
      created_at: t.createdAt.toISOString(),
    })),
    duels: duels.map((d) => ({
      id: d.id,
      opponent: d.opponent,
      wager: d.wager,
      duration_label: d.durationLabel,
      status: d.status,
      opponent_escrow: d.opponentEscrow ?? 0,
      opponent_escrow_at: d.opponentEscrowAt
        ? d.opponentEscrowAt.toISOString()
        : null,
      winner: d.winner ?? null,
      your_score: d.yourScore ?? null,
      opp_score: d.oppScore ?? null,
      your_points: d.yourPoints ?? null,
      opp_points: d.oppPoints ?? null,
      series_id: d.seriesId ?? null,
      game_number: d.gameNumber ?? 1,
      phase: d.phase ?? "legacy",
      buying_power: d.buyingPower ?? DUEL_BUYING_POWER,
      sealed_ends_at: d.sealedEndsAt ? d.sealedEndsAt.toISOString() : null,
      sprint_started_at: d.sprintStartedAt ? d.sprintStartedAt.toISOString() : null,
      sprint_ends_at: d.sprintEndsAt ? d.sprintEndsAt.toISOString() : null,
      your_pick_pct: d.yourPickPct ?? null,
      opp_pick_pct: d.pickRevealedAt ? (d.oppPickPct ?? null) : null,
      opening_price: d.openingPrice ?? null,
      your_cash: d.yourCash ?? DUEL_BUYING_POWER,
      your_btc: d.yourBtc ?? 0,
      opp_cash: d.oppCash ?? DUEL_BUYING_POWER,
      opp_btc: d.oppBtc ?? 0,
      result_reason: d.resultReason ?? null,
      settlement_price: d.settlementPrice ?? null,
      settlement_tick_count: d.settlementTickCount ?? null,
      kind: d.kind ?? "standard",
      title_kind: d.titleKind ?? null,
      bounty_coins: d.bountyCoins ?? 0,
      bounty_holder: d.bountyHolder ?? null,
      xp_bonus: d.xpBonus ?? 0,
      earned_titles: d.earnedTitles ?? "",
      bank_broken: d.bankBroken === 1,
      payout_coins: d.payoutCoins ?? null,
      created_at: d.createdAt.toISOString(),
      completed_at: d.completedAt ? d.completedAt.toISOString() : null,
    })),
    signals: signals.map((s) => ({
      id: s.id,
      symbol: s.symbol,
      signal: s.signal,
      confidence: s.confidence,
      note: s.note,
      source: s.source,
      created_at: s.createdAt.toISOString(),
    })),
    milestones: milestones.map((m) => ({
      id: m.id,
      week: m.week,
      label: m.label,
      detail: m.detail,
      done: m.done === 1,
      status: m.status,
      status_note: m.statusNote,
    })),
    duel_meta: duelMeta(allDuelsForMeta, w.balance, foundation.wallets),
    titles: await titlesReadModel(ctx, allDuelsForMeta, w.mmr),
  };
}

// --- Daily quests + streak ---------------------------------------
// Retention layer (Stacked / Duolingo pattern), Home tab only.
// Everything here derives from the real record — the trades table,
// the duels table, and the wallet ledger — bucketed by calendar day
// in the player's timezone (America/Detroit, per his standing
// dashboard preference). Nothing is client-computed or hand-waved:
// the server picks today's quests, counts today's progress, pays
// rewards into the wallet ledger, and owns the streak math.

// Detroit calendar-day key (YYYY-MM-DD) for an instant. Assembled
// from format parts so the result never depends on a locale's
// default date ordering.
const DETROIT_DAY_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Detroit",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
function detroitDayKey(d: Date): string {
  const parts = DETROIT_DAY_PARTS.formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

// Calendar arithmetic on day keys (keys are plain calendar dates,
// so UTC date math on the key itself is exact).
function addDaysKey(key: string, delta: number): string {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

// The Monday of the week containing a day key — streak freezes are
// budgeted one per week, and the week that matters is the missed
// day's own week.
function weekStartKey(key: string): string {
  const dow = new Date(`${key}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDaysKey(key, -((dow + 6) % 7));
}

// --- Daily BTC Direction Pick helpers (Home) ----------------------
// The pick is for one Detroit calendar day: up = BTC's real price
// at the day's CLOSING midnight (Detroit) is above its price at the
// day's OPENING midnight; down = below; exactly equal = flat (a
// miss for either call — the house pays only a correct direction).
// Both prices come from real Coinbase hourly candles: Detroit
// midnights always fall on an exact UTC hour (the zone's offset is
// a whole number of hours), so the price at a midnight is the OPEN
// of the hourly candle that starts at that instant.

const DETROIT_HOUR_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Detroit",
  hour: "2-digit",
  hourCycle: "h23",
});

// The current hour (0–23) in Detroit — the pick window closes at
// hour 12 (noon Detroit).
function detroitHourNow(now: Date): number {
  const parts = DETROIT_HOUR_PARTS.formatToParts(now);
  const raw = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  return Number.isFinite(raw) ? raw % 24 : 0;
}

// The UTC instant (epoch ms) of a Detroit wall-clock time on a day
// key. Solved iteratively: guess, read the guess back in Detroit,
// correct by the difference — converges in two passes across DST
// edges because the offset only ever moves by one hour.
function detroitWallToUtcMs(
  dayKey: string,
  hour: number,
  minute: number,
): number {
  const [y = 1970, m = 1, d = 1] = dayKey.split("-").map(Number);
  const targetLocalAsUtc = Date.UTC(y, m - 1, d, hour, minute, 0);
  let utc = targetLocalAsUtc;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Detroit",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  for (let i = 0; i < 3; i++) {
    const parts = fmt.formatToParts(new Date(utc));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
    const localAsUtc = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour") % 24,
      get("minute"),
      get("second"),
    );
    const next = targetLocalAsUtc - (localAsUtc - utc);
    if (next === utc) break;
    utc = next;
  }
  return utc;
}

// The real BTC/USD price at an exact-hour UTC instant: the open of
// the Coinbase hourly candle starting at that instant. Returns null
// when Coinbase can't be reached or the candle isn't there —
// callers leave the pick unsettled rather than invent a price.
async function fetchBtcPriceAtHour(
  hourStartSec: number,
): Promise<number | null> {
  const startIso = new Date((hourStartSec - 3600) * 1000).toISOString();
  const endIso = new Date((hourStartSec + 2 * 3600) * 1000).toISOString();
  const candles = await fetchBtcCandlesWindow(startIso, endIso);
  if (!candles) return null;
  const exact = candles.find((c) => c.t === hourStartSec);
  if (exact) return exact.open;
  // The window's nearest candle within the same hour is still the
  // real price at that hour boundary's neighbourhood — but only
  // accept one that starts within the hour, never a stale fill-in.
  const near = candles.find(
    (c) => c.t > hourStartSec - 3600 && c.t < hourStartSec + 3600,
  );
  return near ? near.open : null;
}

const DAILY_PICK_REWARD = 10;

type DailyPickRow = typeof schema.dailyPicks.$inferSelect;

// Settle every pick whose day has fully closed (now is past the
// pick day's closing midnight Detroit) and hasn't settled yet.
// Each settlement re-reads BOTH boundary prices from real Coinbase
// hourly candles — never a stored spot, never an intraday price —
// then CLAIMS the row first: one conditional update stamps the
// result and settled_at only where settled_at IS still NULL, and
// only the call whose claim actually landed (the update returned
// the row) may pay. Concurrent loads (desktop + phone opening the
// game together) therefore settle exactly once: the loser claims
// nothing, pays nothing, writes no ledger row, and its caller
// simply re-reads the settled state the winner stamped. On a
// correct call the winner pays exactly DAILY_PICK_REWARD coins
// through the wallet ledger (atomic balance increment + ledger
// row in one batch). A miss writes no ledger row and debits
// nothing. When Coinbase is unreachable the pick simply stays
// unsettled and a later read retries. Returns how many picks this
// call claimed and settled.
async function settleDueDailyPicks(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.dailyPicks)
    .orderBy(asc(schema.dailyPicks.id));
  const nowMs = Date.now();
  let settled = 0;
  for (const row of rows) {
    if (row.settledAt != null) continue;
    const closeMs = detroitWallToUtcMs(addDaysKey(row.dayKey, 1), 0, 0);
    if (nowMs < closeMs) continue;
    const openMs = detroitWallToUtcMs(row.dayKey, 0, 0);
    const reference =
      row.referencePrice ??
      (await fetchBtcPriceAtHour(Math.floor(openMs / 1000)));
    if (reference == null) continue;
    const settlementPrice = await fetchBtcPriceAtHour(
      Math.floor(closeMs / 1000),
    );
    if (settlementPrice == null) continue;
    const outcome: "up" | "down" | "flat" =
      settlementPrice > reference
        ? "up"
        : settlementPrice < reference
          ? "down"
          : "flat";
    const correct = outcome === row.pick ? 1 : 0;
    const reward = correct === 1 ? DAILY_PICK_REWARD : 0;
    // Claim first, pay second. The conditional update is the
    // exactly-once gate: it stamps the result only while
    // settled_at is still NULL, so under concurrent loads exactly
    // one call gets the row back and every other call gets
    // nothing back and must not pay.
    const claimed = await db
      .update(schema.dailyPicks)
      .set({
        referencePrice: reference,
        settlementPrice,
        outcome,
        correct,
        reward,
        settledAt: new Date(),
      })
      .where(
        and(
          eq(schema.dailyPicks.id, row.id),
          isNull(schema.dailyPicks.settledAt),
        ),
      )
      .returning({ id: schema.dailyPicks.id });
    if (claimed.length === 0) continue;
    settled++;
    if (reward > 0) {
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (w) {
        // Atomic increment (never a read-modify-write of a stale
        // balance) and its ledger row land together or not at all.
        await db.batch([
          db
            .update(schema.wallet)
            .set({ balance: sql`${schema.wallet.balance} + ${reward}` })
            .where(eq(schema.wallet.id, w.id)),
          db.insert(schema.walletTxns).values({
            type: "daily_pick",
            amount: reward,
            label: `Daily pick settled — you called ${row.pick.toUpperCase()} for ${row.dayKey} and BTC went ${outcome} ($${reference.toLocaleString("en-US", { maximumFractionDigits: 2 })} → $${settlementPrice.toLocaleString("en-US", { maximumFractionDigits: 2 })}) · +${reward} coins`,
          }),
        ]);
      }
    }
  }
  if (settled > 0) ctx.invalidateQueries();
  return settled;
}

const dailyPickRowSchema = z.object({
  day_key: z.string(),
  pick: z.enum(["up", "down"]),
  picked_at: z.string(),
  reference_price: z.number().nullable(),
  settlement_price: z.number().nullable(),
  outcome: z.enum(["up", "down", "flat"]).nullable(),
  correct: z.boolean().nullable(),
  reward: z.number(),
  settled: z.boolean(),
});

function dailyPickToApi(row: DailyPickRow) {
  return {
    day_key: row.dayKey,
    pick: row.pick,
    picked_at: row.pickedAt.toISOString(),
    reference_price: row.referencePrice ?? null,
    settlement_price: row.settlementPrice ?? null,
    outcome: row.outcome ?? null,
    correct: row.correct == null ? null : row.correct === 1,
    reward: row.reward,
    settled: row.settledAt != null,
  };
}

const dailyPickResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  today_key: z.string(),
  detroit_hour: z.number(),
  can_pick: z.boolean(),
  today: dailyPickRowSchema.nullable(),
  history: z.array(dailyPickRowSchema),
});

type DailyPickResponse = z.infer<typeof dailyPickResponse>;

// ---------- Setup of the Day (Home) ----------
// ONE computed BTC/USD trade idea per Detroit day, derived entirely
// server-side from real Coinbase hourly candles and the player's
// LIVE indicator settings — the same Wilder RSI / SMA-seeded EMA
// math the Pattern Hunter reveal and the Trade chart run, so the
// cited readings are exactly what the player's own chart setup
// shows. The candle set is fixed for the day: the hourly candles
// that closed BEFORE today's Detroit midnight (the last 240 of
// them), so the setup is generated once per day, is stable all day,
// and a settings change re-derives the readings from the same
// candles with the new periods. Nothing about a past day is ever
// computed or returned — yesterday's setup is gone. The action is
// read-only: it writes no wallet, position, order, or ledger row,
// and copying the levels to the chart is a client-side act that
// also writes nothing.
//
// Published derivation (mirrored in the sheet's method footer):
// - Bias: RSI(≤30) oversold → long; RSI(≥70) overbought → short;
//   otherwise follow the trend — long when the midnight close sits
//   at/above the player's EMA, short below it. An RSI extreme
//   AGAINST the EMA trend is labelled counter-trend in the headline.
// - Support / resistance: the nearest 5-candle-neighbourhood swing
//   low / high on each side of the midnight close over the last 48
//   candles (the chart read's own swing rule), falling back to the
//   48-candle low / high.
// - Entry zone: from the midnight close toward the swing level on
//   the trade side, at most half an ATR(14) deep.
// - Stop: just beyond that swing level, plus a quarter-ATR buffer
//   (never inside the zone — falls back to half an ATR past the
//   zone's far edge).
// - Target: the swing level on the other side; if price closed
//   past every swing there, the 240-candle extreme; failing that a
//   measured 2R extension. Risk / reward are quoted from the
//   zone's midpoint, honestly, whatever they come out as.

const SETUP_CANDLE_COUNT = 240; // hourly candles ending at today's Detroit midnight
const SETUP_ATR_PERIOD = 14;

const setupUsd = (v: number): string =>
  `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type DailySetupComputed = {
  bias: "long" | "short";
  headline: string;
  reasoning: string;
  entry_low: number;
  entry_high: number;
  entry_mid: number;
  stop: number;
  target: number;
  risk_pct: number;
  reward_pct: number;
  rr: number;
  last_price: number;
  last_candle_t: number;
  rsi: number | null;
  rsi_period: number;
  rsi_zone: "oversold" | "overbought" | "mid-range";
  ema: number | null;
  ema_period: number;
  price_vs_ema_pct: number | null;
  atr: number;
  support: number;
  resistance: number;
  candle_count: number;
};

function computeDailySetup(
  candles: PatternCandle[],
  settings: IndicatorSettings,
): DailySetupComputed | null {
  if (candles.length < 60) return null;
  const closes = candles.map((c) => c.close);
  const lastCandle = candles[candles.length - 1]!;
  const last = lastCandle.close;
  const rsi = rsiAtPoint(closes, settings.rsiPeriod);
  const ema = emaAtPoint(closes, settings.emaPeriod);

  // Wilder ATR over the fetched candles (true ranges smoothed the
  // same way rsiAtPoint smooths gains/losses).
  let atr: number | null = null;
  if (candles.length > SETUP_ATR_PERIOD) {
    const trs: number[] = [];
    for (let i = 1; i < candles.length; i++) {
      const c = candles[i]!;
      const p = candles[i - 1]!;
      trs.push(
        Math.max(
          c.high - c.low,
          Math.abs(c.high - p.close),
          Math.abs(c.low - p.close),
        ),
      );
    }
    let a =
      trs.slice(0, SETUP_ATR_PERIOD).reduce((s, v) => s + v, 0) /
      SETUP_ATR_PERIOD;
    for (let i = SETUP_ATR_PERIOD; i < trs.length; i++) {
      a = (a * (SETUP_ATR_PERIOD - 1) + trs[i]!) / SETUP_ATR_PERIOD;
    }
    atr = a;
  }
  if (atr == null || !(atr > 0)) return null;

  // Swings over the last 48 candles — the chart read's rule.
  const win = candles.slice(-48);
  const swingHighs: number[] = [];
  const swingLows: number[] = [];
  for (let i = 2; i < win.length - 2; i++) {
    const c = win[i]!;
    const w = win.slice(i - 2, i + 3);
    if (w.every((x) => c.high >= x.high)) swingHighs.push(c.high);
    if (w.every((x) => c.low <= x.low)) swingLows.push(c.low);
  }
  const windowHigh = Math.max(...win.map((c) => c.high));
  const windowLow = Math.min(...win.map((c) => c.low));
  const allHigh = Math.max(...candles.map((c) => c.high));
  const allLow = Math.min(...candles.map((c) => c.low));
  const above = swingHighs.filter((h) => h > last * 1.0005);
  const below = swingLows.filter((l) => l < last * 0.9995);
  const resistance = above.length > 0 ? Math.min(...above) : windowHigh;
  const support = below.length > 0 ? Math.max(...below) : windowLow;

  const rsiZone: DailySetupComputed["rsi_zone"] =
    rsi == null ? "mid-range" : rsi <= 30 ? "oversold" : rsi >= 70 ? "overbought" : "mid-range";
  // Trend side: price vs the player's EMA; with too few candles for
  // the EMA (a 200-period EMA on a short feed), the 24-hour close
  // comparison stands in and the reasoning says so via the fallback.
  const dayAgoClose = closes[Math.max(0, closes.length - 25)]!;
  const aboveTrend = ema != null ? last >= ema : last >= dayAgoClose;
  const bias: "long" | "short" =
    rsiZone === "oversold"
      ? "long"
      : rsiZone === "overbought"
        ? "short"
        : aboveTrend
          ? "long"
          : "short";
  const counterTrend =
    (bias === "long" && !aboveTrend) || (bias === "short" && aboveTrend);

  const r2 = (v: number) => Math.round(v * 100) / 100;
  let entryLow: number;
  let entryHigh: number;
  let stop: number;
  let target: number;
  if (bias === "long") {
    entryHigh = last;
    entryLow =
      support < last ? Math.max(last - 0.5 * atr, support) : last - 0.5 * atr;
    stop = support - 0.25 * atr;
    if (stop >= entryLow) stop = entryLow - 0.5 * atr;
    const mid = (entryLow + entryHigh) / 2;
    target =
      resistance > mid ? resistance : allHigh > mid ? allHigh : mid + 2 * (mid - stop);
  } else {
    entryLow = last;
    entryHigh =
      resistance > last
        ? Math.min(last + 0.5 * atr, resistance)
        : last + 0.5 * atr;
    stop = resistance + 0.25 * atr;
    if (stop <= entryHigh) stop = entryHigh + 0.5 * atr;
    const mid = (entryLow + entryHigh) / 2;
    target =
      support < mid ? support : allLow < mid ? allLow : mid - 2 * (stop - mid);
  }
  entryLow = r2(entryLow);
  entryHigh = r2(entryHigh);
  stop = r2(stop);
  target = r2(target);
  const entryMid = r2((entryLow + entryHigh) / 2);
  const risk = Math.abs(entryMid - stop);
  const reward = Math.abs(target - entryMid);
  const riskPct = entryMid > 0 ? (risk / entryMid) * 100 : 0;
  const rewardPct = entryMid > 0 ? (reward / entryMid) * 100 : 0;

  const rsiTxt = rsi != null ? rsi.toFixed(1) : "—";
  const emaTxt = ema != null ? setupUsd(ema) : "not enough candles";
  let headline: string;
  let reasoning: string;
  if (bias === "long" && rsiZone === "oversold" && !counterTrend) {
    headline = "Long — pullback in an uptrend";
    reasoning = `Price closed the night holding above your EMA(${settings.emaPeriod}) at ${emaTxt}, and RSI(${settings.rsiPeriod}) cooled to ${rsiTxt} — oversold — so today's idea is a long pullback: buy the zone, stop under the swing low, target the swing high.`;
  } else if (bias === "long" && rsiZone === "oversold") {
    headline = "Long — oversold bounce, against the trend";
    reasoning = `RSI(${settings.rsiPeriod}) reads ${rsiTxt} — oversold — even though price closed below your EMA(${settings.emaPeriod}) at ${emaTxt}, so today's idea is a counter-trend long bounce: buy the zone, stop under the swing low, target the swing high — and size it like the bounce it is, not a trend trade.`;
  } else if (bias === "long") {
    headline = "Long — with the uptrend";
    reasoning = `Price closed the night above your EMA(${settings.emaPeriod}) at ${emaTxt} with RSI(${settings.rsiPeriod}) at ${rsiTxt} — mid-range, no extreme to fade — so today's idea is a trend long: buy the zone, stop under the swing low, target the swing high.`;
  } else if (rsiZone === "overbought" && !counterTrend) {
    headline = "Short — rollover in a downtrend";
    reasoning = `Price closed the night below your EMA(${settings.emaPeriod}) at ${emaTxt}, and RSI(${settings.rsiPeriod}) pushed to ${rsiTxt} — overbought — so today's idea is a short rollover: sell the zone, stop over the swing high, target the swing low.`;
  } else if (rsiZone === "overbought") {
    headline = "Short — overbought fade, against the trend";
    reasoning = `RSI(${settings.rsiPeriod}) reads ${rsiTxt} — overbought — even though price closed above your EMA(${settings.emaPeriod}) at ${emaTxt}, so today's idea is a counter-trend short fade: sell the zone, stop over the swing high, target the swing low — and size it like the fade it is, not a trend trade.`;
  } else {
    headline = "Short — with the downtrend";
    reasoning = `Price closed the night below your EMA(${settings.emaPeriod}) at ${emaTxt} with RSI(${settings.rsiPeriod}) at ${rsiTxt} — mid-range, no extreme to fade — so today's idea is a trend short: sell the zone, stop over the swing high, target the swing low.`;
  }

  return {
    bias,
    headline,
    reasoning,
    entry_low: entryLow,
    entry_high: entryHigh,
    entry_mid: entryMid,
    stop,
    target,
    risk_pct: Math.round(riskPct * 100) / 100,
    reward_pct: Math.round(rewardPct * 100) / 100,
    rr: risk > 0 ? Math.round((reward / risk) * 100) / 100 : 0,
    last_price: r2(last),
    last_candle_t: lastCandle.t,
    rsi: rsi != null ? Math.round(rsi * 10) / 10 : null,
    rsi_period: settings.rsiPeriod,
    rsi_zone: rsiZone,
    ema: ema != null ? r2(ema) : null,
    ema_period: settings.emaPeriod,
    price_vs_ema_pct:
      ema != null && ema > 0
        ? Math.round(((last - ema) / ema) * 10000) / 100
        : null,
    atr: r2(atr),
    support: r2(support),
    resistance: r2(resistance),
    candle_count: candles.length,
  };
}

const dailySetupResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  day_key: z.string(),
  setup: z
    .object({
      bias: z.enum(["long", "short"]),
      headline: z.string(),
      reasoning: z.string(),
      entry_low: z.number(),
      entry_high: z.number(),
      entry_mid: z.number(),
      stop: z.number(),
      target: z.number(),
      risk_pct: z.number(),
      reward_pct: z.number(),
      rr: z.number(),
      last_price: z.number(),
      last_candle_t: z.number(),
      rsi: z.number().nullable(),
      rsi_period: z.number(),
      rsi_zone: z.enum(["oversold", "overbought", "mid-range"]),
      ema: z.number().nullable(),
      ema_period: z.number(),
      price_vs_ema_pct: z.number().nullable(),
      atr: z.number(),
      support: z.number(),
      resistance: z.number(),
      candle_count: z.number(),
    })
    .nullable(),
});

type DailySetupResponse = z.infer<typeof dailySetupResponse>;

// ---------- Trade Journal — realized P&L scorecard (Trade) ----------
// Read-only derivation over the FULL record (getState only carries
// the latest 100 trades / 50 ledger rows, so the scorecard cannot
// be client-derived without silently dropping older closes). Every
// BTC sell is FIFO-matched back to the buys it closed — the exact
// walk the client's Coach's Review uses (buildCoachWalk in
// App.tsx): buys open lots at their coin cost per BTC, sells close
// the oldest lots first, a partially matched sell books only its
// matched portion, and a sell with no buy on record is excluded
// and counted, never guessed. The coin amount a trade moved comes
// from the wallet ledger: each coin trade writes its trade_buy /
// trade_sell ledger row in the same step, so a trade pairs with
// the unmatched ledger row of the same side and amount stamped
// within seconds of it. A trade with no ledger pair (a manual
// record) falls back to the coin amount stamped in its note, then
// to qty x price — the Coach's own fallback order. Open lots are
// never marked or counted: closed trades only. The scorecard
// aggregates stay null until 3 closed trades exist, so no surface
// can render a fake 0% off one or two closes; the closed-trade
// list itself is always returned so each close stays tappable
// into its Coach's Review while the scorecard is still locked.

const JOURNAL_UNLOCK_CLOSED = 3;

// Journal tags (the player's own annotation on a closed trade):
// fixed lists only — the save action's request schema refuses any
// setup/mood outside these, and the note is capped at 140 chars
// (rejected beyond it, never silently truncated). A tag row is
// keyed by the closed slice's sell_id, so it survives reload and
// always re-attaches to the same FIFO close. Tagging writes only
// journal_trade_tags: no wallet, ledger, trade, or P&L row moves.
const JOURNAL_SETUP_TAGS = [
  "Trend Follow",
  "Breakout",
  "Dip Buy",
  "Range",
  "News Move",
  "Gut Call",
] as const;
const JOURNAL_MOODS = [
  "Calm",
  "Confident",
  "FOMO",
  "Tilted",
  "Bored",
] as const;
const JOURNAL_NOTE_MAX = 140;
// A setup (or plan split side) unlocks its aggregates at this many
// tagged closes; below it the counts stay exact but win rate and
// net coins stay null, so no fake 0% renders off one or two tags.
const JOURNAL_TAG_UNLOCK = 3;

const journalSliceSchema = z.object({
  sell_id: z.number(),
  pnl_coins: z.number(),
  coins_in: z.number(),
  coins_out: z.number(),
  qty: z.number(),
  entry_price: z.number(),
  exit_price: z.number(),
  entry_at: z.string(),
  exit_at: z.string(),
  day_key: z.string(),
  partial: z.boolean(),
  // The player's tag on this close, null/empty while untagged.
  setup_tag: z.enum(JOURNAL_SETUP_TAGS).nullable(),
  plan_followed: z.boolean().nullable(),
  mood: z.enum(JOURNAL_MOODS).nullable(),
  note: z.string(),
});

// One By-setup row (or one side of the plan split): count is always
// the exact tagged-close count; win_rate_pct / net_coins are null
// while locked (< JOURNAL_TAG_UNLOCK tagged closes in the group).
const journalTagGroupSchema = z.object({
  tagged_count: z.number(),
  wins: z.number(),
  unlocked: z.boolean(),
  win_rate_pct: z.number().nullable(),
  net_coins: z.number().nullable(),
});

const tradeJournalResponse = z.object({
  unlock_at: z.number(),
  unlocked: z.boolean(),
  closed_count: z.number(),
  wins: z.number(),
  losses: z.number(),
  flats: z.number(),
  unmatched_sells: z.number(),
  has_open_btc: z.boolean(),
  btc_trade_count: z.number(),
  ledger_paired_trades: z.number(),
  // Scorecard aggregates — null while locked (< unlock_at closed
  // trades); profit_factor is also null when there are no losing
  // closed trades to divide by (never an invented infinity).
  total_pnl_coins: z.number().nullable(),
  gross_won_coins: z.number().nullable(),
  gross_lost_coins: z.number().nullable(),
  win_rate_pct: z.number().nullable(),
  profit_factor: z.number().nullable(),
  avg_pnl_coins: z.number().nullable(),
  best: journalSliceSchema.nullable(),
  worst: journalSliceSchema.nullable(),
  days: z.array(
    z.object({
      day_key: z.string(),
      pnl_coins: z.number(),
      trade_count: z.number(),
      biggest_sell_id: z.number(),
      biggest_pnl_coins: z.number(),
    }),
  ),
  // Newest first, capped at the latest 100 closes; closed_count
  // above is always the full-record count the aggregates use.
  slices: z.array(journalSliceSchema),
  // By setup: one row per fixed setup tag, in list order, over the
  // full record's tagged closes (not just the capped slice list).
  tag_unlock_at: z.number(),
  note_max: z.number(),
  by_setup: z.array(
    journalTagGroupSchema.extend({ setup_tag: z.enum(JOURNAL_SETUP_TAGS) }),
  ),
  // Plan followed vs not, same locked-until-3 rule per side.
  plan_split: z.object({
    followed: journalTagGroupSchema,
    not_followed: journalTagGroupSchema,
  }),
});

type TradeJournalResponse = z.infer<typeof tradeJournalResponse>;
type JournalSlice = z.infer<typeof journalSliceSchema>;

function computeTradeJournal(
  tradeRows: Array<typeof schema.trades.$inferSelect>,
  txnRows: Array<typeof schema.walletTxns.$inferSelect>,
  hasOpenBtc: boolean,
  tagRows: Array<typeof schema.journalTradeTags.$inferSelect> = [],
  allSlices = false,
): TradeJournalResponse {
  const tagBySellId = new Map(tagRows.map((t) => [t.sellId, t]));
  const btc = tradeRows
    .filter((t) => t.symbol.toUpperCase() === "BTC")
    .slice()
    .sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id,
    );
  const ledger = txnRows
    .filter((t) => t.type === "trade_buy" || t.type === "trade_sell")
    .map((t) => ({ ...t, used: false }));

  // The exact coins a trade moved, ledger first (see header).
  let ledgerPaired = 0;
  const coinsOf = (t: (typeof btc)[number]): number => {
    const m = /(\d+(?:\.\d+)?) coins (in|out)\b/.exec(t.note);
    const noteCoins =
      m && (t.side === "buy") === (m[2] === "in") ? Number(m[1]) : null;
    if (noteCoins != null) {
      let bestIdx = -1;
      let bestDt = Infinity;
      for (let i = 0; i < ledger.length; i++) {
        const row = ledger[i];
        if (!row || row.used) continue;
        if (row.type !== (t.side === "buy" ? "trade_buy" : "trade_sell"))
          continue;
        if (Math.abs(row.amount) !== noteCoins) continue;
        const dt = Math.abs(row.createdAt.getTime() - t.createdAt.getTime());
        if (dt <= 10_000 && dt < bestDt) {
          bestDt = dt;
          bestIdx = i;
        }
      }
      const paired = bestIdx >= 0 ? ledger[bestIdx] : undefined;
      if (paired) {
        paired.used = true;
        ledgerPaired++;
        return Math.abs(paired.amount);
      }
      return noteCoins;
    }
    return t.qty * t.price;
  };

  type Lot = { qty: number; price: number; atMs: number; coinsPerUnit: number };
  const lots: Lot[] = [];
  const slices: JournalSlice[] = [];
  let unmatchedSells = 0;
  for (const t of btc) {
    const atMs = t.createdAt.getTime();
    if (t.side === "buy") {
      const total = coinsOf(t);
      lots.push({
        qty: t.qty,
        price: t.price,
        atMs,
        coinsPerUnit: t.qty > 0 ? total / t.qty : t.price,
      });
    } else {
      let remaining = t.qty;
      let matchedQty = 0;
      let coinsIn = 0;
      let entryAtMs = atMs;
      let firstLot = true;
      while (remaining > 1e-9 && lots.length > 0) {
        const lot = lots[0];
        if (!lot) break;
        const take = Math.min(lot.qty, remaining);
        matchedQty += take;
        coinsIn += take * lot.coinsPerUnit;
        if (firstLot) {
          entryAtMs = lot.atMs;
          firstLot = false;
        }
        lot.qty -= take;
        remaining -= take;
        if (lot.qty <= 1e-9) lots.shift();
      }
      if (matchedQty <= 1e-9) {
        unmatchedSells++;
        continue;
      }
      const sellTotal = coinsOf(t);
      const coinsOut =
        t.qty > 0 ? sellTotal * (matchedQty / t.qty) : sellTotal;
      const tag = tagBySellId.get(t.id);
      slices.push({
        sell_id: t.id,
        pnl_coins: coinsOut - coinsIn,
        coins_in: coinsIn,
        coins_out: coinsOut,
        qty: matchedQty,
        entry_price: coinsIn / matchedQty,
        exit_price: t.price,
        entry_at: new Date(entryAtMs).toISOString(),
        exit_at: t.createdAt.toISOString(),
        day_key: detroitDayKey(t.createdAt),
        partial: matchedQty < t.qty - 1e-9,
        setup_tag: tag ? tag.setupTag : null,
        plan_followed: tag ? tag.planFollowed === 1 : null,
        mood: tag ? tag.mood : null,
        note: tag ? tag.note : "",
      });
    }
  }

  const closedCount = slices.length;
  const wins = slices.filter((s) => s.pnl_coins > 0).length;
  const losses = slices.filter((s) => s.pnl_coins < 0).length;
  const flats = closedCount - wins - losses;
  const unlocked = closedCount >= JOURNAL_UNLOCK_CLOSED;

  let totalPnl: number | null = null;
  let grossWon: number | null = null;
  let grossLost: number | null = null;
  let winRate: number | null = null;
  let profitFactor: number | null = null;
  let avgPnl: number | null = null;
  let best: JournalSlice | null = null;
  let worst: JournalSlice | null = null;
  let days: TradeJournalResponse["days"] = [];
  if (unlocked) {
    totalPnl = slices.reduce((sum, s) => sum + s.pnl_coins, 0);
    grossWon = slices
      .filter((s) => s.pnl_coins > 0)
      .reduce((sum, s) => sum + s.pnl_coins, 0);
    grossLost = slices
      .filter((s) => s.pnl_coins < 0)
      .reduce((sum, s) => sum - s.pnl_coins, 0);
    winRate = (wins / closedCount) * 100;
    profitFactor = grossLost > 0 ? grossWon / grossLost : null;
    avgPnl = totalPnl / closedCount;
    for (const s of slices) {
      if (!best || s.pnl_coins > best.pnl_coins) best = s;
      if (!worst || s.pnl_coins < worst.pnl_coins) worst = s;
    }
    const byDay = new Map<string, TradeJournalResponse["days"][number]>();
    for (const s of slices) {
      const day = byDay.get(s.day_key);
      if (!day) {
        byDay.set(s.day_key, {
          day_key: s.day_key,
          pnl_coins: s.pnl_coins,
          trade_count: 1,
          biggest_sell_id: s.sell_id,
          biggest_pnl_coins: s.pnl_coins,
        });
      } else {
        day.pnl_coins += s.pnl_coins;
        day.trade_count++;
        if (Math.abs(s.pnl_coins) > Math.abs(day.biggest_pnl_coins)) {
          day.biggest_sell_id = s.sell_id;
          day.biggest_pnl_coins = s.pnl_coins;
        }
      }
    }
    days = [...byDay.values()].sort((a, b) =>
      a.day_key.localeCompare(b.day_key),
    );
  }

  // By setup + plan split, from the same slices' real P&L. Only
  // slices that still exist on the record count (a tag row whose
  // close is gone contributes nothing), and each group unlocks at
  // JOURNAL_TAG_UNLOCK tagged closes.
  const tagGroup = (group: JournalSlice[]) => {
    const groupWins = group.filter((s) => s.pnl_coins > 0).length;
    const groupUnlocked = group.length >= JOURNAL_TAG_UNLOCK;
    return {
      tagged_count: group.length,
      wins: groupWins,
      unlocked: groupUnlocked,
      win_rate_pct: groupUnlocked
        ? (groupWins / group.length) * 100
        : null,
      net_coins: groupUnlocked
        ? group.reduce((sum, s) => sum + s.pnl_coins, 0)
        : null,
    };
  };
  const tagged = slices.filter((s) => s.setup_tag != null);
  const bySetup = JOURNAL_SETUP_TAGS.map((setupTag) => ({
    setup_tag: setupTag,
    ...tagGroup(tagged.filter((s) => s.setup_tag === setupTag)),
  }));
  const planSplit = {
    followed: tagGroup(tagged.filter((s) => s.plan_followed === true)),
    not_followed: tagGroup(tagged.filter((s) => s.plan_followed === false)),
  };

  return {
    unlock_at: JOURNAL_UNLOCK_CLOSED,
    unlocked,
    closed_count: closedCount,
    wins,
    losses,
    flats,
    unmatched_sells: unmatchedSells,
    has_open_btc: hasOpenBtc,
    btc_trade_count: btc.length,
    ledger_paired_trades: ledgerPaired,
    total_pnl_coins: totalPnl,
    gross_won_coins: grossWon,
    gross_lost_coins: grossLost,
    win_rate_pct: winRate,
    profit_factor: profitFactor,
    avg_pnl_coins: avgPnl,
    best,
    worst,
    days,
    slices: (allSlices ? slices.slice() : slices.slice(-100)).reverse(),
    tag_unlock_at: JOURNAL_TAG_UNLOCK,
    note_max: JOURNAL_NOTE_MAX,
    by_setup: bySetup,
    plan_split: planSplit,
  };
}

// The quest pool. Three of these are on the board each day, picked
// deterministically from the date (same day = same board, for every
// load, with no stored state to drift). Progress for every key is
// counted from today's real trades / duels in questProgress below.
type QuestDef = {
  key: string;
  title: string;
  target: number;
  reward: number;
};
const QUEST_POOL: QuestDef[] = [
  { key: "win_duel", title: "Win 1 duel", target: 1, reward: 25 },
  { key: "trades_3", title: "Make 3 trades", target: 3, reward: 20 },
  { key: "finish_up", title: "Finish a duel up on coins", target: 1, reward: 30 },
  { key: "trades_5", title: "Make 5 trades", target: 5, reward: 35 },
  { key: "enter_duel", title: "Enter a duel", target: 1, reward: 15 },
  { key: "finish_duel", title: "Finish a duel", target: 1, reward: 20 },
  { key: "buy_btc", title: "Buy BTC with coins", target: 1, reward: 15 },
  { key: "sell_btc", title: "Sell BTC for coins", target: 1, reward: 15 },
  { key: "finish_2", title: "Finish 2 duels", target: 2, reward: 30 },
];

// Reroll-only quests: never dealt onto the daily board (questsForDay
// picks from QUEST_POOL alone, so every day's board is unchanged),
// they exist so a same-reward-tier swap always has a candidate —
// the 25- and 35-coin tiers have a single board quest each, and the
// other tiers can deal two (or all three) of their quests at once.
// One extra quest per reward tier guarantees a non-duplicate
// replacement exists for any board quest.
const REROLL_QUESTS: QuestDef[] = [
  { key: "trades_1", title: "Make 1 trade", target: 1, reward: 15 },
  { key: "trades_2", title: "Make 2 trades", target: 2, reward: 20 },
  { key: "enter_2", title: "Enter 2 duels", target: 2, reward: 25 },
  { key: "trades_4", title: "Make 4 trades", target: 4, reward: 30 },
  { key: "win_2", title: "Win 2 duels", target: 2, reward: 35 },
];

const ALL_QUEST_DEFS: QuestDef[] = [...QUEST_POOL, ...REROLL_QUESTS];

// The day's effective board: the deterministic daily board with the
// day's one reroll substitution applied, when a swap was made. The
// swapped-out quest leaves the board (it can no longer be claimed);
// the replacement takes its slot.
async function effectiveQuestBoard(
  ctx: Ctx,
  dayKey: string,
): Promise<{ board: QuestDef[]; rerollUsed: boolean }> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.questRerolls)
    .where(eq(schema.questRerolls.questDate, dayKey));
  const reroll = rows[0];
  const dealt = questsForDay(dayKey);
  if (!reroll) return { board: dealt, rerollUsed: false };
  const replacement = ALL_QUEST_DEFS.find((q) => q.key === reroll.toKey);
  if (!replacement) return { board: dealt, rerollUsed: true };
  return {
    board: dealt.map((q) => (q.key === reroll.fromKey ? replacement : q)),
    rerollUsed: true,
  };
}

function questsForDay(dayKey: string): QuestDef[] {
  const dayNum = Math.floor(Date.parse(`${dayKey}T00:00:00Z`) / 86400000);
  // Small deterministic LCG seeded by the day number — stable across
  // calls and processes, varied across days.
  let s = (dayNum ^ 0x9e3779b9) >>> 0;
  const next = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const picked = new Set<number>();
  while (picked.size < 3) {
    picked.add(Math.floor(next() * QUEST_POOL.length));
  }
  return [...picked].map((i) => QUEST_POOL[i]!);
}

type TradeRow = typeof schema.trades.$inferSelect;

function questProgress(
  key: string,
  todayTrades: TradeRow[],
  todayCreated: DuelRow[],
  todayCompleted: DuelRow[],
): number {
  switch (key) {
    case "win_duel":
    case "finish_up":
      // Winning a duel pays the 2× pot against the escrowed wager,
      // so a win IS finishing a duel up on coins.
      return todayCompleted.filter((d) => d.winner === "you").length;
    case "finish_duel":
    case "finish_2":
      return todayCompleted.length;
    case "enter_duel":
    case "enter_2":
      return todayCreated.length;
    case "win_2":
      return todayCompleted.filter((d) => d.winner === "you").length;
    case "trades_1":
    case "trades_2":
    case "trades_3":
    case "trades_4":
    case "trades_5":
      return todayTrades.length;
    case "buy_btc":
      return todayTrades.filter((t) => t.side === "buy").length;
    case "sell_btc":
      return todayTrades.filter((t) => t.side === "sell").length;
    default:
      return 0;
  }
}

// --- Weekly quest (Home quests sheet) -----------------------------
// One Mon–Sun Detroit quest, rotating through a fixed pool by week
// number (same week = same quest, no stored state). Progress counts
// only real record inside the week window — trades, duels, and
// daily-quest claims bucketed by their own Detroit day. The reward
// is claimed by tap, exactly once per week through the ledger; a
// quiet week simply expires unclaimed at Monday midnight, no
// penalty and no carry-over.
type WeeklyQuestDef = QuestDef & {
  kind: "win" | "trades" | "finish" | "enter" | "quest_claims";
};
const WEEKLY_QUEST_POOL: WeeklyQuestDef[] = [
  { key: "weekly_enter_5", title: "Enter 5 duels this week", target: 5, reward: 50, kind: "enter" },
  { key: "weekly_win_3", title: "Win 3 duels this week", target: 3, reward: 75, kind: "win" },
  { key: "weekly_trades_15", title: "Make 15 trades this week", target: 15, reward: 60, kind: "trades" },
  { key: "weekly_finish_5", title: "Finish 5 duels this week", target: 5, reward: 60, kind: "finish" },
  { key: "weekly_quests_5", title: "Claim 5 daily quests this week", target: 5, reward: 75, kind: "quest_claims" },
];

// Launch week (Mon Dec 21, 2026) opens on the pool's first quest;
// each following Monday advances one step through the pool.
const WEEKLY_QUEST_EPOCH_MONDAY = "2026-12-21";

function weeklyQuestForWeek(weekStart: string): WeeklyQuestDef {
  const epochNum = Math.floor(
    Date.parse(`${WEEKLY_QUEST_EPOCH_MONDAY}T00:00:00Z`) / 86400000,
  );
  const weekNum = Math.floor(Date.parse(`${weekStart}T00:00:00Z`) / 86400000);
  const steps = Math.round((weekNum - epochNum) / 7);
  const idx =
    ((steps % WEEKLY_QUEST_POOL.length) + WEEKLY_QUEST_POOL.length) %
    WEEKLY_QUEST_POOL.length;
  return WEEKLY_QUEST_POOL[idx]!;
}

type QuestClaimRow = typeof schema.questClaims.$inferSelect;

// In-window progress for the weekly quest, from the real record
// only: rows whose own Detroit day falls inside Mon–Sun of the week.
function weeklyQuestProgress(
  def: WeeklyQuestDef,
  weekStart: string,
  allTrades: TradeRow[],
  allDuels: DuelRow[],
  allClaims: QuestClaimRow[],
): number {
  const weekEnd = addDaysKey(weekStart, 6);
  const inWeek = (dayKey: string) => dayKey >= weekStart && dayKey <= weekEnd;
  switch (def.kind) {
    case "win":
      return allDuels.filter(
        (d) =>
          d.status === "completed" &&
          d.winner === "you" &&
          d.completedAt != null &&
          inWeek(detroitDayKey(d.completedAt)),
      ).length;
    case "finish":
      return allDuels.filter(
        (d) =>
          d.status === "completed" &&
          d.completedAt != null &&
          inWeek(detroitDayKey(d.completedAt)),
      ).length;
    case "enter":
      return allDuels.filter((d) => inWeek(detroitDayKey(d.createdAt)))
        .length;
    case "trades":
      return allTrades.filter((t) => inWeek(detroitDayKey(t.createdAt)))
        .length;
    case "quest_claims":
      return allClaims.filter((c) => inWeek(c.questDate)).length;
  }
}

const STREAK_FREEZE_COST = 50;
const STREAK_MILESTONES = [7, 30, 100];

type StreakInfo = {
  days: number;
  playedToday: boolean;
  atRisk: boolean;
  atRiskDays: number;
  gapDay: string | null;
  buybackCost: number | null;
  freezeUsedThisWeek: boolean;
  milestone: number | null;
  // The exact Detroit day keys the walk counted toward `days` —
  // played days, recorded freeze-save days, and (when the week's
  // free freeze covers the head gap but no save row exists yet)
  // that one virtual frozen day. countedDays.length === days by
  // construction, so the streak calendar can light precisely the
  // days the flame number counts and the two can never disagree.
  countedDays: string[];
  // The head-gap day the week's free freeze covers when no save
  // row has been recorded for it yet (a read with
  // applyAutoFreeze=false leaves it unrecorded). Null otherwise.
  virtualFreezeDay: string | null;
  // Freeze-covered Detroit days inside the counted run itself
  // (recorded saves plus the virtual covered gap), oldest first.
  // Empty means every counted day was actually played.
  freezeDaysInStreak: string[];
  // Perfect streak: 7+ counted Detroit days, every one played —
  // no freeze day inside the run and no unsaved gap pending.
  // Look only; it pays no coins and changes no counting rule.
  perfectStreak: boolean;
  // This Mon–Sun week's one free freeze: 1 while it is still
  // available, 0 once a save (or the covered head gap) spends it.
  freezesLeftThisWeek: number;
};

// The streak, computed from the ledger dates: a day counts when the
// player made at least one trade or entered at least one duel that
// day (Detroit). Walking back from today, the first past day with
// no activity is either the streak's natural start (nothing played
// the day below it) or a single missed day between two played
// stretches — and only that head gap can be saved:
// - a save row already covers it → the walk crosses it;
// - no save yet in the missed day's week → the week's free freeze
//   applies automatically (recorded here, once);
// - a save was already used that week → the streak is at risk and
//   the missed day can be bought back for STREAK_FREEZE_COST coins.
// Two or more missed days in a row are never bridgeable: the walk
// stops and the streak honestly reads what was actually played.
async function computeStreak(
  ctx: Ctx,
  applyAutoFreeze: boolean,
): Promise<StreakInfo> {
  const db = ctx.db<typeof schema>();
  const [tradeRows, duelRows, saveRows] = await Promise.all([
    db.select().from(schema.trades),
    db.select().from(schema.duels),
    db.select().from(schema.streakSaves),
  ]);
  const activity = new Set<string>();
  for (const t of tradeRows) activity.add(detroitDayKey(t.createdAt));
  for (const d of duelRows) activity.add(detroitDayKey(d.createdAt));
  const saveList = saveRows.map((s) => ({ dayKey: s.dayKey }));
  const savedDays = new Set(saveList.map((s) => s.dayKey));

  const todayKey = detroitDayKey(new Date());
  const playedToday = activity.has(todayKey);

  let days = 0;
  let atRisk = false;
  let atRiskDays = 0;
  let gapDay: string | null = null;
  let buybackCost: number | null = null;
  const countedDays: string[] = [];
  let virtualFreezeDay: string | null = null;

  if (activity.size > 0) {
    let cursor = todayKey;
    let gapHandled = false;
    for (let i = 0; i < 3660; i++) {
      if (activity.has(cursor) || savedDays.has(cursor)) {
        days++;
        countedDays.push(cursor);
        cursor = addDaysKey(cursor, -1);
        continue;
      }
      // Today not played yet never breaks anything — step past it.
      if (cursor === todayKey) {
        cursor = addDaysKey(cursor, -1);
        continue;
      }
      // A past day with no activity and no save.
      if (gapHandled) break;
      const below = addDaysKey(cursor, -1);
      if (!activity.has(below)) break; // natural start, or 2+ days missed
      // Exactly one missed day, with played days on both sides.
      const gapWeek = weekStartKey(cursor);
      const weekSaveUsed = saveList.some(
        (s) => weekStartKey(s.dayKey) === gapWeek,
      );
      if (!weekSaveUsed) {
        // The week's free freeze covers this miss. Record it the
        // first time it is seen so the save is spent exactly once.
        if (applyAutoFreeze) {
          await db.insert(schema.streakSaves).values({
            dayKey: cursor,
            kind: "auto_freeze",
            cost: 0,
          });
          saveList.push({ dayKey: cursor });
          savedDays.add(cursor);
        } else {
          // Read-only walk: the freeze covers this day in the
          // count, but nothing is recorded or consumed here.
          virtualFreezeDay = cursor;
        }
        days++; // the frozen day counts, like Duolingo's freeze day
        countedDays.push(cursor);
        gapHandled = true;
        cursor = below;
        continue;
      }
      // The week's freeze is spent: this miss is buyable, not free.
      let older = 0;
      let c = below;
      while (activity.has(c) || savedDays.has(c)) {
        older++;
        countedDays.push(c);
        c = addDaysKey(c, -1);
      }
      atRisk = true;
      gapDay = cursor;
      buybackCost = STREAK_FREEZE_COST;
      atRiskDays = days + 1 + older;
      days = days + older; // played days only — the missed day is not counted until it is saved
      break;
    }
  }

  const thisWeek = weekStartKey(todayKey);
  // A covered head gap spends its week's freeze even before the
  // save row is recorded, so the read-only walk reports it used.
  const freezeUsedThisWeek =
    saveList.some((s) => weekStartKey(s.dayKey) === thisWeek) ||
    (virtualFreezeDay != null && weekStartKey(virtualFreezeDay) === thisWeek);
  const milestone =
    STREAK_MILESTONES.filter((m) => days >= m).sort((a, b) => b - a)[0] ??
    null;
  const freezeDaysInStreak = countedDays
    .filter((k) => savedDays.has(k) || k === virtualFreezeDay)
    .sort();
  const perfectStreak =
    days >= 7 && !atRisk && freezeDaysInStreak.length === 0;

  return {
    days,
    playedToday,
    atRisk,
    atRiskDays,
    gapDay,
    buybackCost,
    freezeUsedThisWeek,
    milestone,
    countedDays,
    virtualFreezeDay,
    freezeDaysInStreak,
    perfectStreak,
    freezesLeftThisWeek: freezeUsedThisWeek ? 0 : 1,
  };
}

const questStateResponse = z.object({
  ok: z.boolean(),
  date: z.string(),
  quests: z.array(
    z.object({
      key: z.string(),
      title: z.string(),
      target: z.number(),
      progress: z.number(),
      reward: z.number(),
      complete: z.boolean(),
      claimed: z.boolean(),
    }),
  ),
  // True once today's one free swap has been spent.
  reroll_used: z.boolean(),
  // This Mon–Sun week's quest, progress from the in-window record.
  weekly: z.object({
    key: z.string(),
    title: z.string(),
    target: z.number(),
    progress: z.number(),
    reward: z.number(),
    complete: z.boolean(),
    claimed: z.boolean(),
    week_start: z.string(), // Monday Detroit day key
    week_end: z.string(), // Sunday Detroit day key
  }),
  streak: z.object({
    days: z.number(),
    played_today: z.boolean(),
    at_risk: z.boolean(),
    at_risk_days: z.number(),
    freeze_used_this_week: z.boolean(),
    buyback_cost: z.number().nullable(),
    milestone: z.number().nullable(),
    // 7+ counted days with no freeze used — the gold flame state.
    perfect_streak: z.boolean(),
  }),
});

type QuestStateResponse = z.infer<typeof questStateResponse>;

// --- Streak calendar (Home flame) ---------------------------------
// The Duolingo-style calendar behind the flame: the current Detroit
// month as played / frozen / missed / today / future cells, current
// vs best streak, and a 12-week activity heat strip. Everything is
// derived read-only from the real record — trades, duels, streak
// saves, the wallet ledger, quest claims, Pattern Hunter plays, and
// Daily Picks, all bucketed by Detroit calendar day. The current
// run's lit days are computeStreak's own countedDays (read with
// applyAutoFreeze=false), so the calendar count and the flame
// number are the same walk and cannot disagree; opening or tapping
// the calendar writes nothing, moves no coins, and consumes no
// freeze. A day counts toward the streak exactly as the flame
// counts it: a trade or a duel entered that day, or a freeze-save
// day. Quests, quiz rounds, and the Daily Pick appear in a day's
// detail line and heat, but never make a day "played" on their own.

const streakCalendarResponse = z.object({
  ok: z.boolean(),
  today: z.string(),
  month_label: z.string(),
  month_start: z.string(),
  month_end: z.string(),
  heat_start: z.string(),
  heat_end: z.string(),
  record_start: z.string().nullable(),
  current_streak: z.number(),
  counted_current: z.number(),
  best_streak: z.number(),
  best_end: z.string().nullable(),
  best_is_current: z.boolean(),
  played_today: z.boolean(),
  at_risk: z.boolean(),
  at_risk_gap_day: z.string().nullable(),
  freeze_used_this_week: z.boolean(),
  // Perfect streak (7+ counted days, no freeze used) — gold state.
  perfect_streak: z.boolean(),
  // Every freeze-covered day the sheet must name: freeze days
  // inside the current run, plus this week's covered day when it
  // sits outside the run. Oldest first; empty when no freeze has
  // covered a day in the run or this week.
  freeze_covered: z.array(
    z.object({
      day_key: z.string(),
      kind: z.enum(["auto_freeze", "bought"]),
      in_current_streak: z.boolean(),
    }),
  ),
  freezes_left_this_week: z.number(),
  days: z.array(
    z.object({
      day_key: z.string(),
      day_of_month: z.number(),
      weekday_mon: z.number(), // 0 = Monday .. 6 = Sunday
      in_month: z.boolean(),
      in_heat: z.boolean(),
      is_today: z.boolean(),
      status: z.enum([
        "played",
        "frozen",
        "missed",
        "today",
        "future",
        "before",
      ]),
      in_current_streak: z.boolean(),
      freeze_kind: z.enum(["auto_freeze", "bought"]).nullable(),
      freeze_pending: z.boolean(),
      activity_count: z.number(),
      activity_level: z.number(), // 0..4 heat intensity
      detail: z.string(),
    }),
  ),
});

type StreakCalendarResponse = z.infer<typeof streakCalendarResponse>;

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function shortDayLabel(dayKey: string): string {
  const [, m = 1, d = 1] = dayKey.split("-").map(Number);
  return `${(MONTH_NAMES[m - 1] ?? "").slice(0, 3)} ${d}`;
}

type CalendarDayAgg = {
  trades: number;
  duelsEntered: number;
  duelWins: number;
  duelLosses: number;
  questClaims: number;
  quizAnswered: number;
  quizCorrect: number;
  pick: "up" | "down" | null;
  pickCorrect: boolean | null;
  pickReward: number;
  ledgerMoves: number;
  ledgerNet: number;
  starterGrant: number;
};

async function buildStreakCalendar(
  ctx: Ctx,
): Promise<StreakCalendarResponse> {
  const db = ctx.db<typeof schema>();
  const [
    tradeRows,
    duelRows,
    saveRows,
    txnRows,
    claimRows,
    playRows,
    pickRows,
  ] = await Promise.all([
    db.select().from(schema.trades),
    db.select().from(schema.duels),
    db.select().from(schema.streakSaves),
    db.select().from(schema.walletTxns),
    db.select().from(schema.questClaims),
    db.select().from(schema.patternHunterPlays),
    db.select().from(schema.dailyPicks),
  ]);
  // Read-only walk: a covered head gap counts in the number (and
  // lights as frozen) without recording or consuming the freeze.
  const streak = await computeStreak(ctx, false);
  const todayKey = detroitDayKey(new Date());

  const played = new Set<string>();
  const agg = new Map<string, CalendarDayAgg>();
  const ensure = (key: string): CalendarDayAgg => {
    let a = agg.get(key);
    if (!a) {
      a = {
        trades: 0,
        duelsEntered: 0,
        duelWins: 0,
        duelLosses: 0,
        questClaims: 0,
        quizAnswered: 0,
        quizCorrect: 0,
        pick: null,
        pickCorrect: null,
        pickReward: 0,
        ledgerMoves: 0,
        ledgerNet: 0,
        starterGrant: 0,
      };
      agg.set(key, a);
    }
    return a;
  };
  for (const t of tradeRows) {
    const key = detroitDayKey(t.createdAt);
    played.add(key);
    ensure(key).trades++;
  }
  for (const d of duelRows) {
    const key = detroitDayKey(d.createdAt);
    played.add(key);
    ensure(key).duelsEntered++;
    if (d.status === "completed" && d.completedAt != null) {
      const done = ensure(detroitDayKey(d.completedAt));
      if (d.winner === "you") done.duelWins++;
      else if (d.winner === "opponent") done.duelLosses++;
    }
  }
  for (const c of claimRows) ensure(c.questDate).questClaims++;
  for (const p of playRows) {
    if (p.answeredAt == null) continue;
    const a = ensure(detroitDayKey(p.answeredAt));
    a.quizAnswered++;
    if (p.correct === 1) a.quizCorrect++;
  }
  for (const p of pickRows) {
    const a = ensure(p.dayKey);
    a.pick = p.pick;
    a.pickCorrect = p.correct == null ? null : p.correct === 1;
    a.pickReward = p.reward;
  }
  for (const t of txnRows) {
    const a = ensure(detroitDayKey(t.createdAt));
    a.ledgerMoves++;
    a.ledgerNet += t.amount;
    if (t.type === "starter_grant") a.starterGrant += t.amount;
  }
  const saves = new Map(
    saveRows.map((s) => [s.dayKey, { kind: s.kind, cost: s.cost }]),
  );

  const recordKeys = [...agg.keys(), ...saves.keys()];
  const recordStart: string | null =
    recordKeys.length > 0
      ? recordKeys.reduce((min, key) => (key < min ? key : min))
      : null;

  // Best streak: the longest run of consecutive counted days
  // (played or freeze-saved, plus the one covered head gap) in the
  // whole record, never less than the current flame number (an
  // at-risk current count spans its unsaved gap, so it can exceed
  // any single contiguous run — the best is then this run).
  const countedAll = new Set<string>([...played, ...saves.keys()]);
  if (streak.virtualFreezeDay) countedAll.add(streak.virtualFreezeDay);
  let bestRun = 0;
  let bestEnd: string | null = null;
  let run = 0;
  let prev: string | null = null;
  for (const key of [...countedAll].filter((k) => k <= todayKey).sort()) {
    run = prev != null && addDaysKey(prev, 1) === key ? run + 1 : 1;
    if (run >= bestRun) {
      bestRun = run;
      bestEnd = key;
    }
    prev = key;
  }
  const bestStreak = Math.max(bestRun, streak.days);
  const bestIsCurrent = streak.days > 0 && bestStreak === streak.days;
  const currentSet = new Set(streak.countedDays);

  const monthStart = `${todayKey.slice(0, 7)}-01`;
  const [ty = 1970, tm = 1] = todayKey.split("-").map(Number);
  const nextMonth =
    tm === 12
      ? `${ty + 1}-01-01`
      : `${ty}-${String(tm + 1).padStart(2, "0")}-01`;
  const monthEnd = addDaysKey(nextMonth, -1);
  const heatStart = addDaysKey(weekStartKey(todayKey), -77);
  const heatEnd = addDaysKey(weekStartKey(todayKey), 6);
  const rangeStart = monthStart < heatStart ? monthStart : heatStart;
  const rangeEnd = monthEnd > heatEnd ? monthEnd : heatEnd;

  const days: StreakCalendarResponse["days"] = [];
  for (
    let cursor = rangeStart;
    cursor <= rangeEnd;
    cursor = addDaysKey(cursor, 1)
  ) {
    const a = agg.get(cursor);
    const save = saves.get(cursor);
    const isVirtualFreeze = cursor === streak.virtualFreezeDay;
    const isFuture = cursor > todayKey;
    const status: StreakCalendarResponse["days"][number]["status"] =
      isFuture
        ? "future"
        : played.has(cursor)
          ? "played"
          : save != null || isVirtualFreeze
            ? "frozen"
            : cursor === todayKey
              ? "today"
              : recordStart != null && cursor < recordStart
                ? "before"
                : "missed";

    const parts: string[] = [];
    if (status === "frozen") {
      parts.push(
        isVirtualFreeze
          ? "the weekly freeze covers this missed day"
          : save?.kind === "bought"
            ? `streak freeze bought back for ${save.cost} coins — day saved`
            : "weekly streak freeze saved this day",
      );
    }
    if (a != null) {
      if (a.trades > 0)
        parts.push(`${a.trades} BTC ${a.trades === 1 ? "trade" : "trades"}`);
      if (a.duelsEntered > 0)
        parts.push(
          `entered ${a.duelsEntered} ${a.duelsEntered === 1 ? "duel" : "duels"}`,
        );
      if (a.duelWins > 0)
        parts.push(`won ${a.duelWins} ${a.duelWins === 1 ? "duel" : "duels"}`);
      if (a.duelLosses > 0)
        parts.push(
          `lost ${a.duelLosses} ${a.duelLosses === 1 ? "duel" : "duels"}`,
        );
      if (a.questClaims > 0)
        parts.push(
          `${a.questClaims} ${a.questClaims === 1 ? "quest" : "quests"} claimed`,
        );
      if (a.quizAnswered > 0)
        parts.push(
          `Pattern Hunter ${a.quizCorrect}/${a.quizAnswered} correct`,
        );
      if (a.pick != null) {
        const call = `Daily Pick ${a.pick === "up" ? "UP" : "DOWN"}`;
        parts.push(
          a.pickCorrect === true
            ? a.pickReward > 0
              ? `${call} correct (+${a.pickReward} coins)`
              : `${call} correct`
            : a.pickCorrect === false
              ? `${call} missed`
              : `${call} — settles at midnight`,
        );
      }
      if (a.starterGrant > 0)
        parts.push(`${a.starterGrant.toLocaleString()}-coin starter grant`);
      const netAfterGrant = a.ledgerNet - a.starterGrant;
      if (a.ledgerMoves > 0 && netAfterGrant !== 0)
        parts.push(
          `net ${netAfterGrant > 0 ? "+" : "−"}${Math.abs(netAfterGrant).toLocaleString()} coins`,
        );
    }
    if (status === "missed" && parts.length > 0)
      parts.push("no trade or duel, so it didn't count toward the streak");
    if (status === "today" && parts.length > 0)
      parts.push("no trade or duel yet today");
    let detail: string;
    if (parts.length > 0) {
      const joined = parts.join(", ");
      detail = joined.charAt(0).toUpperCase() + joined.slice(1);
    } else if (status === "future") {
      detail = "Still to come — nothing to play yet";
    } else if (status === "today") {
      detail =
        streak.days > 0
          ? "Nothing yet today — make a trade or enter a duel to keep the streak alive"
          : "Nothing yet today — make a trade or enter a duel to start your streak";
    } else if (status === "before") {
      detail =
        recordStart != null
          ? `Before your record starts (${shortDayLabel(recordStart)})`
          : "Before your record starts";
    } else {
      detail =
        "Nothing on the record — no trade, duel, quest, quiz, or Daily Pick";
    }

    const activityCount =
      a == null
        ? 0
        : a.trades +
          a.duelsEntered +
          a.questClaims +
          a.quizAnswered +
          (a.pick != null ? 1 : 0) +
          a.ledgerMoves;
    const dow = new Date(`${cursor}T00:00:00Z`).getUTCDay();
    days.push({
      day_key: cursor,
      day_of_month: Number(cursor.slice(8, 10)),
      weekday_mon: (dow + 6) % 7,
      in_month: cursor >= monthStart && cursor <= monthEnd,
      in_heat: cursor >= heatStart && cursor <= heatEnd,
      is_today: cursor === todayKey,
      status,
      in_current_streak: currentSet.has(cursor),
      freeze_kind: save?.kind ?? (isVirtualFreeze ? "auto_freeze" : null),
      freeze_pending: isVirtualFreeze,
      activity_count: activityCount,
      activity_level:
        activityCount === 0
          ? 0
          : activityCount === 1
            ? 1
            : activityCount <= 3
              ? 2
              : activityCount <= 6
                ? 3
                : 4,
      detail,
    });
  }

  // Freeze transparency: name every freeze-covered day in the
  // current run, and this week's covered day even if the run has
  // since reset — the sheet states exactly which Detroit day a
  // freeze covered, never a vague "used". The virtual covered
  // gap counts here before its save row is recorded.
  const thisWeekStart = weekStartKey(todayKey);
  const coveredKeys = new Set<string>(streak.freezeDaysInStreak);
  for (const key of saves.keys()) {
    if (weekStartKey(key) === thisWeekStart) coveredKeys.add(key);
  }
  if (
    streak.virtualFreezeDay != null &&
    weekStartKey(streak.virtualFreezeDay) === thisWeekStart
  ) {
    coveredKeys.add(streak.virtualFreezeDay);
  }
  const freezeCovered = [...coveredKeys].sort().map((key) => ({
    day_key: key,
    kind:
      saves.get(key)?.kind ??
      ("auto_freeze" as const),
    in_current_streak: currentSet.has(key),
  }));

  return {
    ok: true,
    today: todayKey,
    month_label: `${MONTH_NAMES[tm - 1] ?? ""} ${ty}`,
    month_start: monthStart,
    month_end: monthEnd,
    heat_start: heatStart,
    heat_end: heatEnd,
    record_start: recordStart,
    current_streak: streak.days,
    counted_current: currentSet.size,
    best_streak: bestStreak,
    best_end: bestIsCurrent ? null : bestEnd,
    best_is_current: bestIsCurrent,
    played_today: streak.playedToday,
    at_risk: streak.atRisk,
    at_risk_gap_day: streak.gapDay,
    freeze_used_this_week: streak.freezeUsedThisWeek,
    perfect_streak: streak.perfectStreak,
    freeze_covered: freezeCovered,
    freezes_left_this_week: streak.freezesLeftThisWeek,
    days,
  };
}

// --- Pattern Hunter — daily chart quiz ----------------------------
// Three rounds a day, each built from REAL Coinbase hourly candles:
// a 48-hour window around a deterministic historical cut point. The
// first 24 candles before the cut are the snippet the player reads;
// the 6 candles from the cut on decide what actually happened. Cut
// points are picked by the same LCG family as the quest board,
// seeded by the Detroit day number — same day, same three cuts, for
// every load — and spaced at least 30 days apart so the rounds never
// overlap. The window always ends at least 48 hours before "now", so
// every candle in it is final.

const PATTERN_CORRECT_COINS = 5;
const PATTERN_PERFECT_BONUS = 10; // perfect day: 3 × 5 + 10 = 25 total
const PATTERN_WINDOW_HOURS = 48; // hourly candles fetched around a cut
const PATTERN_SNIPPET_HOURS = 24; // candles shown to the player
const PATTERN_NEXT_HOURS = 6; // candles after the cut that decide it
const PATTERN_FIRST_CUT_HOUR = Math.floor(Date.UTC(2020, 0, 1) / 3600000);

type PatternCandle = {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

// Real BTC/USD hourly candles for an explicit historical window from
// Coinbase's free public APIs (no key; Advanced Trade primary,
// Exchange fallback — see fetchBtcCandlesPage) — the same source
// and row shape as getBtcCandles, with start/end so history is
// reachable. Returns null on any failure; callers say so honestly.
async function fetchBtcCandlesWindow(
  startIso: string,
  endIso: string,
): Promise<PatternCandle[] | null> {
  const page = await fetchBtcCandlesPage(
    3600,
    Math.floor(Date.parse(startIso) / 1000),
    Math.floor(Date.parse(endIso) / 1000),
  );
  if (!page.candles || page.candles.length === 0) return null;
  return page.candles.sort((a, b) => a.t - b.t);
}

async function fetchPatternWindow(
  cutTs: number,
): Promise<PatternCandle[] | null> {
  const startIso = new Date(
    (cutTs - PATTERN_WINDOW_HOURS * 3600) * 1000,
  ).toISOString();
  const endIso = new Date(
    (cutTs + PATTERN_NEXT_HOURS * 3600) * 1000,
  ).toISOString();
  return fetchBtcCandlesWindow(startIso, endIso);
}

function snippetOf(candles: PatternCandle[], cutTs: number): PatternCandle[] {
  return candles.filter((c) => c.t < cutTs).slice(-PATTERN_SNIPPET_HOURS);
}

function nextOf(candles: PatternCandle[], cutTs: number): PatternCandle[] {
  return candles.filter((c) => c.t >= cutTs).slice(0, PATTERN_NEXT_HOURS);
}

// Wilder RSI over the closes, the same math the Trade chart's
// rsiSeries runs client-side — so the reveal's RSI line is the value
// the player's own chart setup would have shown at the cut.
function rsiAtPoint(closes: number[], period: number): number | null {
  if (closes.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  let rsi = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    rsi = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return rsi;
}

// SMA-seeded EMA, the same math as the chart's emaSeries.
function emaAtPoint(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((s, v) => s + v, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = values[i]! * k + ema * (1 - k);
  }
  return ema;
}

const PATTERN_LABELS = [
  "Uptrend — higher highs",
  "Downtrend — lower lows",
  "V-shaped reversal",
  "Double bottom",
  "Range-bound chop",
] as const;

// Name the shape the snippet's candles actually made. Every test
// below reads only the snippet itself (closes, highs, lows) — the
// label is a description of the real candles, never a guess.
function detectPattern(cs: PatternCandle[]): string {
  const closes = cs.map((c) => c.close);
  const last = closes[closes.length - 1]!;
  const first = closes[0]!;
  const pct = (a: number, b: number) => (b === 0 ? 0 : ((a - b) / b) * 100);
  const totalMove = pct(last, first);
  const minClose = Math.min(...closes);
  const maxClose = Math.max(...closes);
  const minIdx = closes.indexOf(minClose);
  const lastIdx = closes.length - 1;
  const third = Math.floor(cs.length / 3);
  const segHigh = (a: number, b: number) =>
    Math.max(...cs.slice(a, b).map((c) => c.high));
  const segLow = (a: number, b: number) =>
    Math.min(...cs.slice(a, b).map((c) => c.low));
  const h1 = segHigh(0, third);
  const h2 = segHigh(third, third * 2);
  const h3 = segHigh(third * 2, cs.length);
  const l1 = segLow(0, third);
  const l2 = segLow(third, third * 2);
  const l3 = segLow(third * 2, cs.length);
  if (totalMove >= 2 && h3 > h2 && h2 > h1 && l3 > l2 && l2 > l1) {
    return "Uptrend — higher highs";
  }
  if (totalMove <= -2 && h3 < h2 && h2 < h1 && l3 < l2 && l2 < l1) {
    return "Downtrend — lower lows";
  }
  // V-shaped reversal: a real dip into a mid-snippet low, recovered.
  if (
    minIdx >= 4 &&
    minIdx <= lastIdx - 4 &&
    pct(minClose, first) <= -2 &&
    pct(last, minClose) >= 2 &&
    pct(last, first) >= -1
  ) {
    return "V-shaped reversal";
  }
  // Double bottom: two lows within 1.5% of each other, one per half,
  // a real peak between them, and a lift off the second low.
  const half = Math.floor(cs.length / 2);
  const lowA = Math.min(...closes.slice(0, half));
  const lowB = Math.min(...closes.slice(half));
  const peakBetween = Math.max(
    ...closes.slice(Math.floor(cs.length / 4), Math.floor((cs.length * 3) / 4)),
  );
  if (
    Math.abs(pct(lowB, lowA)) <= 1.5 &&
    pct(peakBetween, Math.max(lowA, lowB)) >= 2 &&
    pct(last, lowB) >= 1.5
  ) {
    return "Double bottom";
  }
  // Range-bound chop: closes stayed inside a tight band overall.
  if (Math.abs(totalMove) < 2 && pct(maxClose, minClose) < 4) {
    return "Range-bound chop";
  }
  if (totalMove > 0) return "Uptrend — higher highs";
  if (totalMove < 0) return "Downtrend — lower lows";
  return "Range-bound chop";
}

function directionOf(pctMove: number): string {
  if (pctMove >= 1) return "Up";
  if (pctMove <= -1) return "Down";
  return "Sideways";
}

type PatternRoundGen = {
  cutTs: number;
  kind: "direction" | "pattern";
  question: string;
  choices: string[];
  correctChoice: string;
  indicatorLine: string;
  outcomePct: number;
};

// Build today's three rounds from real Coinbase candles. Returns
// null when the candle feed can't be reached or a window comes back
// short — the caller then stores nothing and says so, rather than
// inventing a quiz.
async function generatePatternRounds(
  dayKey: string,
  settings: IndicatorSettings,
  // Archive replay of a day that was never dealt: generate as of
  // that day's Detroit close, so the seed deals the same cuts it
  // would have dealt then instead of drifting with today's date.
  asOfMs: number = Date.now(),
): Promise<PatternRoundGen[] | null> {
  const dayNum = Math.floor(Date.parse(`${dayKey}T00:00:00Z`) / 86400000);
  let s = (dayNum ^ 0x85ebca6b) >>> 0;
  const rng = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const firstCutHour = PATTERN_FIRST_CUT_HOUR + PATTERN_WINDOW_HOURS;
  const lastCutHour =
    Math.floor(asOfMs / 3600000) - 48 - PATTERN_NEXT_HOURS;
  if (lastCutHour <= firstCutHour) return null;
  const usedHours: number[] = [];
  const rounds: PatternRoundGen[] = [];
  for (let r = 0; r < 3; r++) {
    let built: PatternRoundGen | null = null;
    for (let attempt = 0; attempt < 5 && built == null; attempt++) {
      const cutHour =
        firstCutHour + Math.floor(rng() * (lastCutHour - firstCutHour));
      if (
        attempt < 4 &&
        usedHours.some((u) => Math.abs(u - cutHour) < 24 * 30)
      ) {
        continue;
      }
      const cutTs = cutHour * 3600;
      const candles = await fetchPatternWindow(cutTs);
      if (!candles) continue;
      const snippet = snippetOf(candles, cutTs);
      const next = nextOf(candles, cutTs);
      if (
        snippet.length < PATTERN_SNIPPET_HOURS ||
        next.length < PATTERN_NEXT_HOURS
      ) {
        continue;
      }
      const lastClose = snippet[snippet.length - 1]!.close;
      const nextClose = next[next.length - 1]!.close;
      const outcomePct = ((nextClose - lastClose) / lastClose) * 100;
      // The indicator line: the player's own RSI at the cut, computed
      // over the real closes leading into it with their live period.
      // Falls back to their EMA, then to the snippet's own 24h move —
      // always a number the real candles produced.
      const closes = candles
        .filter((c) => c.t < cutTs)
        .map((c) => c.close);
      let indicatorLine: string;
      const rsi = rsiAtPoint(closes, settings.rsiPeriod);
      if (rsi != null) {
        const zone =
          rsi >= 70
            ? "overbought"
            : rsi <= 30
              ? "oversold"
              : rsi >= 55
                ? "running hot"
                : rsi <= 45
                  ? "on the cool side"
                  : "mid-range";
        indicatorLine = `Your RSI(${settings.rsiPeriod}) read ${rsi.toFixed(0)} at the cut — ${zone}.`;
      } else {
        const ema = emaAtPoint(closes, settings.emaPeriod);
        if (ema != null) {
          indicatorLine = `Price closed ${lastClose >= ema ? "above" : "below"} your EMA(${settings.emaPeriod}) at the cut ($${Math.round(ema).toLocaleString("en-US")}).`;
        } else {
          const dayMove =
            ((lastClose - snippet[0]!.open) / snippet[0]!.open) * 100;
          indicatorLine = `Across the 24 hours shown, BTC moved ${dayMove >= 0 ? "+" : "−"}${Math.abs(dayMove).toFixed(1)}% into the cut.`;
        }
      }
      if (r === 1) {
        // Middle round: name the pattern the snippet actually made.
        const pattern = detectPattern(snippet);
        const others = PATTERN_LABELS.filter((l) => l !== pattern);
        const picks: string[] = [];
        while (picks.length < 2) {
          const cand = others[Math.floor(rng() * others.length)]!;
          if (!picks.includes(cand)) picks.push(cand);
        }
        const choices = [pattern, ...picks];
        for (let i = choices.length - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          const tmp = choices[i]!;
          choices[i] = choices[j]!;
          choices[j] = tmp;
        }
        built = {
          cutTs,
          kind: "pattern",
          question: "Name the pattern",
          choices,
          correctChoice: pattern,
          indicatorLine,
          outcomePct,
        };
      } else {
        built = {
          cutTs,
          kind: "direction",
          question: "What happened next?",
          choices: ["Up", "Down", "Sideways"],
          correctChoice: directionOf(outcomePct),
          indicatorLine,
          outcomePct,
        };
      }
      if (built) usedHours.push(cutHour);
    }
    if (!built) return null;
    rounds.push(built);
  }
  return rounds;
}

async function loadPatternRows(ctx: Ctx, dayKey: string) {
  const db = ctx.db<typeof schema>();
  return db
    .select()
    .from(schema.patternHunterPlays)
    .where(eq(schema.patternHunterPlays.dayKey, dayKey))
    .orderBy(asc(schema.patternHunterPlays.roundIndex));
}

function parsePatternChoices(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((c): c is string => typeof c === "string")
      : [];
  } catch {
    return [];
  }
}

const patternCandleSchema = z.object({
  t: z.number(),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number(),
});

const patternStateResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  date: z.string(),
  locked: z.boolean(),
  correct_count: z.number(),
  coins_earned: z.number(),
  rounds: z.array(
    z.object({
      round_index: z.number(),
      kind: z.enum(["direction", "pattern"]),
      question: z.string(),
      choices: z.array(z.string()),
      snippet: z.array(patternCandleSchema),
      answered: z.boolean(),
      chosen: z.string().nullable(),
      correct: z.boolean().nullable(),
      reward: z.number(),
      reveal: z
        .object({
          next: z.array(patternCandleSchema),
          correct_choice: z.string(),
          outcome_pct: z.number(),
          indicator_line: z.string(),
        })
        .nullable(),
    }),
  ),
});

type PatternStateResponse = z.infer<typeof patternStateResponse>;

const patternAnswerResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  correct: z.boolean().nullable(),
  reward: z.number(),
  correct_choice: z.string().nullable(),
  outcome_pct: z.number().nullable(),
  indicator_line: z.string().nullable(),
  next: z.array(patternCandleSchema),
  day_complete: z.boolean(),
  correct_count: z.number(),
  coins_earned: z.number(),
  perfect_bonus: z.number(),
});

type PatternAnswerResponse = z.infer<typeof patternAnswerResponse>;


// --- Pattern Hunter Archive (practice replay of past days) -------
// Past Detroit days' three rounds, replayable practice-only. A day
// that was dealt live reads its STORED rows (same cuts, choices,
// and the player's original answer); a day never played is
// generated from that day's seed as of its Detroit close and is
// labeled not played — no original answer is invented. Nothing in
// the archive writes: no coins, no XP, no streak/quest/season
// credit, and the stored record is never touched. Future candles
// are withheld until the practice answer, same as live Hunter.
const PATTERN_ARCHIVE_DAYS = 14;

type ArchiveRound = {
  cutTs: number;
  kind: "direction" | "pattern";
  question: string;
  choices: string[];
  correctChoice: string;
  indicatorLine: string;
  outcomePct: number;
  originalChosen: string | null;
  originalCorrect: boolean | null;
};

function archiveDayValid(dayKey: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return "That isn't a day on the archive board.";
  const todayKey = detroitDayKey(new Date());
  if (dayKey >= todayKey)
    return "The archive holds past Detroit days only — today's quiz is the live one above.";
  if (dayKey < addDaysKey(todayKey, -PATTERN_ARCHIVE_DAYS))
    return `The archive reaches back ${PATTERN_ARCHIVE_DAYS} Detroit days — that day has rolled off.`;
  return null;
}

async function loadArchiveDay(
  ctx: Ctx,
  dayKey: string,
): Promise<{ dealt: boolean; rounds: ArchiveRound[] } | null> {
  const rows = await loadPatternRows(ctx, dayKey);
  if (rows.length === 3) {
    return {
      dealt: true,
      rounds: rows.map((r) => ({
        cutTs: r.cutTs,
        kind: r.kind,
        question: r.question,
        choices: parsePatternChoices(r.choices),
        correctChoice: r.correctChoice,
        indicatorLine: r.indicatorLine,
        outcomePct: r.outcomePct,
        originalChosen: r.chosen,
        originalCorrect: r.correct == null ? null : r.correct === 1,
      })),
    };
  }
  const db = ctx.db<typeof schema>();
  const profileRows = await db.select().from(schema.playerProfile);
  const settings = profileRows[0]
    ? parseIndicatorSettings(profileRows[0].indicatorSettings)
    : DEFAULT_INDICATOR_SETTINGS;
  const asOfMs = detroitWallToUtcMs(addDaysKey(dayKey, 1), 0, 0);
  const gens = await generatePatternRounds(dayKey, settings, asOfMs);
  if (!gens) return null;
  return {
    dealt: false,
    rounds: gens.map((g) => ({
      cutTs: g.cutTs,
      kind: g.kind,
      question: g.question,
      choices: g.choices,
      correctChoice: g.correctChoice,
      indicatorLine: g.indicatorLine,
      outcomePct: g.outcomePct,
      originalChosen: null,
      originalCorrect: null,
    })),
  };
}

const patternArchiveDayResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  day_key: z.string(),
  dealt: z.boolean(),
  played: z.boolean(),
  rounds: z.array(
    z.object({
      round_index: z.number(),
      kind: z.enum(["direction", "pattern"]),
      question: z.string(),
      choices: z.array(z.string()),
      snippet: z.array(patternCandleSchema),
    }),
  ),
});
type PatternArchiveDayResponse = z.infer<typeof patternArchiveDayResponse>;

const patternArchiveAnswerResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  correct: z.boolean().nullable(),
  correct_choice: z.string().nullable(),
  outcome_pct: z.number().nullable(),
  indicator_line: z.string().nullable(),
  next: z.array(patternCandleSchema),
  original_chosen: z.string().nullable(),
  original_correct: z.boolean().nullable(),
  dealt: z.boolean(),
});
type PatternArchiveAnswerResponse = z.infer<
  typeof patternArchiveAnswerResponse
>;

// --- Pattern Library — every Radar pattern, with receipts --------
// The library covers EXACTLY the eleven patterns Pattern Radar
// detects on the Trade chart (scanPatterns in the client), with
// the same textbook definitions, mirrored here so the counts are
// computed server-side from real Coinbase hourly candles:
//   sample  — the last 720 CLOSED hourly candles. The scan runs
//             over that window alone (the same way Radar scans the
//             visible chart window), so every count can be
//             hand-recomputed from the stated window.
//   counted — an occurrence counts toward the forward-4h rate
//             only when four hourly closes follow its final
//             candle inside the sample. The move is the close
//             four candles after the final pattern candle vs the
//             final pattern candle's close (four hours after it
//             closed): beyond +0.25% = up, beyond −0.25% = down,
//             inside that band = sideways.
//   example — the most recent counted occurrence in the sample;
//             a pattern with none shows its most recent occurrence
//             in the wider 3,600-closed-candle search window,
//             labeled as older than the sample. No occurrence in
//             either window = no example, said plainly.
//   hunter  — the player's answered Pattern Hunter rounds, read
//             back from their real stored cut points: a round
//             counts toward a pattern when that pattern fired
//             ending on the last candle of the 24-candle snippet
//             the player actually saw (Radar scan of that
//             snippet), and the hit is the round's stored correct
//             flag. Rounds whose snippet can't be re-fetched are
//             reported as unread, never guessed.
// Nothing is stored and no coins move: this is a read-only
// derivation over Coinbase candles + the stored Hunter record.

const LIB_SAMPLE_HOURS = 720;
const LIB_SEARCH_HOURS = 3600;
const LIB_FORWARD_HOURS = 4;
const LIB_THRESHOLD_PCT = 0.25;

type LibraryPatternDef = {
  kind: string;
  name: string;
  bias: "bullish" | "bearish" | "neutral";
  tier: 1 | 2 | 3;
  looksLike: string;
  watchNext: string;
  rule: string;
};

const LIBRARY_PATTERNS: LibraryPatternDef[] = [
  {
    kind: "morning_star",
    name: "Morning Star",
    bias: "bullish",
    tier: 3,
    looksLike:
      "A long red candle, then a small hesitant candle held at or below its close, then a green candle closing back past the first candle's midpoint — after a slide.",
    watchNext:
      "Traders watch whether buyers can hold that recovery and push higher; the shape alone doesn't say they will.",
    rule: "Radar rule: first body long (≥50% of its range) and red, star body ≤30% of it with its top at or below the first close, third candle green closing at or past the first body's midpoint, with the prior 5-candle trend down.",
  },
  {
    kind: "evening_star",
    name: "Evening Star",
    bias: "bearish",
    tier: 3,
    looksLike:
      "A long green candle, then a small hesitant candle held at or above its close, then a red candle closing back past the first candle's midpoint — after a climb.",
    watchNext:
      "Traders watch whether sellers keep control after that give-back; plenty of evening stars get bought straight back up.",
    rule: "Radar rule: first body long (≥50% of its range) and green, star body ≤30% of it with its bottom at or above the first close, third candle red closing at or past the first body's midpoint, with the prior 5-candle trend up.",
  },
  {
    kind: "three_white_soldiers",
    name: "Three White Soldiers",
    bias: "bullish",
    tier: 3,
    looksLike:
      "Three strong green candles in a row, each opening inside the previous body and closing higher than the one before, with small upper wicks.",
    watchNext:
      "Traders watch whether the march continues or stalls after three pushes — three strong closes can also mean the move is getting crowded.",
    rule: "Radar rule: three long green bodies (each ≥50% of its range), closes stepping up, each open inside the prior body, each upper wick ≤30% of its range.",
  },
  {
    kind: "three_black_crows",
    name: "Three Black Crows",
    bias: "bearish",
    tier: 3,
    looksLike:
      "Three strong red candles in a row, each opening inside the previous body and closing lower than the one before, with small lower wicks.",
    watchNext:
      "Traders watch whether selling keeps pressing or exhausts itself — three strong down closes can also mark a washout.",
    rule: "Radar rule: three long red bodies (each ≥50% of its range), closes stepping down, each open inside the prior body, each lower wick ≤30% of its range.",
  },
  {
    kind: "bullish_engulfing",
    name: "Bullish Engulfing",
    bias: "bullish",
    tier: 2,
    looksLike:
      "A red candle followed by a green candle whose body fully covers the red body — buyers retraced the whole prior push down and then some.",
    watchNext:
      "Traders watch whether the next candles hold above the engulfing close; one strong green candle by itself settles nothing.",
    rule: "Radar rule: red candle, then a green candle opening at or below its close and closing at or above its open, strictly past it on at least one side.",
  },
  {
    kind: "bearish_engulfing",
    name: "Bearish Engulfing",
    bias: "bearish",
    tier: 2,
    looksLike:
      "A green candle followed by a red candle whose body fully covers the green body — sellers retraced the whole prior push up and then some.",
    watchNext:
      "Traders watch whether the next candles stay under the engulfing close; one strong red candle by itself settles nothing.",
    rule: "Radar rule: green candle, then a red candle opening at or above its close and closing at or below its open, strictly past it on at least one side.",
  },
  {
    kind: "bullish_harami",
    name: "Bullish Harami",
    bias: "bullish",
    tier: 2,
    looksLike:
      "A small green body held completely inside the previous long red body — the sell-off suddenly went quiet.",
    watchNext:
      "Traders watch which way price breaks out of that small inside body; a stall can resolve either direction.",
    rule: "Radar rule: long red body (≥50% of its range), then a smaller green body opening at or above its close and closing at or below its open.",
  },
  {
    kind: "bearish_harami",
    name: "Bearish Harami",
    bias: "bearish",
    tier: 2,
    looksLike:
      "A small red body held completely inside the previous long green body — the rally suddenly went quiet.",
    watchNext:
      "Traders watch which way price breaks out of that small inside body; a stall can resolve either direction.",
    rule: "Radar rule: long green body (≥50% of its range), then a smaller red body opening at or below its close and closing at or above its open.",
  },
  {
    kind: "hammer",
    name: "Hammer",
    bias: "bullish",
    tier: 1,
    looksLike:
      "After a slide, one candle with a long lower wick and a small body near the top — sellers pushed price down and buyers pushed it right back within the hour.",
    watchNext:
      "Traders watch whether the next candles build on that rejection or revisit the wick's low; the wick shows a fight, not a result.",
    rule: "Radar rule: lower wick at least twice the body, upper wick ≤10% of the range, with the prior 5-candle trend down.",
  },
  {
    kind: "shooting_star",
    name: "Shooting Star",
    bias: "bearish",
    tier: 1,
    looksLike:
      "After a climb, one candle with a long upper wick and a small body near the bottom — buyers pushed price up and sellers pushed it right back within the hour.",
    watchNext:
      "Traders watch whether the next candles confirm the rejection or reclaim the wick's high; the wick shows a fight, not a result.",
    rule: "Radar rule: upper wick at least twice the body, lower wick ≤10% of the range, with the prior 5-candle trend up.",
  },
  {
    kind: "doji",
    name: "Doji",
    bias: "neutral",
    tier: 1,
    looksLike:
      "Open and close nearly equal, whatever the wicks did in between — buyers and sellers fought the hour to a standstill.",
    watchNext:
      "Traders watch the next candle for a decision; a doji says indecision at this candle, not a direction.",
    rule: "Radar rule: body no more than 10% of the candle's full high–low range.",
  },
];

// The Radar definitions, mirrored exactly from the client's
// scanPatterns so the library counts the same shapes the chart
// flags. Returns every hit in the window (start/end indexes into
// the scanned array); callers decide what counts.
function scanRadarPatterns(
  cs: PatternCandle[],
): Array<{ kind: string; start: number; end: number }> {
  const pBody = (c: PatternCandle) => c.close - c.open;
  const pBodyAbs = (c: PatternCandle) => Math.abs(pBody(c));
  const pRange = (c: PatternCandle) => c.high - c.low;
  const pUpper = (c: PatternCandle) => c.high - Math.max(c.open, c.close);
  const pLower = (c: PatternCandle) => Math.min(c.open, c.close) - c.low;
  const pBull = (c: PatternCandle) => c.close > c.open;
  const pBear = (c: PatternCandle) => c.close < c.open;
  const pLong = (c: PatternCandle) =>
    pRange(c) > 0 && pBodyAbs(c) >= 0.5 * pRange(c);
  const trendBefore = (i: number, look = 5): number => {
    if (i - look < 0 || i - 1 < 0) return 0;
    return cs[i - 1]!.close - cs[i - look]!.close;
  };
  const hits: Array<{ kind: string; start: number; end: number }> = [];
  const push = (kind: string, start: number, end: number) =>
    hits.push({ kind, start, end });
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i]!;
    if (i >= 2) {
      const a = cs[i - 2]!;
      const b = cs[i - 1]!;
      if (
        pBear(a) && pLong(a) && pBodyAbs(b) <= 0.3 * pBodyAbs(a) &&
        Math.max(b.open, b.close) <= a.close &&
        pBull(c) && c.close >= (a.open + a.close) / 2 && trendBefore(i - 2) < 0
      )
        push("morning_star", i - 2, i);
      if (
        pBull(a) && pLong(a) && pBodyAbs(b) <= 0.3 * pBodyAbs(a) &&
        Math.min(b.open, b.close) >= a.close &&
        pBear(c) && c.close <= (a.open + a.close) / 2 && trendBefore(i - 2) > 0
      )
        push("evening_star", i - 2, i);
      if (
        pBull(a) && pBull(b) && pBull(c) && pLong(a) && pLong(b) && pLong(c) &&
        b.close > a.close && c.close > b.close &&
        b.open >= a.open && b.open <= a.close &&
        c.open >= b.open && c.open <= b.close &&
        pUpper(a) <= 0.3 * pRange(a) && pUpper(b) <= 0.3 * pRange(b) && pUpper(c) <= 0.3 * pRange(c)
      )
        push("three_white_soldiers", i - 2, i);
      if (
        pBear(a) && pBear(b) && pBear(c) && pLong(a) && pLong(b) && pLong(c) &&
        b.close < a.close && c.close < b.close &&
        b.open <= a.open && b.open >= a.close &&
        c.open <= b.open && c.open >= b.close &&
        pLower(a) <= 0.3 * pRange(a) && pLower(b) <= 0.3 * pRange(b) && pLower(c) <= 0.3 * pRange(c)
      )
        push("three_black_crows", i - 2, i);
    }
    if (i >= 1) {
      const p = cs[i - 1]!;
      if (
        pBear(p) && pBull(c) && c.open <= p.close && c.close >= p.open &&
        (c.open < p.close || c.close > p.open)
      )
        push("bullish_engulfing", i - 1, i);
      if (
        pBull(p) && pBear(c) && c.open >= p.close && c.close <= p.open &&
        (c.open > p.close || c.close < p.open)
      )
        push("bearish_engulfing", i - 1, i);
      if (
        pBear(p) && pLong(p) && pBull(c) &&
        c.open >= p.close && c.close <= p.open && pBodyAbs(c) < pBodyAbs(p)
      )
        push("bullish_harami", i - 1, i);
      if (
        pBull(p) && pLong(p) && pBear(c) &&
        c.open <= p.close && c.close >= p.open && pBodyAbs(c) < pBodyAbs(p)
      )
        push("bearish_harami", i - 1, i);
    }
    if (
      pRange(c) > 0 && pBodyAbs(c) > 0 &&
      pLower(c) >= 2 * pBodyAbs(c) && pUpper(c) <= 0.1 * pRange(c) &&
      trendBefore(i) < 0
    )
      push("hammer", i, i);
    if (
      pRange(c) > 0 && pBodyAbs(c) > 0 &&
      pUpper(c) >= 2 * pBodyAbs(c) && pLower(c) <= 0.1 * pRange(c) &&
      trendBefore(i) > 0
    )
      push("shooting_star", i, i);
    if (pRange(c) > 0 && pBodyAbs(c) <= 0.1 * pRange(c))
      push("doji", i, i);
  }
  return hits;
}

// Closed hourly candles ending at the current hour boundary,
// paged backwards from Coinbase in 300-candle windows (its
// per-request cap), four pages at a time. Returns the contiguous
// suffix ending on the newest closed candle — a missing page
// shortens the search window (reported to the player) instead of
// silently splicing a gap into the counts. Null when even the
// sample can't be covered contiguously.
async function fetchClosedHourly(
  wantHours: number,
): Promise<PatternCandle[] | null> {
  const endSec = Math.floor(Date.now() / 3600000) * 3600;
  const pages = Math.ceil(wantHours / 300);
  const windows = Array.from({ length: pages }, (_, i) => {
    const pageEnd = endSec - i * 300 * 3600;
    return { start: pageEnd - 300 * 3600, end: pageEnd };
  });
  const byT = new Map<number, PatternCandle>();
  for (let i = 0; i < windows.length; i += 4) {
    const batch = await Promise.all(
      windows
        .slice(i, i + 4)
        .map((w) =>
          fetchBtcCandlesWindow(
            new Date(w.start * 1000).toISOString(),
            new Date(w.end * 1000).toISOString(),
          ),
        ),
    );
    for (const page of batch) {
      if (!page) continue;
      for (const c of page) {
        if (c.t < endSec && c.t >= endSec - wantHours * 3600) byT.set(c.t, c);
      }
    }
  }
  const sorted = [...byT.values()].sort((a, b) => a.t - b.t);
  // Contiguous suffix ending on the newest closed candle.
  let startIdx = sorted.length;
  let expectT = endSec - 3600;
  while (startIdx > 0 && sorted[startIdx - 1]!.t === expectT) {
    startIdx--;
    expectT -= 3600;
  }
  const contiguous = sorted.slice(startIdx);
  return contiguous.length >= LIB_SAMPLE_HOURS ? contiguous : null;
}

const patternLibraryResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  sample_hours: z.number(),
  sample_start_t: z.number().nullable(),
  sample_end_t: z.number().nullable(), // start time of the newest closed candle in the sample
  search_hours: z.number(),
  forward_hours: z.number(),
  threshold_pct: z.number(),
  hunter_answered: z.number(),
  hunter_checked: z.number(),
  hunter_unread: z.number(),
  patterns: z.array(
    z.object({
      kind: z.string(),
      name: z.string(),
      bias: z.enum(["bullish", "bearish", "neutral"]),
      tier: z.number(),
      looks_like: z.string(),
      watch_next: z.string(),
      rule: z.string(),
      occurrences: z.number(),
      up: z.number(),
      down: z.number(),
      sideways: z.number(),
      example: z
        .object({
          candles: z.array(patternCandleSchema),
          in_sample: z.boolean(),
        })
        .nullable(),
      hunter_answered: z.number(),
      hunter_correct: z.number(),
    }),
  ),
});

type PatternLibraryResponse = z.infer<typeof patternLibraryResponse>;

// --- League activity feed (League tab) ---------------------------
// The League tab's living surface: a feed of league events that is
// DERIVED, never stored — every entry is recomputed from the real
// records on each read (completed duels, the wallet ledger, the
// trade history, streak saves), so an entry exists only when a real
// row backs it and the feed can never drift from the record. Four
// event kinds:
// - duel: a completed duel's result (winner, final score, the pot).
// - rank: a standings rank change, replayed duel by duel. Rivals
//   are the game's published bot league cards (mirrored below —
//   name + card MMR, the same numbers the client standings table
//   sorts by); the player's MMR is replayed with the settle rule
//   (+25 win / −15 loss, floored at 0), anchored so the replay ends
//   exactly on the wallet's stored MMR.
// - badge / trophy: the moment a badge or trophy condition first
//   became true, found by replaying duel completions, BTC trades,
//   and the ledger's running balance in time order. The badge
//   requirements mirror the client's badgesOf exactly.
// - streak: a 7 / 30 / 100-day streak milestone, landed on the day
//   an unbroken chain of counted days (activity days + recorded
//   freeze-save days + the current streak's one bridgeable head
//   gap, exactly as computeStreak counts them) first reached it.

const BOT_LEAGUE_CARDS: Array<{ name: string; mmr: number }> = [
  { name: "Nova", mmr: 1240 },
  { name: "BearTrap", mmr: 1185 },
  { name: "KasKing", mmr: 1090 },
  { name: "SteadyEddie", mmr: 1035 },
  { name: "PixelPete", mmr: 960 },
  { name: "HodlQueen", mmr: 905 },
];

// Rank (1-based) of every seat at a given player MMR: the seats are
// the bot cards in published order with the player last, sorted by
// MMR descending with a stable sort — the client's standingsRows
// math, so a replayed rank is the rank the table actually showed.
function leagueRanks(youMmr: number): Map<string, number> {
  const seats = [
    ...BOT_LEAGUE_CARDS.map((c) => ({ key: c.name, mmr: c.mmr })),
    { key: "You", mmr: youMmr },
  ];
  seats.sort((a, b) => b.mmr - a.mmr);
  return new Map(seats.map((s, i) => [s.key, i + 1]));
}

// Phase 3: the League standings table sorts by REAL coin stack, so
// Power Rankings movement compares against stack rank (ties break
// by MMR, matching the client's table). Callers that only need the
// power rank itself (title shot, challenger order) may omit stacks
// and fall back to MMR ranks — movement is only displayed from
// getPowerRankings, which always passes real stacks.
function stackRanks(
  youMmr: number,
  stacks?: { you: number; bots: Map<string, number> },
): Map<string, number> {
  if (!stacks) return leagueRanks(youMmr);
  const seats = [
    ...BOT_LEAGUE_CARDS.map((c) => ({
      key: c.name,
      stack: stacks.bots.get(c.name) ?? 0,
      mmr: c.mmr,
    })),
    { key: "You", stack: stacks.you, mmr: youMmr },
  ];
  seats.sort((a, b) => b.stack - a.stack || b.mmr - a.mmr);
  return new Map(seats.map((s, i) => [s.key, i + 1]));
}

type LeagueBadgeStats = {
  wins: number;
  completed: number;
  winRate: number;
  btcTrades: number;
  balance: number;
  mmr: number;
};

const LEAGUE_BADGES: Array<{
  name: string;
  req: string;
  test: (s: LeagueBadgeStats) => boolean;
}> = [
  { name: "First Win", req: "Win a duel", test: (s) => s.wins >= 1 },
  {
    name: "Sharpshooter",
    req: "60%+ win rate across 3+ finished duels",
    test: (s) => s.completed >= 3 && s.winRate >= 60,
  },
  {
    name: "Active Trader",
    req: "Record 10 BTC/USD trades",
    test: (s) => s.btcTrades >= 10,
  },
  { name: "Veteran", req: "Finish 5 duels", test: (s) => s.completed >= 5 },
  { name: "Coin Baron", req: "Hold 1,000 coins", test: (s) => s.balance >= 1000 },
  {
    name: "League Ready",
    req: "Reach 1100 MMR (Gold tier)",
    test: (s) => s.mmr >= 1100,
  },
];

const LEAGUE_TROPHIES: Array<{ label: string; need: number }> = [
  { label: "First Cup", need: 1 },
  { label: "Triple Crown", need: 3 },
  { label: "High Five", need: 5 },
  { label: "Perfect Ten", need: 10 },
];

const leagueActivityResponse = z.object({
  ok: z.boolean(),
  entries: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["duel", "rank", "badge", "trophy", "streak", "pick"]),
      at: z.string(),
      headline: z.string(),
      detail: z.string(),
      direction: z.enum(["up", "down"]).nullable(),
      duel_id: z.number().nullable(),
      subject: z.string().nullable(),
      badge_name: z.string().nullable(),
      trophy_label: z.string().nullable(),
    }),
  ),
});

type LeagueActivityResponse = z.infer<typeof leagueActivityResponse>;
type LeagueEntry = LeagueActivityResponse["entries"][number];

// --- League Power Rankings (League tab) --------------------------
// "Who's actually hot": every league player (the player + the six
// bot rivals) ranked by current strength from FINISHED duels only,
// derived on every read from the same stored record the standings
// and scouting read. Bots never play each other in this league, so
// a bot's row is only its finished duels against the player and the
// player's row is all of their finished duels — no bot-vs-bot
// result exists, is counted, or is implied. Void and live/open
// duels are excluded and reported as excluded counts, never as
// results. A finished duel against a non-league opponent counts in
// the player's row and is named as such; it creates no row.
//
// The formula is rank-based and printed in the sheet in plain
// words: only players with POWER_MIN_GAMES+ finished duels are
// ranked; everyone else is provisional with their real numbers
// shown. Among the ranked, each of three categories — average duel
// score (the final score stamped on each finished duel), win %,
// and last-5 form (win % over the last five finished duels) —
// awards points by league rank in that category: best gets N
// points (N = ranked players), next N−1, and so on; ties share the
// better rank's points; no stored score ranks last in the score
// category. Power points are the sum; most points is #1; a total
// tie breaks on average score, then win %, then name. Movement is
// standings rank minus power rank (standings = the coin-stack table).
// Net coins per duel is coins won from the other side minus coins
// lost to them, per finished duel — pots, bounties, and Comeback
// payouts count; a returned own escrow does not.

const POWER_MIN_GAMES = 3;

const powerRankingsResponse = z.object({
  ok: z.boolean(),
  min_games: z.number(),
  ranked_count: z.number(),
  finished_duels: z.number(),
  void_duels: z.number(),
  live_duels: z.number(),
  non_league_finished: z.number(),
  non_league_names: z.array(z.string()),
  rows: z.array(
    z.object({
      name: z.string(),
      you: z.boolean(),
      bot: z.boolean(),
      standings_rank: z.number(),
      power_rank: z.number().nullable(),
      movement: z.number().nullable(),
      gp: z.number(),
      wins: z.number(),
      losses: z.number(),
      win_pct: z.number().nullable(),
      avg_score: z.number().nullable(),
      scored_games: z.number(),
      form: z.array(z.enum(["W", "L"])),
      form_pct: z.number().nullable(),
      net_coins: z.number(),
      net_per_duel: z.number().nullable(),
      power_points: z.number().nullable(),
      category_points: z
        .object({
          avg_score: z.number(),
          win_pct: z.number(),
          form: z.number(),
        })
        .nullable(),
    }),
  ),
});

type PowerRankingsResponse = z.infer<typeof powerRankingsResponse>;
type PowerRow = PowerRankingsResponse["rows"][number];

// Net coins the PLAYER won from the other side in one finished
// duel (negative when the other side won them). Settlement stamps
// payout_coins = coins credited (pot + bounty collected + own
// bounty escrow returned; Comeback 25 or 0 at the cap; loss 0), so
// net = payout − wager escrowed − own bounty escrowed. Rows from
// before that stamp fall back to the same arithmetic from the
// duel's own terms: a standard win nets the bot's matched escrow
// (plus a collected bounty), a loss costs the wager (plus a lost
// own bounty), a Comeback win pays the flat 25, a Comeback loss
// costs nothing. The bot's net is the exact opposite.
function playerNetCoins(d: DuelRow): number {
  const ownBountyEscrow = d.bountyHolder === "you" ? d.bountyCoins : 0;
  if (d.payoutCoins != null) {
    return d.payoutCoins - d.wager - ownBountyEscrow;
  }
  if (d.kind === "comeback") {
    return d.winner === "you" ? COMEBACK_WIN_COINS : 0;
  }
  if (d.winner === "you") {
    return (
      d.opponentEscrow +
      (d.bountyHolder === "opponent" ? d.bountyCoins : 0)
    );
  }
  return -(d.wager + ownBountyEscrow);
}

function powerRankings(
  allDuels: DuelRow[],
  youMmr: number,
  stacks?: { you: number; bots: Map<string, number> },
): PowerRankingsResponse {
  const finished = completedDuels(allDuels);
  const ranks = stackRanks(youMmr, stacks);
  const leagueNames = new Set(
    BOT_LEAGUE_CARDS.map((c) => c.name.trim().toLowerCase()),
  );
  const nonLeague = finished.filter(
    (d) => !leagueNames.has(d.opponent.trim().toLowerCase()),
  );
  const nonLeagueNames = [...new Set(nonLeague.map((d) => d.opponent))];

  const buildRow = (name: string, you: boolean): PowerRow => {
    const mine = you
      ? finished
      : finished.filter(
          (d) => d.opponent.trim().toLowerCase() === name.trim().toLowerCase(),
        );
    const won = (d: DuelRow) =>
      you ? d.winner === "you" : d.winner === "opponent";
    const wins = mine.filter(won).length;
    const scores = mine
      .map((d) => (you ? d.yourScore : d.oppScore))
      .filter((s): s is number => s != null);
    const form = mine.slice(-5).map((d) => (won(d) ? "W" : "L") as "W" | "L");
    const formWins = form.filter((r) => r === "W").length;
    const netCoins = mine.reduce(
      (s, d) => s + (you ? playerNetCoins(d) : -playerNetCoins(d)),
      0,
    );
    return {
      name,
      you,
      bot: !you,
      standings_rank: ranks.get(name) ?? BOT_LEAGUE_CARDS.length + 1,
      power_rank: null,
      movement: null,
      gp: mine.length,
      wins,
      losses: mine.length - wins,
      win_pct: mine.length > 0 ? (wins / mine.length) * 100 : null,
      avg_score:
        scores.length > 0
          ? scores.reduce((a, b) => a + b, 0) / scores.length
          : null,
      scored_games: scores.length,
      form,
      form_pct: form.length > 0 ? (formWins / form.length) * 100 : null,
      net_coins: netCoins,
      net_per_duel: mine.length > 0 ? netCoins / mine.length : null,
      power_points: null,
      category_points: null,
    };
  };

  const rows = [
    ...BOT_LEAGUE_CARDS.map((c) => buildRow(c.name, false)),
    buildRow("You", true),
  ];
  const ranked = rows.filter((r) => r.gp >= POWER_MIN_GAMES);
  const provisional = rows.filter((r) => r.gp < POWER_MIN_GAMES);
  const n = ranked.length;

  // Category points by league rank among the ranked only. A null
  // value (no stored score) ranks below every real value; equal
  // values share the better rank's points.
  const categoryPoints = (
    valueOf: (r: PowerRow) => number | null,
  ): Map<string, number> => {
    const pts = new Map<string, number>();
    for (const r of ranked) {
      const v = valueOf(r);
      const better = ranked.filter((o) => {
        const ov = valueOf(o);
        if (ov == null) return false;
        return v == null || ov > v;
      }).length;
      pts.set(r.name, n - better);
    }
    return pts;
  };
  const byScore = categoryPoints((r) => r.avg_score);
  const byWin = categoryPoints((r) => r.win_pct);
  const byForm = categoryPoints((r) => r.form_pct);
  for (const r of ranked) {
    const cat = {
      avg_score: byScore.get(r.name) ?? 0,
      win_pct: byWin.get(r.name) ?? 0,
      form: byForm.get(r.name) ?? 0,
    };
    r.category_points = cat;
    r.power_points = cat.avg_score + cat.win_pct + cat.form;
  }
  const descNullLast = (a: number | null, b: number | null) =>
    (b ?? -Infinity) - (a ?? -Infinity);
  ranked.sort(
    (a, b) =>
      (b.power_points ?? 0) - (a.power_points ?? 0) ||
      descNullLast(a.avg_score, b.avg_score) ||
      descNullLast(a.win_pct, b.win_pct) ||
      descNullLast(a.form_pct, b.form_pct) ||
      a.name.localeCompare(b.name),
  );
  ranked.forEach((r, i) => {
    r.power_rank = i + 1;
    r.movement = r.standings_rank - (i + 1);
  });
  // Provisional: closest to qualifying first (most finished
  // duels), then standings order. They hold no power rank.
  provisional.sort(
    (a, b) => b.gp - a.gp || a.standings_rank - b.standings_rank,
  );

  return {
    ok: true,
    min_games: POWER_MIN_GAMES,
    ranked_count: n,
    finished_duels: finished.length,
    void_duels: allDuels.filter((d) => d.status === "void").length,
    live_duels: allDuels.filter(
      (d) => d.status === "open" || d.status === "active",
    ).length,
    non_league_finished: nonLeague.length,
    non_league_names: nonLeagueNames,
    rows: [...ranked, ...provisional],
  };
}

// ---------- League Record Book (League tab) ---------------------
// All-time category leaders from FINISHED duels against the player
// only, derived on every read from the stored duel record. Bots
// never play each other here, so a bot can only hold a record from
// its finished duels against the player — no bot-vs-bot history is
// counted or implied. Void and live/open duels are excluded and
// reported as excluded counts. A category with no qualifying duel
// is omitted entirely, never zero-filled; a tie at the top lists
// every tied holder as its own entry so each tap lands on its own
// source duel. Definitions match the shipped record surfaces:
// biggest pot = wager + matched escrow (Personal Records), best
// duel score = the stamped 0–100 final score, win streaks walk
// finished duels in record order (a bot's streak walks only its
// meetings with the player, like its scouting streak), and
// closest/blowout margins are final-score gaps — the one margin
// every finished duel carries, stated plainly in the sheet.
// Read-only: opening the book moves no coins and starts no duel.

const leagueRecordBookResponse = z.object({
  ok: z.boolean(),
  handle: z.string(),
  finished_duels: z.number(),
  void_duels: z.number(),
  live_duels: z.number(),
  entries: z.array(
    z.object({
      key: z.enum([
        "biggest_pot",
        "best_score",
        "longest_streak",
        "closest",
        "blowout",
        "most_wins",
      ]),
      title: z.string(),
      holder_name: z.string(),
      holder_you: z.boolean(),
      holder_bot: z.boolean(),
      value_label: z.string(),
      detail: z.string(),
      date_label: z.string(),
      duel_id: z.number(),
      tied: z.boolean(),
    }),
  ),
});

type LeagueRecordBookResponse = z.infer<typeof leagueRecordBookResponse>;
type LeagueRecordEntry = LeagueRecordBookResponse["entries"][number];

function leagueRecordBook(
  allDuels: DuelRow[],
  handle: string,
): LeagueRecordBookResponse {
  const finished = completedDuels(allDuels);
  const entries: LeagueRecordEntry[] = [];
  const dateOf = (d: DuelRow) => d.completedAt ?? d.createdAt;
  const tenths = (n: number) => Math.round(n * 10) / 10;
  const label = (name: string, you: boolean) =>
    you ? handle : `${name} (BOT)`;
  const winnerOf = (d: DuelRow) =>
    d.winner === "you"
      ? { name: handle, you: true }
      : { name: d.opponent, you: false };
  const loserOf = (d: DuelRow) =>
    d.winner === "you"
      ? { name: d.opponent, you: false }
      : { name: handle, you: true };
  const pushTied = (
    key: LeagueRecordEntry["key"],
    title: string,
    tiedEntries: Array<Omit<LeagueRecordEntry, "key" | "title" | "tied">>,
  ) => {
    for (const e of tiedEntries) {
      entries.push({ key, title, tied: tiedEntries.length > 1, ...e });
    }
  };

  // Biggest pot won: the largest wager + matched escrow pot a
  // finished duel paid its winner. Free rooms (pot 0) never
  // qualify — with no wagered pot on record the category is
  // omitted, not shown as 0.
  {
    const wagered = finished.filter((d) => d.wager + d.opponentEscrow > 0);
    if (wagered.length > 0) {
      const best = Math.max(...wagered.map((d) => d.wager + d.opponentEscrow));
      pushTied(
        "biggest_pot",
        "Biggest pot won",
        wagered
          .filter((d) => d.wager + d.opponentEscrow === best)
          .map((d) => {
            const w = winnerOf(d);
            const l = loserOf(d);
            return {
              holder_name: w.name,
              holder_you: w.you,
              holder_bot: !w.you,
              value_label: `${best.toLocaleString()} coins`,
              detail: `${label(w.name, w.you)} beat ${label(l.name, l.you)} · ${d.wager} wager + ${d.opponentEscrow} matched escrow`,
              date_label: detroitDateLabel(dateOf(d)),
              duel_id: d.id,
            };
          }),
      );
    }
  }

  // Best duel score: the highest stamped final score (0–100) by
  // either side of a finished duel, win or lose — the performance
  // number, exactly as Personal Records reads it for the player.
  {
    const sides: Array<{
      duel: DuelRow;
      name: string;
      you: boolean;
      score: number;
      oppScore: number | null;
      won: boolean;
    }> = [];
    for (const d of finished) {
      if (d.yourScore != null) {
        sides.push({
          duel: d,
          name: handle,
          you: true,
          score: d.yourScore,
          oppScore: d.oppScore,
          won: d.winner === "you",
        });
      }
      if (d.oppScore != null) {
        sides.push({
          duel: d,
          name: d.opponent,
          you: false,
          score: d.oppScore,
          oppScore: d.yourScore,
          won: d.winner === "opponent",
        });
      }
    }
    if (sides.length > 0) {
      const best = Math.max(...sides.map((s) => s.score));
      pushTied(
        "best_score",
        "Best duel score",
        sides
          .filter((s) => s.score === best)
          .map((s) => ({
            holder_name: s.name,
            holder_you: s.you,
            holder_bot: !s.you,
            value_label: best.toFixed(1),
            detail:
              `Final score ${s.score.toFixed(1)}` +
              (s.oppScore != null ? `–${s.oppScore.toFixed(1)}` : "") +
              (s.you
                ? ` vs ${s.duel.opponent} (BOT)`
                : ` vs ${handle}`) +
              ` · ${s.won ? "won" : "lost"} the duel`,
            date_label: detroitDateLabel(dateOf(s.duel)),
            duel_id: s.duel.id,
          })),
      );
    }
  }

  // Every player who appears in the finished record: the player
  // plus each bot opponent (league rival or not — the duel really
  // happened, so its holder is named honestly).
  const players: Array<{ name: string; you: boolean }> = [
    { name: handle, you: true },
  ];
  for (const d of finished) {
    const key = d.opponent.trim().toLowerCase();
    if (!players.some((p) => !p.you && p.name.trim().toLowerCase() === key)) {
      players.push({ name: d.opponent, you: false });
    }
  }
  const duelsOf = (p: { name: string; you: boolean }) =>
    p.you
      ? finished
      : finished.filter(
          (d) => d.opponent.trim().toLowerCase() === p.name.trim().toLowerCase(),
        );
  const wonBy = (p: { name: string; you: boolean }, d: DuelRow) =>
    p.you ? d.winner === "you" : d.winner === "opponent";

  // Longest win streak: the longest run of straight wins in record
  // order. The player's run walks all finished duels; a bot's run
  // walks only its meetings with the player (the same walk its
  // scouting streak reads). One win is not a streak — under 2 the
  // category is omitted.
  {
    const bestRuns = players.map((p) => {
      let run: DuelRow[] = [];
      let bestRun: DuelRow[] = [];
      for (const d of duelsOf(p)) {
        run = wonBy(p, d) ? [...run, d] : [];
        if (run.length > 0 && run.length >= bestRun.length) bestRun = run;
      }
      return { player: p, run: bestRun };
    });
    const best = Math.max(0, ...bestRuns.map((r) => r.run.length));
    if (best >= 2) {
      pushTied(
        "longest_streak",
        "Longest win streak",
        bestRuns
          .filter((r) => r.run.length === best)
          .map((r) => {
            const first = r.run[0] as DuelRow;
            const last = r.run[r.run.length - 1] as DuelRow;
            return {
              holder_name: r.player.name,
              holder_you: r.player.you,
              holder_bot: !r.player.you,
              value_label: `${best} straight wins`,
              detail: r.player.you
                ? `${best} straight: ${r.run.map((d) => `${d.opponent} (BOT)`).join(", ")}`
                : `${best} straight against ${handle}`,
              date_label: dayKeyRangeLabel(
                detroitDayKey(dateOf(first)),
                detroitDayKey(dateOf(last)),
              ),
              duel_id: last.id,
            };
          }),
      );
    }
  }

  // Closest duel / biggest blowout: final-score margin (the gap
  // between the two stamped final scores). Closest needs at least
  // two scored finished duels to compare; a blowout needs a real
  // gap above zero. The holder is the duel's winner.
  {
    const scored = finished
      .filter((d) => d.yourScore != null && d.oppScore != null)
      .map((d) => ({
        duel: d,
        margin: tenths(Math.abs((d.yourScore ?? 0) - (d.oppScore ?? 0))),
      }));
    const marginEntry = (c: (typeof scored)[number]) => {
      const w = winnerOf(c.duel);
      const l = loserOf(c.duel);
      const winnerScore =
        c.duel.winner === "you" ? c.duel.yourScore : c.duel.oppScore;
      const loserScore =
        c.duel.winner === "you" ? c.duel.oppScore : c.duel.yourScore;
      return {
        holder_name: w.name,
        holder_you: w.you,
        holder_bot: !w.you,
        value_label: `${c.margin.toFixed(1)} pts`,
        detail: `${label(w.name, w.you)} beat ${label(l.name, l.you)} · final score ${(winnerScore ?? 0).toFixed(1)}–${(loserScore ?? 0).toFixed(1)}`,
        date_label: detroitDateLabel(dateOf(c.duel)),
        duel_id: c.duel.id,
      };
    };
    if (scored.length >= 2) {
      const closest = Math.min(...scored.map((c) => c.margin));
      pushTied(
        "closest",
        "Closest duel",
        scored.filter((c) => c.margin === closest).map(marginEntry),
      );
    }
    if (scored.length >= 1) {
      const biggest = Math.max(...scored.map((c) => c.margin));
      if (biggest > 0) {
        pushTied(
          "blowout",
          "Biggest blowout",
          scored.filter((c) => c.margin === biggest).map(marginEntry),
        );
      }
    }
  }

  // Most duel wins: total finished-duel wins per player. The date
  // and source duel are the holder's most recent win in record
  // order — the win that set the current total.
  {
    const totals = players.map((p) => {
      const mine = duelsOf(p);
      const wins = mine.filter((d) => wonBy(p, d));
      return { player: p, wins, finished: mine.length };
    });
    const best = Math.max(0, ...totals.map((t) => t.wins.length));
    if (best > 0) {
      pushTied(
        "most_wins",
        "Most duel wins",
        totals
          .filter((t) => t.wins.length === best)
          .map((t) => {
            const lastWin = t.wins[t.wins.length - 1] as DuelRow;
            return {
              holder_name: t.player.name,
              holder_you: t.player.you,
              holder_bot: !t.player.you,
              value_label: `${best} win${best === 1 ? "" : "s"}`,
              detail: t.player.you
                ? `${best} win${best === 1 ? "" : "s"} in ${t.finished} finished duel${t.finished === 1 ? "" : "s"}`
                : `${best} win${best === 1 ? "" : "s"} in ${t.finished} finished duel${t.finished === 1 ? "" : "s"} against ${handle}`,
              date_label: detroitDateLabel(dateOf(lastWin)),
              duel_id: lastWin.id,
            };
          }),
      );
    }
  }

  return {
    ok: true,
    handle,
    finished_duels: finished.length,
    void_duels: allDuels.filter((d) => d.status === "void").length,
    live_duels: allDuels.filter(
      (d) => d.status === "open" || d.status === "active",
    ).length,
    entries,
  };
}

// ---------- Weekly Division Ladder (League tab) ----------
// Mon 12:00 AM – Sun 11:59 PM Detroit league weeks on the Bronze ->
// Diamond ladder (pure rules in divisionLogic.ts). The weekly table
// derives from the finished-duel record on every read: you plus the
// six labeled BOT house rivals, weekly points = best-5 finished-duel
// scores, bot points only from real finished duels against you —
// no bot-vs-bot duel or score exists. Green promotion zone = top 2,
// red demotion zone = bottom 2, drawn on the table; bots never take
// a promotion/demotion slot. Only your division moves, at most one
// step per judged week, and only with 3+ finished duels that week —
// a quiet week holds, no punishment for absence.
//
// Judging is lazy and exactly-once, like Daily Pick settlement:
// reading the ladder first judges every elapsed week since the
// anchor week that has no history row yet, oldest first. Each
// week's history insert (unique week_key) and the division update
// land in one batch, so concurrent loads can apply a week-end move
// at most once — the loser’s batch rolls back on the unique index
// and it re-reads the winner’s state. Weeks before the anchor (the
// first week the ladder ever read) are never judged: you start in
// Bronze in the current week. No coins move anywhere here.

const divisionRowSchema = z.object({
  rank: z.number(),
  name: z.string(),
  you: z.boolean(),
  bot: z.boolean(),
  points: z.number(),
  finished: z.number(),
  wins: z.number(),
  losses: z.number(),
  counted_scores: z.array(z.number()),
  uncounted_scores: z.array(z.number().nullable()),
  zone: z.enum(["promotion", "demotion", "none"]),
});

const divisionStateResponse = z.object({
  ok: z.boolean(),
  server_now: z.string(),
  division: z.string(),
  division_index: z.number(),
  next_division: z.string().nullable(),
  prev_division: z.string().nullable(),
  ladder: z.array(z.string()),
  week_key: z.string(), // Monday Detroit day key of the running week
  week_label: z.string(),
  closes_at: z.string(), // next Monday 12:00 AM Detroit (judgement)
  best_n: z.number(),
  min_duels: z.number(),
  rows: z.array(divisionRowSchema),
  your_rank: z.number(),
  your_points: z.number(),
  your_finished: z.number(),
  projected: z.object({
    outcome: z.enum(["promoted", "demoted", "held"]),
    to_division: z.string(),
    reason: z.string(),
  }),
  non_league_finished: z.number(),
  non_league_names: z.array(z.string()),
  live_duels: z.number(),
  void_duels: z.number(),
  history: z.array(
    z.object({
      week_key: z.string(),
      week_label: z.string(),
      from_division: z.string(),
      to_division: z.string(),
      outcome: z.enum(["promoted", "demoted", "held"]),
      rank: z.number(),
      points: z.number(),
      finished_duels: z.number(),
      detail: z.string(),
      judged_at: z.string(),
    }),
  ),
});

type DivisionStateResponse = z.infer<typeof divisionStateResponse>;

const DIVISION_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
function divisionDayLabel(key: string): string {
  const [, m = 1, d = 1] = key.split("-").map(Number);
  return `${DIVISION_MONTHS[m - 1] ?? ""} ${d}`;
}
function divisionWeekLabel(weekKey: string): string {
  return `Mon ${divisionDayLabel(weekKey)} – Sun ${divisionDayLabel(addDaysKey(weekKey, 6))}`;
}

function divisionDuels(allDuels: DuelRow[]): DivisionDuel[] {
  return allDuels.map((d) => ({
    opponent: d.opponent,
    status: d.status,
    winner: d.winner,
    yourScore: d.yourScore,
    oppScore: d.oppScore,
    completedDayKey: d.completedAt ? detroitDayKey(d.completedAt) : null,
  }));
}

// Judge every elapsed league week since the anchor that has no
// history row yet, oldest first, applying each week-end move
// exactly once. Returns the settled division + full history.
async function settleDivisionWeeks(
  ctx: Ctx,
  allDuels: DuelRow[],
  handle: string,
  currentWeekKey: string,
): Promise<{
  division: string;
  history: Array<typeof schema.divisionHistory.$inferSelect>;
}> {
  const db = ctx.db<typeof schema>();
  let stateRows = await db.select().from(schema.divisionState);
  if (stateRows.length === 0) {
    // First read ever: start in Bronze, anchored to the running
    // week. A concurrent first read may win the insert — either
    // way the stored row is the anchor both callers judge from.
    try {
      await db.insert(schema.divisionState).values({
        id: 1,
        division: "Bronze",
        anchorWeekKey: currentWeekKey,
      });
    } catch {
      // Another load anchored the ladder first; re-read below.
    }
    stateRows = await db.select().from(schema.divisionState);
  }
  const state = stateRows[0];
  if (!state) return { division: "Bronze", history: [] };

  const duels = divisionDuels(allDuels);
  const botNames = BOT_LEAGUE_CARDS.map((c) => c.name);
  let division: string = state.division;

  // Elapsed weeks run from the anchor up to (not including) the
  // running week. Cap the walk so a long absence still settles in
  // one read without an unbounded loop.
  for (
    let weekKey = state.anchorWeekKey, guard = 0;
    weekKey < currentWeekKey && guard < 260;
    weekKey = addDaysKey(weekKey, 7), guard++
  ) {
    const judged = await db
      .select()
      .from(schema.divisionHistory)
      .where(eq(schema.divisionHistory.weekKey, weekKey));
    if (judged.length > 0) {
      // Already judged (by an earlier read): the stored division
      // already carries this week's move — but if this call raced
      // the winner, re-read the division so later weeks judge from
      // the settled value, never a stale one.
      const fresh = await db.select().from(schema.divisionState);
      if (fresh[0]) division = fresh[0].division;
      continue;
    }
    const table = divisionTable(duels, botNames, handle, weekKey);
    const decision = divisionDecision(table, division);
    try {
      // Claim first, move second — together: the unique week_key
      // makes this batch the one and only application of the
      // week-end move. A racing read's batch rolls back whole.
      await db.batch([
        db.insert(schema.divisionHistory).values({
          weekKey,
          fromDivision: decision.fromDivision,
          toDivision: decision.toDivision,
          outcome: decision.outcome,
          rank: decision.rank,
          points: decision.points,
          finishedDuels: decision.finished,
          detail: decision.reason,
        }),
        db
          .update(schema.divisionState)
          .set({ division: decision.toDivision, updatedAt: new Date() })
          .where(eq(schema.divisionState.id, 1)),
      ]);
      division = decision.toDivision;
    } catch {
      // Lost the race for this week: the winner's move stands.
      // Re-read the settled division and keep judging later weeks
      // from it.
      const fresh = await db.select().from(schema.divisionState);
      if (fresh[0]) division = fresh[0].division;
    }
  }

  const history = await db
    .select()
    .from(schema.divisionHistory)
    .orderBy(desc(schema.divisionHistory.weekKey))
    .limit(26);
  const fresh = await db.select().from(schema.divisionState);
  return { division: fresh[0]?.division ?? division, history };
}

async function loadDivisionState(ctx: Ctx): Promise<DivisionStateResponse> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const currentWeekKey = leagueWeekKey(detroitDayKey(now));
  const [profileRows, allDuels] = await Promise.all([
    db.select().from(schema.playerProfile),
    db.select().from(schema.duels).orderBy(asc(schema.duels.id)),
  ]);
  const handle = profileRows[0]?.handle?.trim() || "You";
  const { division, history } = await settleDivisionWeeks(
    ctx,
    allDuels,
    handle,
    currentWeekKey,
  );
  const table = divisionTable(
    divisionDuels(allDuels),
    BOT_LEAGUE_CARDS.map((c) => c.name),
    handle,
    currentWeekKey,
  );
  const projected = divisionDecision(table, division);
  const idx = divisionIndex(division);
  const weekEndKey = addDaysKey(currentWeekKey, 6);
  return {
    ok: true,
    server_now: now.toISOString(),
    division,
    division_index: idx,
    next_division: DIVISIONS[idx + 1] ?? null,
    prev_division: DIVISIONS[idx - 1] ?? null,
    ladder: [...DIVISIONS],
    week_key: currentWeekKey,
    week_label: divisionWeekLabel(currentWeekKey),
    closes_at: new Date(
      detroitWallToUtcMs(addDaysKey(currentWeekKey, 7), 0, 0),
    ).toISOString(),
    best_n: DIVISION_BEST_N,
    min_duels: DIVISION_MIN_DUELS,
    rows: table.rows.map((r) => ({
      rank: r.rank,
      name: r.name,
      you: r.you,
      bot: r.bot,
      points: r.points,
      finished: r.finished,
      wins: r.wins,
      losses: r.losses,
      counted_scores: r.countedScores,
      uncounted_scores: r.uncountedScores,
      zone: r.zone,
    })),
    your_rank: table.yourRank,
    your_points: table.yourPoints,
    your_finished: table.yourFinished,
    projected: {
      outcome: projected.outcome,
      to_division: projected.toDivision,
      reason: projected.reason,
    },
    non_league_finished: table.nonLeagueFinished,
    non_league_names: table.nonLeagueNames,
    live_duels: allDuels.filter(
      (d) => d.status === "open" || d.status === "active",
    ).length,
    void_duels: allDuels.filter(
      (d) =>
        d.status === "void" &&
        d.completedAt != null &&
        detroitDayKey(d.completedAt) >= currentWeekKey &&
        detroitDayKey(d.completedAt) <= weekEndKey,
    ).length,
    history: history.map((h) => ({
      week_key: h.weekKey,
      week_label: divisionWeekLabel(h.weekKey),
      from_division: h.fromDivision,
      to_division: h.toDivision,
      outcome: h.outcome,
      rank: h.rank,
      points: h.points,
      finished_duels: h.finishedDuels,
      detail: h.detail,
      judged_at: h.createdAt.toISOString(),
    })),
  };
}

// ---------- Weekend Tournament Gauntlet (Battle tab) ----------
// Fri 12:00 AM – Sun 11:59 PM Detroit, one entry per weekend. The
// 8-slot bracket is you + the six bot rivals seeded from the Power
// Rankings (ranked players in power order, provisional players after
// them in the rankings' own provisional order) + one open slot. ONLY
// the player's path is real: quarterfinal vs the weakest bot seed,
// semifinal vs the middle bot seed, final vs the top bot seed —
// escalating Sprint duels at a fixed 25-coin stake (quarter rule
// applies; win takes the 50 pot as normal, from the bot's real
// stack). The other seeded rivals are shown awaiting; no bot-vs-bot
// score or result exists or is invented. Winning the final pays a
// one-time +50 house champion bonus through the ledger (exactly
// once — gauntlet_bonus_claims' unique weekend_key) and the champion
// entry row is the Gauntlet Champion trophy with its weekend date.
// Lose and the run ends where it ended; a void round (dead tie /
// feed stall / neither tapped) refunds and replays inside the same
// weekend. An unfinished run expires at Sunday midnight Detroit: a
// duel still live then settles normally for its pot, but the run
// cannot advance and no bonus pays — the final's bell must beat
// midnight for the title. Seeds snapshot at entry and never re-seed
// mid-weekend; before Friday the sheet shows projected seeds, a real
// countdown, and last weekend's result. Entry itself moves no
// coins: the 25 escrows when each round's duel starts, exactly once
// per attempt. Gauntlet duels carry no bounty (the stake is exactly
// 25) and no rematch (the bracket is the series).

const GAUNTLET_STAKE = 25;
const GAUNTLET_POT = GAUNTLET_STAKE * 2;
const GAUNTLET_CHAMPION_BONUS = 50;
const GAUNTLET_ROUND_LABELS = ["Quarterfinal", "Semifinal", "Final"] as const;

type GauntletEntryRow = typeof schema.gauntletEntries.$inferSelect;
type GauntletSeed = {
  seed: number;
  name: string;
  you: boolean;
  bot: boolean;
  basis: string;
  power_rank: number | null;
  gp: number;
};

// The gauntlet's clock — real time, always. Every gauntlet window,
// entry, round, and expiry decision reads now through here so the
// Fri–Sun Detroit rules have exactly one time source.
function gauntletNow(): Date {
  return new Date();
}

// The gauntlet window for an instant: during Fri–Sun Detroit the
// current weekend (keyed by its Friday); Mon–Thu the upcoming
// Friday, with last weekend's Friday alongside for its result.
function gauntletWindow(now: Date): {
  todayKey: string;
  isWeekend: boolean;
  fridayKey: string;
  lastFridayKey: string;
  opensAtMs: number;
  closesAtMs: number;
} {
  const todayKey = detroitDayKey(now);
  const dow = new Date(`${todayKey}T00:00:00Z`).getUTCDay(); // Detroit calendar: 0 Sun .. 6 Sat
  const isWeekend = dow === 5 || dow === 6 || dow === 0;
  const fridayKey = isWeekend
    ? addDaysKey(todayKey, dow === 0 ? -2 : 5 - dow)
    : addDaysKey(todayKey, 5 - dow);
  return {
    todayKey,
    isWeekend,
    fridayKey,
    lastFridayKey: addDaysKey(fridayKey, -7),
    opensAtMs: detroitWallToUtcMs(fridayKey, 0, 0),
    closesAtMs: detroitWallToUtcMs(addDaysKey(fridayKey, 3), 0, 0),
  };
}

const GAUNTLET_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
function gauntletDayLabel(key: string): string {
  const [, m = 1, d = 1] = key.split("-").map(Number);
  return `${GAUNTLET_MONTHS[m - 1] ?? ""} ${d}`;
}
function gauntletWeekendLabel(fridayKey: string): string {
  return `Fri ${gauntletDayLabel(fridayKey)} – Sun ${gauntletDayLabel(addDaysKey(fridayKey, 2))}`;
}

// Seeds from the Power Rankings' published order (ranked first by
// power, then provisional closest-to-qualifying first) — the same
// rows the League sheet prints, so a seed can always be checked
// against the rankings. Basis says plainly whether the seed is a
// real power rank or a provisional place.
function gauntletSeeds(
  allDuels: DuelRow[],
  youMmr: number,
  handle: string,
  stacks?: { you: number; bots: Map<string, number> },
): GauntletSeed[] {
  const rankings = powerRankings(allDuels, youMmr, stacks);
  return rankings.rows.map((r, i) => ({
    seed: i + 1,
    name: r.you ? handle : r.name,
    you: r.you,
    bot: r.bot,
    basis:
      r.power_rank != null
        ? `Power #${r.power_rank} · ${r.gp} finished duels`
        : `Provisional · ${r.gp} finished duel${r.gp === 1 ? "" : "s"} (ranked at ${POWER_MIN_GAMES})`,
    power_rank: r.power_rank,
    gp: r.gp,
  }));
}

function parseGauntletSeeds(json: string): GauntletSeed[] {
  try {
    const parsed = JSON.parse(json) as GauntletSeed[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// The player's path through the bracket: weakest bot seed first,
// middle bot seed in the semifinal, top bot seed in the final. The
// remaining three bot seeds are the awaiting slots.
function gauntletPath(seeds: GauntletSeed[]): {
  opponents: GauntletSeed[];
  awaiting: GauntletSeed[];
} {
  const bots = seeds.filter((s) => s.bot).sort((a, b) => a.seed - b.seed);
  const pick = (i: number): GauntletSeed =>
    bots[i] ?? bots[bots.length - 1] ?? seeds[0] ?? {
      seed: 0, name: "Nova", you: false, bot: true,
      basis: "", power_rank: null, gp: 0,
    };
  return {
    opponents: [pick(5), pick(2), pick(0)],
    awaiting: [pick(1), pick(3), pick(4)],
  };
}

function gauntletDuelIds(entry: GauntletEntryRow): Array<number | null> {
  return [entry.qfDuelId, entry.sfDuelId, entry.finalDuelId];
}

// Pay the one-time +50 house champion bonus. The claim insert, the
// wallet credit, the ledger row, and the entry stamp land in one
// batch: a second attempt (reopen, reload, double settle) hits the
// unique weekend_key and the whole batch rolls back, so the bonus
// can never pay twice. Returns true only when this call paid it.
async function payGauntletBonus(
  ctx: Ctx,
  entry: GauntletEntryRow,
): Promise<boolean> {
  if (entry.bonusCoins > 0) return false;
  const db = ctx.db<typeof schema>();
  const walletRows = await db.select().from(schema.wallet);
  const w = walletRows[0];
  if (!w) return false;
  try {
    await db.batch([
      db.insert(schema.gauntletBonusClaims).values({
        weekendKey: entry.weekendKey,
        coins: GAUNTLET_CHAMPION_BONUS,
      }),
      db
        .update(schema.wallet)
        .set({ balance: w.balance + GAUNTLET_CHAMPION_BONUS })
        .where(eq(schema.wallet.id, w.id)),
      db.insert(schema.walletTxns).values({
        type: "gauntlet_bonus",
        amount: GAUNTLET_CHAMPION_BONUS,
        label: `Weekend Gauntlet Champion bonus — ${gauntletWeekendLabel(entry.weekendKey)} (house-paid, once)`,
      }),
      db
        .update(schema.gauntletEntries)
        .set({
          bonusCoins: GAUNTLET_CHAMPION_BONUS,
          updatedAt: new Date(),
        })
        .where(eq(schema.gauntletEntries.id, entry.id)),
    ]);
  } catch {
    // Already claimed — the bonus paid exactly once, earlier.
    if (entry.bonusCoins === 0) {
      await db
        .update(schema.gauntletEntries)
        .set({ bonusCoins: GAUNTLET_CHAMPION_BONUS, updatedAt: new Date() })
        .where(eq(schema.gauntletEntries.id, entry.id));
      entry.bonusCoins = GAUNTLET_CHAMPION_BONUS;
    }
    return false;
  }
  entry.bonusCoins = GAUNTLET_CHAMPION_BONUS;
  ctx.invalidateQueries();
  return true;
}

// Bring a stored entry up to date with its linked duels and the
// clock: wins advance, a loss eliminates, a void round waits to
// replay, the final's bell beating Sunday midnight crowns the
// champion (and pays the bonus once), and an unfinished run with no
// live duel expires once the weekend has closed. A duel still live
// past midnight keeps the entry active until it settles — it pays
// its pot normally, but the run cannot advance past it.
async function reconcileGauntletEntry(
  ctx: Ctx,
  entry: GauntletEntryRow,
  nowMs: number,
): Promise<GauntletEntryRow> {
  const db = ctx.db<typeof schema>();
  if (entry.status === "champion") {
    await payGauntletBonus(ctx, entry);
    return entry;
  }
  if (entry.status === "eliminated" || entry.status === "expired") {
    return entry;
  }
  const closesAtMs = detroitWallToUtcMs(addDaysKey(entry.weekendKey, 3), 0, 0);
  const ids = gauntletDuelIds(entry);
  let status: GauntletEntryRow["status"] = "active";
  let currentRound = entry.currentRound;
  let eliminatedRound: number | null = entry.eliminatedRound;
  let championAt: Date | null = entry.championAt;
  let liveDuel = false;
  for (let round = 0; round < 3; round++) {
    const duelId = ids[round];
    if (duelId == null) {
      currentRound = round;
      break;
    }
    const duel = await loadDuel(ctx, duelId);
    if (!duel) {
      currentRound = round;
      break;
    }
    if (duel.status === "open" || duel.status === "active") {
      liveDuel = true;
      currentRound = round;
      break;
    }
    if (duel.status === "void") {
      currentRound = round; // refunded — the round replays
      break;
    }
    if (duel.winner !== "you") {
      status = "eliminated";
      eliminatedRound = round;
      currentRound = round;
      break;
    }
    if (round === 2) {
      const bellMs =
        duel.sprintEndsAt?.getTime() ?? duel.completedAt?.getTime() ?? nowMs;
      if (bellMs < closesAtMs) {
        status = "champion";
        championAt = duel.completedAt ?? new Date(nowMs);
      } else {
        // The final settled after Sunday midnight: pot paid as
        // normal, but the run expired — no title, no bonus.
        status = "expired";
        eliminatedRound = 2;
      }
      currentRound = 3;
      break;
    }
    currentRound = round + 1;
  }
  if (status === "active" && !liveDuel && nowMs >= closesAtMs) {
    status = "expired";
    eliminatedRound = Math.min(currentRound, 2);
  }
  if (
    status !== entry.status ||
    currentRound !== entry.currentRound ||
    eliminatedRound !== entry.eliminatedRound ||
    (championAt?.getTime() ?? null) !== (entry.championAt?.getTime() ?? null)
  ) {
    await db
      .update(schema.gauntletEntries)
      .set({
        status,
        currentRound,
        eliminatedRound,
        championAt,
        updatedAt: new Date(nowMs),
      })
      .where(eq(schema.gauntletEntries.id, entry.id));
    entry = { ...entry, status, currentRound, eliminatedRound, championAt };
    ctx.invalidateQueries();
  }
  if (entry.status === "champion") await payGauntletBonus(ctx, entry);
  return entry;
}

// Settlement hook (called from autoCompleteDuel's settleMoney for
// kind "gauntlet" only): reconcile the bracket and return the
// plain-words gauntlet note for the settlement message.
async function gauntletAfterDuelSettled(
  ctx: Ctx,
  d: DuelRow,
  status: "completed" | "void",
  winner: string | null,
): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const entries = await db.select().from(schema.gauntletEntries);
  const entry = entries.find((e) => gauntletDuelIds(e).includes(d.id));
  if (!entry) return null;
  const round = gauntletDuelIds(entry).indexOf(d.id);
  const label = GAUNTLET_ROUND_LABELS[round] ?? "Gauntlet";
  const seeds = parseGauntletSeeds(entry.seeds);
  const { opponents } = gauntletPath(seeds);
  const nowMs = gauntletNow().getTime();
  const reconciled = await reconcileGauntletEntry(ctx, entry, nowMs);
  const win = gauntletWindow(new Date(nowMs));
  if (status === "void") {
    return win.isWeekend && win.fridayKey === entry.weekendKey
      ? `Weekend Gauntlet ${label.toLowerCase()} voided — stake refunded, replay the round before Sunday midnight Detroit. Your entry stands.`
      : `Weekend Gauntlet ${label.toLowerCase()} voided — stake refunded. The weekend has closed, so the run expires with no bonus.`;
  }
  if (winner !== "you") {
    return `Weekend Gauntlet run ended in the ${label.toLowerCase()} vs ${d.opponent} (BOT) — the bracket shows where it ended. One entry per weekend; the next gauntlet opens Friday.`;
  }
  if (round < 2) {
    const next = opponents[round + 1];
    return win.isWeekend && win.fridayKey === entry.weekendKey
      ? `Weekend Gauntlet ${label.toLowerCase()} won — the ${(GAUNTLET_ROUND_LABELS[round + 1] ?? "next round").toLowerCase()} vs ${next?.name ?? "the next seed"} (BOT) is next, same ${GAUNTLET_STAKE}-coin stake, any time before Sunday midnight Detroit.`
      : `Weekend Gauntlet ${label.toLowerCase()} won after the weekend closed — the pot is yours, but the run expires here with no bonus.`;
  }
  if (reconciled.status === "champion") {
    return `GAUNTLET CHAMPION — you beat the top seed ${d.opponent} (BOT) in the final. The ${GAUNTLET_POT}-coin pot plus the one-time +${GAUNTLET_CHAMPION_BONUS} house champion bonus are in your wallet, and the Gauntlet Champion trophy (${gauntletWeekendLabel(entry.weekendKey)}) is on your shelf.`;
  }
  return `Weekend Gauntlet final won after Sunday midnight — the ${GAUNTLET_POT}-coin pot is yours, but the run expired at midnight, so no champion bonus. The bell has to beat midnight for the title.`;
}

const gauntletSeedSchema = z.object({
  seed: z.number(),
  name: z.string(),
  you: z.boolean(),
  bot: z.boolean(),
  basis: z.string(),
  power_rank: z.number().nullable(),
  gp: z.number(),
});

const gauntletStateResponse = z.object({
  ok: z.boolean(),
  server_now: z.string(),
  phase: z.enum(["countdown", "open"]),
  weekend_key: z.string(),
  weekend_label: z.string(),
  opens_at: z.string(),
  closes_at: z.string(),
  stake: z.number(),
  pot: z.number(),
  champion_bonus: z.number(),
  balance: z.number(),
  quarter_required: z.number(),
  eligible: z.boolean(),
  eligibility_note: z.string().nullable(),
  seeds_projected: z.boolean(),
  seeds: z.array(gauntletSeedSchema),
  path: z.array(
    z.object({
      round: z.number(),
      label: z.string(),
      opponent: z.string(),
      opponent_seed: z.number(),
      opponent_basis: z.string(),
      state: z.enum(["won", "lost", "live", "ready", "locked", "void", "expired"]),
      duel_id: z.number().nullable(),
      your_points: z.number().nullable(),
      opp_points: z.number().nullable(),
    }),
  ),
  awaiting: z.array(gauntletSeedSchema),
  // Scouting path (read-only): one card per seeded bot rival from
  // the real record only — published habit, today's bank, average
  // duel score (the Power Rankings' average, null with no scored
  // meetings, never zero-filled), your head-to-head W–L and last
  // meeting, and power rank. path_line is one plain-words line
  // from the path rivals' real averages ordered QF → SF → Final,
  // naming any round whose rival has no history instead of
  // inventing an average. No projection, no win %.
  scouting: z.array(
    z.object({
      name: z.string(),
      style: z.string(),
      habit: z.string(),
      bank_remaining: z.number(),
      bank_total: z.number(),
      stack: z.number(),
      avg_score: z.number().nullable(),
      scored_games: z.number(),
      meetings: z.number(),
      your_wins: z.number(),
      your_losses: z.number(),
      last_meeting: z
        .object({
          you_won: z.boolean(),
          your_points: z.number().nullable(),
          opp_points: z.number().nullable(),
          your_score: z.number().nullable(),
          opp_score: z.number().nullable(),
          kind: z.string(),
          wager: z.number(),
          at: z.string(),
        })
        .nullable(),
      power_rank: z.number().nullable(),
    }),
  ),
  path_line: z.string(),
  entry: z
    .object({
      weekend_key: z.string(),
      status: z.string(),
      current_round: z.number(),
      entered_at: z.string(),
      champion_at: z.string().nullable(),
      bonus_coins: z.number(),
    })
    .nullable(),
  last_weekend: z
    .object({
      weekend_key: z.string(),
      weekend_label: z.string(),
      status: z.string(),
      detail: z.string(),
      bonus_coins: z.number(),
    })
    .nullable(),
  trophies: z.array(
    z.object({
      weekend_key: z.string(),
      weekend_label: z.string(),
      champion_at: z.string().nullable(),
      bonus_coins: z.number(),
    }),
  ),
});

type GauntletStateResponse = z.infer<typeof gauntletStateResponse>;

async function loadGauntletState(ctx: Ctx): Promise<GauntletStateResponse> {
  const db = ctx.db<typeof schema>();
  const now = gauntletNow();
  const nowMs = now.getTime();
  const win = gauntletWindow(now);
  const { wallets } = await ensureTitleFoundation(ctx);
  const [walletRows, profileRows, allDuels, player] = await Promise.all([
    db.select().from(schema.wallet),
    db.select().from(schema.playerProfile),
    db.select().from(schema.duels).orderBy(asc(schema.duels.id)),
    playerCrownStack(ctx),
  ]);
  const balance = walletRows[0]?.balance ?? 0;
  const youMmr = walletRows[0]?.mmr ?? 1000;
  const handle = profileRows[0]?.handle?.trim() || "You";
  let entries = await db
    .select()
    .from(schema.gauntletEntries)
    .orderBy(asc(schema.gauntletEntries.id));
  // Reconcile the current and last weekends (expiry, advancement,
  // and the exactly-once bonus safety net) before reading them.
  for (const key of [win.fridayKey, win.lastFridayKey]) {
    const found = entries.find((e) => e.weekendKey === key);
    if (found) {
      const reconciled = await reconcileGauntletEntry(ctx, found, nowMs);
      entries = entries.map((e) => (e.id === found.id ? reconciled : e));
    }
  }
  const entry = win.isWeekend
    ? (entries.find((e) => e.weekendKey === win.fridayKey) ?? null)
    : null;
  const lastEntry =
    entries.find((e) => e.weekendKey === win.lastFridayKey) ?? null;
  const storedSeeds = entry ? parseGauntletSeeds(entry.seeds) : [];
  const seedsProjected = storedSeeds.length === 0;
  const seeds = seedsProjected
    ? gauntletSeeds(allDuels, youMmr, handle, {
        you: player.stack,
        bots: new Map(wallets.map((w) => [w.name, w.stack])),
      })
    : storedSeeds;
  const { opponents, awaiting } = gauntletPath(seeds);
  const duelById = new Map(allDuels.map((d) => [d.id, d]));
  const path = opponents.map((opp, round) => {
    const duelId = entry ? (gauntletDuelIds(entry)[round] ?? null) : null;
    const duel = duelId != null ? duelById.get(duelId) : undefined;
    let state: GauntletStateResponse["path"][number]["state"] = "locked";
    if (duel) {
      if (duel.status === "open" || duel.status === "active") state = "live";
      else if (duel.status === "void") state = "void";
      else if (duel.winner === "you") state = "won";
      else state = "lost";
    } else if (entry?.status === "active" && entry.currentRound === round) {
      state = "ready";
    } else if (
      entry?.status === "expired" &&
      entry.eliminatedRound === round
    ) {
      state = "expired";
    }
    return {
      round,
      label: GAUNTLET_ROUND_LABELS[round] ?? `Round ${round + 1}`,
      opponent: opp.name,
      opponent_seed: opp.seed,
      opponent_basis: opp.basis,
      state,
      duel_id: duelId,
      your_points: duel?.yourPoints ?? null,
      opp_points: duel?.oppPoints ?? null,
    };
  });
  const quarterRequired = quarterRequirement(GAUNTLET_STAKE);
  const eligible = balance >= GAUNTLET_STAKE && quarterRuleOk(balance, GAUNTLET_STAKE);
  const eligibilityNote =
    balance < GAUNTLET_STAKE
      ? `The ${GAUNTLET_STAKE}-coin stake needs ${GAUNTLET_STAKE} free coins — you have ${balance.toLocaleString()} free. Win a duel or sell BTC to refill; no entry is taken until you can stake.`
      : !quarterRuleOk(balance, GAUNTLET_STAKE)
        ? `Quarter rule: a ${GAUNTLET_STAKE}-coin stake needs ${quarterRequired.toLocaleString()} coins in your wallet (stake at most 25% of your wallet) — you have ${balance.toLocaleString()} free. No entry is taken until you clear it.`
        : null;
  const lastDetail = (e: GauntletEntryRow): string => {
    if (e.status === "champion")
      return `Gauntlet Champion — final won, +${e.bonusCoins || GAUNTLET_CHAMPION_BONUS} house bonus paid once. Trophy on your shelf.`;
    if (e.status === "eliminated")
      return `Run ended in the ${(GAUNTLET_ROUND_LABELS[e.eliminatedRound ?? 0] ?? "quarterfinal").toLowerCase()} — stake lost as in any duel, no bonus.`;
    if (e.status === "expired")
      return "Expired unfinished at Sunday midnight Detroit — no bonus.";
    return "A duel from last weekend is still settling — its pot pays normally, no bonus.";
  };
  // Scouting cards for every seeded bot rival, from the real
  // record only. Average duel score is the Power Rankings' own
  // average (finished meetings' stamped scores); a rival with no
  // scored meetings carries null — shown as no-history, never 0.
  const meta = duelMeta(allDuels, balance, wallets);
  const rankings = powerRankings(allDuels, youMmr, {
    you: player.stack,
    bots: new Map(wallets.map((w) => [w.name, w.stack])),
  });
  const scouting = seeds
    .filter((s) => s.bot)
    .map((s) => {
      const rival = meta.rivals.find(
        (r) => r.name.trim().toLowerCase() === s.name.trim().toLowerCase(),
      );
      const powerRow = rankings.rows.find(
        (r) => !r.you && r.name.trim().toLowerCase() === s.name.trim().toLowerCase(),
      );
      const meetings = vsOpponent(allDuels, s.name);
      const last = meetings[meetings.length - 1];
      const yourWins = meetings.filter((d) => d.winner === "you").length;
      return {
        name: s.name,
        style: rival?.style ?? botStyleFor(s.name).style,
        habit: rival?.habit ?? botStyleFor(s.name).habit,
        bank_remaining: rival?.bank_remaining ?? BOT_DAILY_BANK,
        bank_total: rival?.bank_total ?? BOT_DAILY_BANK,
        stack: rival?.stack ?? 0,
        avg_score: powerRow?.avg_score ?? null,
        scored_games: powerRow?.scored_games ?? 0,
        meetings: meetings.length,
        your_wins: yourWins,
        your_losses: meetings.length - yourWins,
        last_meeting: last
          ? {
              you_won: last.winner === "you",
              your_points: last.yourPoints,
              opp_points: last.oppPoints,
              your_score: last.yourScore,
              opp_score: last.oppScore,
              kind: last.kind,
              wager: last.wager,
              at: (last.completedAt ?? last.createdAt).toISOString(),
            }
          : null,
        power_rank: powerRow?.power_rank ?? s.power_rank,
      };
    });
  // One plain-words path line from the real averages, QF → SF →
  // Final. A round whose rival has no scored history says so for
  // that round; no average is invented and no win % is projected.
  const scoutOf = (name: string) =>
    scouting.find((x) => x.name.trim().toLowerCase() === name.trim().toLowerCase());
  const roundShort = ["QF", "SF", "Final"];
  const pathParts = opponents.map((opp, i) => {
    const avg = scoutOf(opp.name)?.avg_score ?? null;
    return avg != null
      ? `${roundShort[i] ?? `Round ${i + 1}`} avg ${avg.toFixed(1)}`
      : `${roundShort[i] ?? `Round ${i + 1}`} vs ${opp.name} — no history yet`;
  });
  const pathAvgs = opponents.map((opp) => scoutOf(opp.name)?.avg_score ?? null);
  const allKnown = pathAvgs.every((a) => a != null);
  const harderEachRound =
    allKnown &&
    (pathAvgs[0] ?? 0) <= (pathAvgs[1] ?? 0) &&
    (pathAvgs[1] ?? 0) <= (pathAvgs[2] ?? 0) &&
    (pathAvgs[2] ?? 0) > (pathAvgs[0] ?? 0);
  const toughestIdx = allKnown
    ? pathAvgs.indexOf(Math.max(...pathAvgs.map((a) => a ?? 0)))
    : -1;
  const pathLine = harderEachRound
    ? `Your path gets harder each round: ${pathParts.join(" → ")} — the final is your toughest test. Averages are each rival's real average duel score against you; no win % is projected.`
    : allKnown
      ? `Your path by real average duel score: ${pathParts.join(" → ")} — the ${(GAUNTLET_ROUND_LABELS[toughestIdx] ?? "final").toLowerCase()} is your toughest test on the record. No win % is projected.`
      : `Your path: ${pathParts.join(" → ")}. Rounds with no history have no average to show — nothing is projected or zero-filled.`;
  return {
    ok: true,
    server_now: now.toISOString(),
    phase: win.isWeekend ? "open" : "countdown",
    weekend_key: win.fridayKey,
    weekend_label: gauntletWeekendLabel(win.fridayKey),
    opens_at: new Date(win.opensAtMs).toISOString(),
    closes_at: new Date(win.closesAtMs).toISOString(),
    stake: GAUNTLET_STAKE,
    pot: GAUNTLET_POT,
    champion_bonus: GAUNTLET_CHAMPION_BONUS,
    balance,
    quarter_required: quarterRequired,
    eligible,
    eligibility_note: eligibilityNote,
    seeds_projected: seedsProjected,
    seeds,
    path,
    awaiting,
    scouting,
    path_line: pathLine,
    entry: entry
      ? {
          weekend_key: entry.weekendKey,
          status: entry.status,
          current_round: entry.currentRound,
          entered_at: entry.createdAt.toISOString(),
          champion_at: entry.championAt ? entry.championAt.toISOString() : null,
          bonus_coins: entry.bonusCoins,
        }
      : null,
    last_weekend: lastEntry
      ? {
          weekend_key: lastEntry.weekendKey,
          weekend_label: gauntletWeekendLabel(lastEntry.weekendKey),
          status: lastEntry.status,
          detail: lastDetail(lastEntry),
          bonus_coins: lastEntry.bonusCoins,
        }
      : null,
    trophies: entries
      .filter((e) => e.status === "champion")
      .sort((a, b) => b.weekendKey.localeCompare(a.weekendKey))
      .map((e) => ({
        weekend_key: e.weekendKey,
        weekend_label: gauntletWeekendLabel(e.weekendKey),
        champion_at: e.championAt ? e.championAt.toISOString() : null,
        bonus_coins: e.bonusCoins,
      })),
  };
}

// ---------- Week in the League recap (League tab) -----------------
// One League row opens a bottom sheet recapping a COMPLETED
// Mon–Sun Detroit week (the most recent one by default; a switcher
// reads earlier completed weeks). Everything derives read-only
// from the stored record: finished duels, the wallet ledger, Daily
// Pick rows, the play streak, gauntlet entries, and judged
// division history. This loader writes NOTHING and moves no
// coins: lazy judging/settlement stays with the existing
// getDivisionState / getGauntletState / getDailyPick reads (the
// client only asks for the recap after those have landed), so
// opening the sheet can never double-pay or double-move anything.
//
// Award rules, printed in the sheet: margin awards use points
// margins when the week's finished duels carry points, else score
// margins — never mixed, and the basis is labeled. Top Coin Mover
// is net POT-STAKE coins across finished duels (winner nets the
// loser's stake; free comeback/title duels net 0; bounties and
// house bonuses are excluded and labeled as such). An award with
// no qualifying data is omitted entirely, never zero-filled.

const weekRecapResponse = z.object({
  ok: z.boolean(),
  server_now: z.string(),
  today_key: z.string(),
  handle: z.string(),
  week_key: z.string(), // Monday Detroit day key of the recapped week
  week_label: z.string(),
  is_latest_completed: z.boolean(),
  weeks: z.array(
    z.object({
      week_key: z.string(),
      week_label: z.string(),
      finished_duels: z.number(),
    }),
  ),
  finished_duels: z.number(),
  void_duels: z.number(),
  gauntlet: z.object({
    weekend_key: z.string(),
    weekend_label: z.string(),
    status: z.enum(["champion", "eliminated", "expired", "active", "no_entry"]),
    headline: z.string(),
    detail: z.string(),
    bonus_coins: z.number(),
  }),
  division: z.object({
    judged: z.boolean(),
    headline: z.string(),
    detail: z.string(),
    from_division: z.string().nullable(),
    to_division: z.string().nullable(),
    outcome: z.enum(["promoted", "demoted", "held"]).nullable(),
    rank: z.number().nullable(),
    points: z.number().nullable(),
    finished_duels: z.number().nullable(),
  }),
  awards: z.array(
    z.object({
      key: z.enum(["blowout", "closest", "coin_mover", "most_wins"]),
      title: z.string(),
      headline: z.string(),
      detail: z.string(),
      value_label: z.string(),
    }),
  ),
  kass: z.object({
    wins: z.number(),
    losses: z.number(),
    coins_in: z.number(),
    coins_out: z.number(),
    coins_net: z.number(),
    ledger_rows: z.number(),
    daily_pick_made: z.number(),
    daily_pick_correct: z.number(),
    daily_pick_missed: z.number(),
    daily_pick_unsettled: z.number(),
    daily_pick_reward_coins: z.number(),
    streak_days_now: z.number(),
    streak_played_today: z.boolean(),
    streak_at_risk: z.boolean(),
  }),
  preview: z.object({
    season: z
      .object({
        season: z.number(),
        end_day: z.string(),
        end_label: z.string(),
        days_left_including_today: z.number(),
        ended: z.boolean(),
      })
      .nullable(),
    defense: z
      .object({
        due_label: z.string(),
        deadline_label: z.string().nullable(),
        challenger_name: z.string().nullable(),
      })
      .nullable(),
    gauntlet: z.object({
      weekend_label: z.string(),
      phase: z.enum(["countdown", "open"]),
    }),
  }),
});

type WeekRecapResponse = z.infer<typeof weekRecapResponse>;

const RECAP_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function recapDayLabel(key: string): string {
  const dow = new Date(`${key}T00:00:00Z`).getUTCDay();
  return `${RECAP_WEEKDAYS[dow] ?? ""} ${divisionDayLabel(key)}`;
}
function recapNum(n: number): string {
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}
function recapSigned(n: number): string {
  return `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toLocaleString()}`;
}

async function loadWeekRecap(
  ctx: Ctx,
  requestedWeekKey: string | undefined,
): Promise<WeekRecapResponse> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const todayKey = detroitDayKey(now);
  const currentWeekKey = leagueWeekKey(todayKey);
  const latestCompletedKey = addDaysKey(currentWeekKey, -7);

  const [
    profileRows,
    allDuels,
    ledgerRows,
    pickRows,
    gauntletRows,
    divisionHistoryRows,
    divisionStateRows,
    seasonRows,
    titleRows,
    streak,
  ] = await Promise.all([
    db.select().from(schema.playerProfile),
    db.select().from(schema.duels).orderBy(asc(schema.duels.id)),
    db.select().from(schema.walletTxns).orderBy(asc(schema.walletTxns.id)),
    db.select().from(schema.dailyPicks).orderBy(asc(schema.dailyPicks.id)),
    db.select().from(schema.gauntletEntries).orderBy(asc(schema.gauntletEntries.id)),
    db.select().from(schema.divisionHistory).orderBy(asc(schema.divisionHistory.weekKey)),
    db.select().from(schema.divisionState),
    db.select().from(schema.seasons).orderBy(asc(schema.seasons.id)),
    db.select().from(schema.titleState),
    // Read-only walk: a bridgeable head gap counts virtually,
    // nothing is recorded or consumed by opening the recap.
    computeStreak(ctx, false),
  ]);
  const handle = profileRows[0]?.handle?.trim() || "You";
  const playerLabel = (name: string, you: boolean) =>
    you ? handle : `${name} (BOT)`;

  // Switcher range: from the earliest week the record touches to
  // the most recent completed week, newest first, capped at a
  // year of weeks. A week with no duels still lists — it reads
  // plainly in the sheet, never invented.
  const recordDayKeys: string[] = [];
  for (const t of ledgerRows) recordDayKeys.push(detroitDayKey(t.createdAt));
  for (const d of allDuels) {
    recordDayKeys.push(detroitDayKey(d.createdAt));
    if (d.completedAt) recordDayKeys.push(detroitDayKey(d.completedAt));
  }
  for (const p of pickRows) recordDayKeys.push(p.dayKey);
  for (const e of gauntletRows) recordDayKeys.push(e.weekendKey);
  for (const h of divisionHistoryRows) recordDayKeys.push(h.weekKey);
  if (divisionStateRows[0]) recordDayKeys.push(divisionStateRows[0].anchorWeekKey);
  if (profileRows[0]) recordDayKeys.push(detroitDayKey(profileRows[0].createdAt));
  for (const s of seasonRows) recordDayKeys.push(s.startDayKey);
  const earliestWeekKey = recordDayKeys.length
    ? leagueWeekKey(recordDayKeys.sort()[0] ?? latestCompletedKey)
    : latestCompletedKey;
  const switcherStart =
    earliestWeekKey > addDaysKey(latestCompletedKey, -51 * 7)
      ? earliestWeekKey
      : addDaysKey(latestCompletedKey, -51 * 7);

  const finishedInWeek = (weekKey: string) => {
    const endKey = addDaysKey(weekKey, 6);
    return completedDuels(allDuels).filter((d) => {
      if (!d.completedAt) return false;
      const k = detroitDayKey(d.completedAt);
      return k >= weekKey && k <= endKey;
    });
  };
  const weeks: WeekRecapResponse["weeks"] = [];
  for (
    let k = latestCompletedKey;
    k >= switcherStart && weeks.length < 52;
    k = addDaysKey(k, -7)
  ) {
    weeks.push({
      week_key: k,
      week_label: divisionWeekLabel(k),
      finished_duels: finishedInWeek(k).length,
    });
  }
  if (weeks.length === 0) {
    weeks.push({
      week_key: latestCompletedKey,
      week_label: divisionWeekLabel(latestCompletedKey),
      finished_duels: finishedInWeek(latestCompletedKey).length,
    });
  }

  // Only a completed Monday can be recapped; anything else (the
  // running week, a malformed key) falls back to the most recent
  // completed week rather than recapping an unfinished one.
  const requested =
    requestedWeekKey &&
    /^\d{4}-\d{2}-\d{2}$/.test(requestedWeekKey) &&
    leagueWeekKey(requestedWeekKey) === requestedWeekKey &&
    requestedWeekKey <= latestCompletedKey &&
    requestedWeekKey >= switcherStart
      ? requestedWeekKey
      : latestCompletedKey;
  const weekKey = requested;
  const weekEndKey = addDaysKey(weekKey, 6);
  const inWeek = (dayKey: string) => dayKey >= weekKey && dayKey <= weekEndKey;

  const finished = finishedInWeek(weekKey);
  const voidDuels = allDuels.filter(
    (d) =>
      d.status === "void" &&
      d.completedAt != null &&
      inWeek(detroitDayKey(d.completedAt)),
  ).length;
  const wins = finished.filter((d) => d.winner === "you").length;
  const losses = finished.length - wins;

  // --- Gauntlet result for that weekend (Fri = Monday + 4) ---
  const fridayKey = addDaysKey(weekKey, 4);
  const gauntletEntry = gauntletRows.find((e) => e.weekendKey === fridayKey);
  const duelById = new Map(allDuels.map((d) => [d.id, d]));
  const duelScoreLabel = (d: DuelRow): string | null => {
    if (d.yourPoints != null && d.oppPoints != null) {
      const fmt = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${recapNum(Math.abs(n))}`;
      return `${fmt(d.yourPoints)} to ${fmt(d.oppPoints)} points`;
    }
    if (d.yourScore != null && d.oppScore != null) {
      return `${recapNum(d.yourScore)} to ${recapNum(d.oppScore)} score`;
    }
    return null;
  };
  let gauntlet: WeekRecapResponse["gauntlet"];
  if (!gauntletEntry) {
    gauntlet = {
      weekend_key: fridayKey,
      weekend_label: gauntletWeekendLabel(fridayKey),
      status: "no_entry",
      headline: "No entry",
      detail: `No gauntlet entry on record for ${gauntletWeekendLabel(fridayKey)}, and no champion is named: only your bracket path is tracked, so the record can't prove one.`,
      bonus_coins: 0,
    };
  } else if (gauntletEntry.status === "champion") {
    const finalDuel =
      gauntletEntry.finalDuelId != null
        ? duelById.get(gauntletEntry.finalDuelId)
        : undefined;
    const score = finalDuel ? duelScoreLabel(finalDuel) : null;
    gauntlet = {
      weekend_key: fridayKey,
      weekend_label: gauntletWeekendLabel(fridayKey),
      status: "champion",
      headline: `${handle} — Gauntlet Champion`,
      detail: `Final won${finalDuel ? ` vs ${finalDuel.opponent} (BOT)` : ""}${score ? `, ${score}` : ""}. Champion bonus stamped on the entry: ${gauntletEntry.bonusCoins} coins.`,
      bonus_coins: gauntletEntry.bonusCoins,
    };
  } else if (gauntletEntry.status === "eliminated" || gauntletEntry.status === "expired") {
    const round = Math.min(gauntletEntry.eliminatedRound ?? 0, 2);
    const roundLabel = (GAUNTLET_ROUND_LABELS[round] ?? "Quarterfinal").toLowerCase();
    const roundDuelId = gauntletDuelIds(gauntletEntry)[round];
    const roundDuel = roundDuelId != null ? duelById.get(roundDuelId) : undefined;
    const score = roundDuel ? duelScoreLabel(roundDuel) : null;
    gauntlet = {
      weekend_key: fridayKey,
      weekend_label: gauntletWeekendLabel(fridayKey),
      status: gauntletEntry.status,
      headline:
        gauntletEntry.status === "eliminated"
          ? `Run ended in the ${roundLabel}`
          : `Run expired in the ${roundLabel}`,
      detail: `${gauntletEntry.status === "eliminated" ? `Lost the ${roundLabel}` : `Unfinished at Sunday midnight in the ${roundLabel}`}${roundDuel ? ` vs ${roundDuel.opponent} (BOT)` : ""}${score ? `, ${score}` : ""}. No champion is named — only your bracket path is tracked, so the record can't prove one.`,
      bonus_coins: gauntletEntry.bonusCoins,
    };
  } else {
    gauntlet = {
      weekend_key: fridayKey,
      weekend_label: gauntletWeekendLabel(fridayKey),
      status: "active",
      headline: "Run still marked active on the record",
      detail: `The ${gauntletWeekendLabel(fridayKey)} entry hasn't reconciled to a final state yet, so no result is claimed here.`,
      bonus_coins: gauntletEntry.bonusCoins,
    };
  }

  // --- Division outcome (judged history only, never guessed) ---
  const judged = divisionHistoryRows.find((h) => h.weekKey === weekKey);
  const anchorWeekKey = divisionStateRows[0]?.anchorWeekKey ?? null;
  const division: WeekRecapResponse["division"] = judged
    ? {
        judged: true,
        headline: `${judged.toDivision} — ${
          judged.outcome === "promoted"
            ? "promoted"
            : judged.outcome === "demoted"
              ? "relegated"
              : "stayed"
        }`,
        detail: `#${judged.rank} of 7 · best-5 score ${recapNum(judged.points)} pts · ${judged.finishedDuels} finished duel${judged.finishedDuels === 1 ? "" : "s"}${judged.fromDivision !== judged.toDivision ? ` · ${judged.fromDivision} → ${judged.toDivision}` : ""}. ${judged.detail}`,
        from_division: judged.fromDivision,
        to_division: judged.toDivision,
        outcome: judged.outcome,
        rank: judged.rank,
        points: judged.points,
        finished_duels: judged.finishedDuels,
      }
    : {
        judged: false,
        headline: "No judged division outcome",
        detail:
          anchorWeekKey == null
            ? "The division ladder has no judged history on record, so no outcome is claimed for this week."
            : weekKey < anchorWeekKey
              ? `The ladder started judging with the week of ${divisionWeekLabel(anchorWeekKey)} — weeks before that were never judged, so no outcome is claimed for this week.`
              : "No judged history row exists for this week yet, so no outcome is claimed here.",
        from_division: null,
        to_division: null,
        outcome: null,
        rank: null,
        points: null,
        finished_duels: null,
      };

  // --- Weekly awards (only when the data qualifies) ---
  const awards: WeekRecapResponse["awards"] = [];
  const winnerOf = (d: DuelRow) =>
    d.winner === "you"
      ? { name: handle, you: true }
      : { name: d.opponent, you: false };
  const loserOf = (d: DuelRow) =>
    d.winner === "you"
      ? { name: d.opponent, you: false }
      : { name: handle, you: true };

  // Margin awards: points basis when the week's finished duels
  // carry points, else score basis. The two scales never mix.
  const pointsDuels = finished.filter(
    (d) => d.yourPoints != null && d.oppPoints != null,
  );
  const scoreDuels = finished.filter(
    (d) => d.yourScore != null && d.oppScore != null,
  );
  const marginBasis: "points" | "score" | null =
    pointsDuels.length > 0 ? "points" : scoreDuels.length > 0 ? "score" : null;
  if (marginBasis) {
    const candidates = (marginBasis === "points" ? pointsDuels : scoreDuels).map(
      (d) => ({
        duel: d,
        margin:
          Math.round(
            Math.abs(
              marginBasis === "points"
                ? (d.yourPoints ?? 0) - (d.oppPoints ?? 0)
                : (d.yourScore ?? 0) - (d.oppScore ?? 0),
            ) * 10,
          ) / 10,
      }),
    );
    const marginUnit = marginBasis === "points" ? "points" : "score points";
    const marginDetail = (c: (typeof candidates)[number]) => {
      const w = winnerOf(c.duel);
      const l = loserOf(c.duel);
      const day = c.duel.completedAt
        ? recapDayLabel(detroitDayKey(c.duel.completedAt))
        : "";
      return `${playerLabel(w.name, w.you)} beat ${playerLabel(l.name, l.you)} by ${recapNum(c.margin)} ${marginUnit} (duel #${c.duel.id}${day ? `, ${day}` : ""})`;
    };
    const biggest = Math.max(...candidates.map((c) => c.margin));
    if (biggest > 0) {
      const tied = candidates.filter((c) => c.margin === biggest);
      awards.push({
        key: "blowout",
        title: "Biggest Blowout",
        headline: [
          ...new Set(
            tied.map((c) => {
              const w = winnerOf(c.duel);
              return playerLabel(w.name, w.you);
            }),
          ),
        ].join(" · "),
        detail: `${tied.map(marginDetail).join("; ")}. ${marginBasis === "points" ? "Points margin" : "Score margin — no points stored on that week's finished duels"}.`,
        value_label: `${recapNum(biggest)} ${marginBasis === "points" ? "pts" : "score"}`,
      });
    }
    // Closest needs at least two comparable duels — with one duel
    // there is no "closest" to name beyond the blowout itself.
    if (candidates.length >= 2) {
      const closest = Math.min(...candidates.map((c) => c.margin));
      const tied = candidates.filter((c) => c.margin === closest);
      awards.push({
        key: "closest",
        title: "Closest Duel",
        headline: [
          ...new Set(
            tied.map((c) => {
              const w = winnerOf(c.duel);
              return playerLabel(w.name, w.you);
            }),
          ),
        ].join(" · "),
        detail: `${tied.map(marginDetail).join("; ")}. ${marginBasis === "points" ? "Points margin" : "Score margin — no points stored on that week's finished duels"}.`,
        value_label: `${recapNum(closest)} ${marginBasis === "points" ? "pts" : "score"}`,
      });
    }
  }

  // Top Coin Mover: net pot-stake coins. Free duels net 0;
  // bounties and house bonuses never enter this number.
  const netByPlayer = new Map<string, { name: string; you: boolean; net: number }>();
  const addNet = (name: string, you: boolean, delta: number) => {
    const key = you ? "__you" : name.trim().toLowerCase();
    const row = netByPlayer.get(key) ?? { name, you, net: 0 };
    row.net += delta;
    netByPlayer.set(key, row);
  };
  for (const d of finished) {
    if (d.kind === "comeback" || d.kind === "title" || d.wager === 0) {
      addNet(handle, true, 0);
      addNet(d.opponent, false, 0);
      continue;
    }
    const botStake = d.opponentEscrow > 0 ? d.opponentEscrow : d.wager;
    if (d.winner === "you") {
      addNet(handle, true, botStake);
      addNet(d.opponent, false, -botStake);
    } else {
      addNet(handle, true, -d.wager);
      addNet(d.opponent, false, d.wager);
    }
  }
  const netRows = [...netByPlayer.values()];
  const topNet = netRows.length ? Math.max(...netRows.map((r) => r.net)) : 0;
  if (topNet > 0) {
    const tied = netRows.filter((r) => r.net === topNet);
    awards.push({
      key: "coin_mover",
      title: "Top Coin Mover",
      headline: tied.map((r) => playerLabel(r.name, r.you)).join(" · "),
      detail: `Net ${recapSigned(topNet)} wager coins across that week's finished duels — pot stakes only; bounties and house bonuses excluded.${tied.length > 1 ? " Tied." : ""}`,
      value_label: `${recapSigned(topNet)} coins`,
    });
  }

  // Most Duel Wins, ties named honestly, omitted on zero wins.
  const winsByPlayer = new Map<string, { name: string; you: boolean; wins: number; finished: number }>();
  for (const d of finished) {
    const sides = [
      { name: handle, you: true, won: d.winner === "you" },
      { name: d.opponent, you: false, won: d.winner === "opponent" },
    ];
    for (const s of sides) {
      const key = s.you ? "__you" : s.name.trim().toLowerCase();
      const row = winsByPlayer.get(key) ?? { name: s.name, you: s.you, wins: 0, finished: 0 };
      row.finished += 1;
      if (s.won) row.wins += 1;
      winsByPlayer.set(key, row);
    }
  }
  const winRows = [...winsByPlayer.values()];
  const topWins = winRows.length ? Math.max(...winRows.map((r) => r.wins)) : 0;
  if (topWins > 0) {
    const tied = winRows.filter((r) => r.wins === topWins);
    awards.push({
      key: "most_wins",
      title: "Most Duel Wins",
      headline: tied.map((r) => playerLabel(r.name, r.you)).join(" · "),
      detail: `${tied
        .map(
          (r) =>
            `${playerLabel(r.name, r.you)}: ${r.wins} win${r.wins === 1 ? "" : "s"} in ${r.finished} finished duel${r.finished === 1 ? "" : "s"}`,
        )
        .join("; ")} that week.${tied.length > 1 ? " Tied." : ""}`,
      value_label: `${topWins} win${topWins === 1 ? "" : "s"}`,
    });
  }

  // --- Kass's week line (ledger reconciles row for row) ---
  const weekLedger = ledgerRows.filter((t) => inWeek(detroitDayKey(t.createdAt)));
  const coinsIn = weekLedger.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0);
  const coinsOut = weekLedger.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0);
  const weekPicks = pickRows.filter((p) => inWeek(p.dayKey));
  const settledPicks = weekPicks.filter((p) => p.settledAt != null);

  // --- Next-week preview strip (from the live record) ---
  const latestSeason = seasonRows[seasonRows.length - 1];
  const seasonPreview = latestSeason
    ? {
        season: latestSeason.id,
        end_day: latestSeason.endDayKey,
        end_label: recapDayLabel(latestSeason.endDayKey),
        days_left_including_today:
          todayKey <= latestSeason.endDayKey
            ? Math.round(
                (Date.parse(`${latestSeason.endDayKey}T00:00:00Z`) -
                  Date.parse(`${todayKey}T00:00:00Z`)) /
                  86400000,
              ) + 1
            : 0,
        ended: todayKey > latestSeason.endDayKey,
      }
    : null;
  const title = titleRows[0];
  const defensePreview =
    title && title.beltHolderKind === "you" && title.defenseDueAt
      ? {
          due_label: recapDayLabel(detroitDayKey(title.defenseDueAt)),
          deadline_label: title.defenseDeadlineAt
            ? recapDayLabel(detroitDayKey(title.defenseDeadlineAt))
            : null,
          challenger_name: title.challengerName,
        }
      : null;
  const gauntletWin = gauntletWindow(now);

  return {
    ok: true,
    server_now: now.toISOString(),
    today_key: todayKey,
    handle,
    week_key: weekKey,
    week_label: divisionWeekLabel(weekKey),
    is_latest_completed: weekKey === latestCompletedKey,
    weeks,
    finished_duels: finished.length,
    void_duels: voidDuels,
    gauntlet,
    division,
    awards,
    kass: {
      wins,
      losses,
      coins_in: coinsIn,
      coins_out: coinsOut,
      coins_net: coinsIn - coinsOut,
      ledger_rows: weekLedger.length,
      daily_pick_made: weekPicks.length,
      daily_pick_correct: settledPicks.filter((p) => p.correct === 1).length,
      daily_pick_missed: settledPicks.filter((p) => p.correct !== 1).length,
      daily_pick_unsettled: weekPicks.length - settledPicks.length,
      daily_pick_reward_coins: settledPicks.reduce((s, p) => s + p.reward, 0),
      streak_days_now: streak.days,
      streak_played_today: streak.playedToday,
      streak_at_risk: streak.atRisk,
    },
    preview: {
      season: seasonPreview,
      defense: defensePreview,
      gauntlet: {
        weekend_label: gauntletWeekendLabel(gauntletWin.fridayKey),
        phase: gauntletWin.isWeekend ? "open" : "countdown",
      },
    },
  };
}

// ---------- Trader Levels + XP (Profile) --------------------------
// A player level (Rookie → … → Legend) earned from real actions
// only. XP is DERIVED on every read from the stored record — the
// trades table, completed duels, quest-claim rows, Pattern Hunter
// plays, and the streak's counted days — so no client call can
// grant XP: there is no XP column to write and no action takes an
// XP amount. The ladder below is fixed and published (the levels
// sheet renders it verbatim). Each rung past Rookie unlocks ONE
// cosmetic from the shop catalog: when the derived level reaches a
// rung whose item the player doesn't own yet, ownership is recorded
// in cosmetic_purchases at price 0 — earned by playing, no coin
// cost, no ledger row, and the wallet is never touched. Levels
// grant cosmetics ONLY: nothing in this block is read by any duel,
// trade, scoring, or wallet code path, so a level can never grant
// coins or duel/trade power. ring-ember is deliberately NOT on the
// ladder — it stays the shop's coin-only top ring.

const XP_PER_TRADE = 5;
const XP_PER_DUEL_WIN = 25;
const XP_PER_QUEST = 15;
const XP_PER_QUIZ_CORRECT = 10;
const XP_PER_STREAK_DAY = 2;
const XP_PER_REPLAY_DAY = 10; // Bar Replay Trainer scored day (once per Detroit day)
const XP_PER_RUSH_DAY = 10; // Pattern Rush scored day (once per Detroit day)

const LEVEL_LADDER = [
  { level: 1, name: "Rookie", threshold: 0, unlockItemId: null },
  { level: 2, name: "Apprentice", threshold: 50, unlockItemId: "ring-teal" },
  { level: 3, name: "Trader", threshold: 150, unlockItemId: "plate-violet" },
  { level: 4, name: "Sharpshooter", threshold: 300, unlockItemId: "frame-lime" },
  { level: 5, name: "Veteran", threshold: 500, unlockItemId: "ring-frost" },
  { level: 6, name: "Market Pro", threshold: 800, unlockItemId: "plate-gold" },
  { level: 7, name: "Whale", threshold: 1200, unlockItemId: "frame-violet" },
  { level: 8, name: "Elite", threshold: 1800, unlockItemId: "ring-crimson" },
  { level: 9, name: "Master", threshold: 2600, unlockItemId: "plate-glow" },
  { level: 10, name: "Legend", threshold: 3600, unlockItemId: "frame-gold" },
] as const;

type LevelRung = (typeof LEVEL_LADDER)[number];

// The streak's counted days, as a set size: every Detroit day with
// a trade or a duel on it, plus every recorded freeze-save day,
// plus the current streak's one bridgeable head gap when the week's
// free freeze covers it — the exact counted set the League activity
// feed's streak milestones are derived from (which mirrors
// computeStreak's walk). Monotonic in practice: real activity and
// recorded saves only ever add days.
// beforeDayKey (Season Contract level baseline): the same counted
// set and the same walk, anchored on the day before the cutoff and
// reading only records dated before it — an as-of reading of this
// one derivation, never a second streak formula.
async function countedStreakDays(
  ctx: Ctx,
  beforeDayKey?: string,
): Promise<number> {
  const db = ctx.db<typeof schema>();
  const [tradeRows, duelRows, saveRows] = await Promise.all([
    db.select().from(schema.trades),
    db.select().from(schema.duels),
    db.select().from(schema.streakSaves),
  ]);
  const inScope = (k: string) => beforeDayKey == null || k < beforeDayKey;
  const activity = new Set<string>();
  for (const t of tradeRows) {
    const k = detroitDayKey(t.createdAt);
    if (inScope(k)) activity.add(k);
  }
  for (const d of duelRows) {
    const k = detroitDayKey(d.createdAt);
    if (inScope(k)) activity.add(k);
  }
  const counted = new Set<string>([
    ...activity,
    ...saveRows.map((s) => s.dayKey).filter(inScope),
  ]);
  if (activity.size > 0) {
    const todayKey = beforeDayKey
      ? addDaysKey(beforeDayKey, -1)
      : detroitDayKey(new Date());
    let cursor = todayKey;
    let gapHandled = false;
    for (let i = 0; i < 3660; i++) {
      if (counted.has(cursor) || cursor === todayKey) {
        cursor = addDaysKey(cursor, -1);
        continue;
      }
      if (gapHandled) break;
      const below = addDaysKey(cursor, -1);
      if (!activity.has(below)) break;
      const gapWeek = weekStartKey(cursor);
      const weekSaveUsed = saveRows.some(
        (s) => inScope(s.dayKey) && weekStartKey(s.dayKey) === gapWeek,
      );
      if (weekSaveUsed) break; // at-risk gap: the missed day never counts
      counted.add(cursor); // the week's free freeze covers this miss
      gapHandled = true;
      cursor = below;
    }
  }
  return counted.size;
}

type XpSource = {
  key: string;
  label: string;
  each: number;
  count: number;
  xp: number;
};

type TraderLevelInfo = {
  xp: number;
  level: number;
  levelName: string;
  rung: LevelRung;
  next: LevelRung | null;
  xpIntoLevel: number;
  xpSpan: number | null;
  progress: number;
  sources: XpSource[];
};

// XP + level, derived from the stored record and nothing else.
// "Trades made" counts every stored trade row (market, limit, and
// bracket executions all land as trade rows); "quests completed"
// counts quest-claim rows (a claim exists only after the server
// verified the quest was complete); "quiz rounds aced" counts
// Pattern Hunter plays the server marked correct.
// beforeDayKey (Season Contract level baseline): the same XP table
// over only the records dated before the cutoff, each source on its
// own Detroit day (trade/duel-completion day, quest_date, pick/quiz
// day_key, credit day_key) — an as-of reading of this one
// derivation, never a second XP formula.
async function computeTraderLevel(
  ctx: Ctx,
  beforeDayKey?: string,
): Promise<TraderLevelInfo> {
  const db = ctx.db<typeof schema>();
  const [
    tradeRows,
    duelRows,
    claimRows,
    playRows,
    replayCreditRows,
    rushCreditRows,
    streakDays,
  ] = await Promise.all([
    db.select().from(schema.trades),
    db.select().from(schema.duels),
    db.select().from(schema.questClaims),
    db.select().from(schema.patternHunterPlays),
    db.select().from(schema.replayCredits),
    db.select().from(schema.rushCredits),
    countedStreakDays(ctx, beforeDayKey),
  ]);
  const inScope = (k: string) => beforeDayKey == null || k < beforeDayKey;
  const tradeCount = tradeRows.filter((t) =>
    inScope(detroitDayKey(t.createdAt)),
  ).length;
  const duelInScope = (d: (typeof duelRows)[number]) =>
    beforeDayKey == null ||
    (d.completedAt != null && detroitDayKey(d.completedAt) < beforeDayKey);
  const duelWins = duelRows.filter(
    (d) => d.status === "completed" && d.winner === "you" && duelInScope(d),
  ).length;
  // Nemesis double XP: the bonus stamped once at settlement.
  const nemesisBonusXp = duelRows
    .filter(duelInScope)
    .reduce((sum, d) => sum + (d.xpBonus ?? 0), 0);
  const nemesisWins = duelRows.filter(
    (d) => (d.xpBonus ?? 0) > 0 && duelInScope(d),
  ).length;
  const questCount = claimRows.filter((q) => inScope(q.questDate)).length;
  const quizCorrect = playRows.filter(
    (p) => p.correct === 1 && inScope(p.dayKey),
  ).length;
  const sources: XpSource[] = [
    { key: "trades", label: "Trades made", each: XP_PER_TRADE, count: tradeCount, xp: tradeCount * XP_PER_TRADE },
    { key: "duel_wins", label: "Duels won", each: XP_PER_DUEL_WIN, count: duelWins, xp: duelWins * XP_PER_DUEL_WIN },
    ...(nemesisBonusXp > 0
      ? [{ key: "nemesis_bonus", label: "Nemesis wins (double XP bonus)", each: NEMESIS_XP_BONUS, count: nemesisWins, xp: nemesisBonusXp }]
      : []),
    { key: "quests", label: "Quests completed", each: XP_PER_QUEST, count: questCount, xp: questCount * XP_PER_QUEST },
    { key: "quiz", label: "Quiz rounds aced", each: XP_PER_QUIZ_CORRECT, count: quizCorrect, xp: quizCorrect * XP_PER_QUIZ_CORRECT },
    { key: "replay_days", label: "Bar Replay scored days", each: XP_PER_REPLAY_DAY, count: replayCreditRows.filter((r) => inScope(r.dayKey)).length, xp: replayCreditRows.filter((r) => inScope(r.dayKey)).length * XP_PER_REPLAY_DAY },
    { key: "rush_days", label: "Pattern Rush scored days", each: XP_PER_RUSH_DAY, count: rushCreditRows.filter((r) => inScope(r.dayKey)).length, xp: rushCreditRows.filter((r) => inScope(r.dayKey)).length * XP_PER_RUSH_DAY },
    { key: "streak_days", label: "Streak days kept", each: XP_PER_STREAK_DAY, count: streakDays, xp: streakDays * XP_PER_STREAK_DAY },
  ];
  const xp = sources.reduce((s, x) => s + x.xp, 0);
  let rung: LevelRung = LEVEL_LADDER[0]!;
  for (const r of LEVEL_LADDER) {
    if (xp >= r.threshold) rung = r;
  }
  const next = LEVEL_LADDER.find((r) => r.level === rung.level + 1) ?? null;
  const xpIntoLevel = xp - rung.threshold;
  const xpSpan = next ? next.threshold - rung.threshold : null;
  const progress = next
    ? Math.min(1, Math.max(0, xpIntoLevel / (xpSpan ?? 1)))
    : 1;
  return {
    xp,
    level: rung.level,
    levelName: rung.name,
    rung,
    next,
    xpIntoLevel,
    xpSpan,
    progress,
    sources,
  };
}

// Record ownership of every ladder unlock the derived level has
// reached and the player doesn't own yet. The ownership row is the
// same cosmetic_purchases row a purchase writes, at price 0 — so a
// level unlock shows in the shop as owned, equips through
// equipCosmetic, and renders through the exact same paths as a
// bought item. No coins move: no wallet write, no ledger row. A
// player with no card yet (setup not finished) earns nothing until
// the card exists. Returns the grants this call recorded.
async function grantLevelUnlocks(
  ctx: Ctx,
  info: TraderLevelInfo,
): Promise<Array<{ item_id: string; item_name: string; level: number; level_name: string }>> {
  const db = ctx.db<typeof schema>();
  const profileRows = await db.select().from(schema.playerProfile);
  if (profileRows.length === 0) return [];
  const owned = await db.select().from(schema.cosmeticPurchases);
  const ownedIds = new Set(owned.map((c) => c.itemId));
  const granted: Array<{ item_id: string; item_name: string; level: number; level_name: string }> = [];
  for (const rung of LEVEL_LADDER) {
    if (rung.level > info.level || rung.unlockItemId == null) continue;
    if (ownedIds.has(rung.unlockItemId)) continue;
    const item = cosmeticById(rung.unlockItemId);
    if (!item) continue;
    await db.insert(schema.cosmeticPurchases).values({
      itemId: item.id,
      price: 0,
    });
    granted.push({
      item_id: item.id,
      item_name: item.name,
      level: rung.level,
      level_name: rung.name,
    });
  }
  if (granted.length > 0) ctx.invalidateQueries();
  return granted;
}

const traderLevelResponse = z.object({
  ok: z.boolean(),
  xp: z.number(),
  level: z.number(),
  level_name: z.string(),
  next_level: z.number().nullable(),
  next_level_name: z.string().nullable(),
  next_threshold: z.number().nullable(),
  xp_into_level: z.number(),
  xp_span: z.number().nullable(),
  progress: z.number(),
  sources: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      each: z.number(),
      count: z.number(),
      xp: z.number(),
    }),
  ),
  ladder: z.array(
    z.object({
      level: z.number(),
      name: z.string(),
      threshold: z.number(),
      unlock_item_id: z.string().nullable(),
      unlock_item_name: z.string().nullable(),
      reached: z.boolean(),
    }),
  ),
  granted: z.array(
    z.object({
      item_id: z.string(),
      item_name: z.string(),
      level: z.number(),
      level_name: z.string(),
    }),
  ),
});

type TraderLevelResponse = z.infer<typeof traderLevelResponse>;


// ---------- Free Season Track (Home row → sheet; Profile flair) ----------
// A 14-Detroit-day season with a FREE-ONLY reward track: no premium
// tier ever, points cannot be bought, and nothing auto-pays — every
// milestone is claimed by the player's own tap, exactly once
// (season_claims unique (season_id, milestone_id)), coin prizes
// house-paid through the wallet ledger (type "season_reward").
// Season 1 anchors on the first Detroit day the track is live in
// the player's game (first getSeasonState read); the sheet states
// that start date plainly. Points derive ONLY from real actions
// inside the season window — pre-season record never counts:
//   finished duel (completed, win or lose) .... 10
//   Daily quest claimed .......................  5
//   Daily Direction Pick settled .............. 10
//   Pattern Hunter round answered .............  5
//   BTC sale (closing a trade or a slice) .....  5
// Day attribution uses each record's own Detroit day (quest_date /
// pick day_key / quiz day_key), never a lazy settlement timestamp,
// so a pre-season pick settled after the season starts earns
// nothing. At close (first read past the end day) the final points
// + a standings snapshot stamp onto the season row, the next season
// starts clean that day, and past seasons stay viewable forever as
// archive cards. Unclaimed milestones expire at season end;
// claimed coins/flair are kept. The close also arms the exactly-
// once season-end ceremony (claimSeasonCeremony bookkeeping).
const SEASON_LENGTH_DAYS = 14;
const SEASON_POINTS_TABLE = [
  { key: "duel", label: "Finished duel (win or lose)", points: 10 },
  { key: "quest", label: "Daily quest claimed", points: 5 },
  { key: "pick", label: "Daily Direction Pick settled", points: 10 },
  { key: "pattern", label: "Pattern Hunter round answered", points: 5 },
  { key: "sale", label: "BTC sale (closing a trade or a slice)", points: 5 },
] as const;
type SeasonPointKey = (typeof SEASON_POINTS_TABLE)[number]["key"];

const SEASON_MILESTONES = [
  { id: "m1", threshold: 25, coins: 10, name: "First steps" },
  { id: "m2", threshold: 50, coins: 15, name: "Finding rhythm" },
  { id: "m3", threshold: 100, coins: 25, name: "League regular" },
  { id: "m4", threshold: 150, coins: 30, name: "On the board" },
  { id: "m5", threshold: 200, coins: 0, name: "Season flair" },
  { id: "m6", threshold: 275, coins: 40, name: "Momentum" },
  { id: "m7", threshold: 350, coins: 50, name: "Contender's pace" },
  { id: "m8", threshold: 450, coins: 75, name: "Deep run" },
  { id: "m9", threshold: 550, coins: 100, name: "Final stretch" },
  { id: "m10", threshold: 700, coins: 150, name: "Season complete" },
] as const;
const SEASON_FLAIR_MILESTONE = "m5";
const SEASON_FINAL_MILESTONE = "m10";

function seasonFlairLabel(season: number): string {
  return `Season ${season} Veteran`;
}

function dayKeyDiff(fromKey: string, toKey: string): number {
  return Math.round(
    (Date.parse(`${toKey}T00:00:00Z`) - Date.parse(`${fromKey}T00:00:00Z`)) /
      86400000,
  );
}

type SeasonRow = typeof schema.seasons.$inferSelect;
type SeasonClaimRow = typeof schema.seasonClaims.$inferSelect;

type SeasonPoints = {
  total: number;
  breakdown: Array<{
    key: SeasonPointKey;
    label: string;
    per: number;
    count: number;
    points: number;
  }>;
  events: Array<{ day_key: string; label: string; points: number }>;
};

async function computeSeasonPoints(
  ctx: Ctx,
  startDayKey: string,
  endDayKey: string,
): Promise<SeasonPoints> {
  const db = ctx.db<typeof schema>();
  const inWindow = (k: string) => k >= startDayKey && k <= endDayKey;
  const per = (key: SeasonPointKey) =>
    SEASON_POINTS_TABLE.find((r) => r.key === key)?.points ?? 0;
  const [duelRows, questRows, pickRows, patternRows, tradeRows] =
    await Promise.all([
      db.select().from(schema.duels),
      db.select().from(schema.questClaims),
      db.select().from(schema.dailyPicks),
      db.select().from(schema.patternHunterPlays),
      db.select().from(schema.trades),
    ]);
  const counts: Record<SeasonPointKey, number> = {
    duel: 0,
    quest: 0,
    pick: 0,
    pattern: 0,
    sale: 0,
  };
  const rawEvents: Array<{
    at: number;
    day_key: string;
    label: string;
    points: number;
  }> = [];
  for (const d of duelRows) {
    if (d.status !== "completed" || !d.completedAt) continue;
    const k = detroitDayKey(d.completedAt);
    if (!inWindow(k)) continue;
    counts.duel += 1;
    rawEvents.push({
      at: d.completedAt.getTime(),
      day_key: k,
      label: `Finished duel vs ${d.opponent} — ${d.winner === "you" ? "won" : "lost"}`,
      points: per("duel"),
    });
  }
  for (const q of questRows) {
    if (!inWindow(q.questDate)) continue;
    counts.quest += 1;
    const title =
      ALL_QUEST_DEFS.find((p) => p.key === q.questKey)?.title ?? q.questKey;
    rawEvents.push({
      at: q.createdAt.getTime(),
      day_key: q.questDate,
      label: `Quest claimed — ${title}`,
      points: per("quest"),
    });
  }
  for (const p of pickRows) {
    if (!p.settledAt || !inWindow(p.dayKey)) continue;
    counts.pick += 1;
    rawEvents.push({
      at: p.settledAt.getTime(),
      day_key: p.dayKey,
      label: `Daily Pick settled — called ${p.pick.toUpperCase()}${p.correct === 1 ? ", right" : ", missed"}`,
      points: per("pick"),
    });
  }
  for (const r of patternRows) {
    if (!r.answeredAt || !inWindow(r.dayKey)) continue;
    counts.pattern += 1;
    rawEvents.push({
      at: r.answeredAt.getTime(),
      day_key: r.dayKey,
      label: `Pattern Hunter round ${r.roundIndex + 1} answered${r.correct === 1 ? " — correct" : ""}`,
      points: per("pattern"),
    });
  }
  for (const t of tradeRows) {
    if (t.side !== "sell") continue;
    const k = detroitDayKey(t.createdAt);
    if (!inWindow(k)) continue;
    counts.sale += 1;
    rawEvents.push({
      at: t.createdAt.getTime(),
      day_key: k,
      label: `BTC sale at $${t.price.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
      points: per("sale"),
    });
  }
  const breakdown = SEASON_POINTS_TABLE.map((r) => ({
    key: r.key,
    label: r.label,
    per: r.points,
    count: counts[r.key],
    points: counts[r.key] * r.points,
  }));
  return {
    total: breakdown.reduce((s, b) => s + b.points, 0),
    breakdown,
    events: rawEvents
      .sort((a, b) => b.at - a.at)
      .slice(0, 30)
      .map(({ day_key, label, points }) => ({ day_key, label, points })),
  };
}

// Create Season 1 on first read; close a finished season (stamping
// final points + standings snapshot once) and start the next clean
// on the first read past its end day. Seasons run back-to-back on a
// fixed schedule — the next season's real start is the Detroit day
// after the previous season's end, previewed during the finale, and
// no points or rewards start before that day (points only ever
// derive from actions inside a season's own window). Unclaimed
// milestones expire at season end; claimed coins/flair are kept.
// The close stamps the archive snapshot the season-end ceremony and
// the past-season archive card read. Returns every season row.
async function ensureSeasons(ctx: Ctx): Promise<SeasonRow[]> {
  const db = ctx.db<typeof schema>();
  const todayKey = detroitDayKey(new Date());
  let rows = await db
    .select()
    .from(schema.seasons)
    .orderBy(asc(schema.seasons.id));
  if (rows.length === 0) {
    await db.insert(schema.seasons).values({
      id: 1,
      startDayKey: todayKey,
      endDayKey: addDaysKey(todayKey, SEASON_LENGTH_DAYS - 1),
    });
    rows = await db
      .select()
      .from(schema.seasons)
      .orderBy(asc(schema.seasons.id));
  }
  // Close every elapsed season in turn (a long absence can span
  // more than one window) until the latest season contains today.
  for (let guard = 0; guard < 60; guard++) {
    const latest = rows[rows.length - 1];
    if (!latest || todayKey <= latest.endDayKey) break;
    if (!latest.closedAt) {
      const pts = await computeSeasonPoints(
        ctx,
        latest.startDayKey,
        latest.endDayKey,
      );
      const claims = (await db.select().from(schema.seasonClaims)).filter(
        (c) => c.seasonId === latest.id,
      );
      const { wallets } = await ensureTitleFoundation(ctx);
      const player = await playerCrownStack(ctx);
      const standings = [
        { name: player.handle, is_you: true, stack: player.stack },
        ...wallets.map((w) => ({
          name: `${w.name} (BOT)`,
          is_you: false,
          stack: w.stack,
        })),
      ].sort((a, b) => b.stack - a.stack);
      const flairThreshold =
        SEASON_MILESTONES.find((m) => m.id === SEASON_FLAIR_MILESTONE)
          ?.threshold ?? 200;
      await db
        .update(schema.seasons)
        .set({
          finalPoints: pts.total,
          finalStandings: JSON.stringify({
            points: pts.total,
            milestones_claimed: claims.length,
            coins_claimed: claims.reduce((s, c) => s + c.rewardCoins, 0),
            flair_earned: pts.total >= flairThreshold,
            flair_claimed: claims.some(
              (c) => c.milestoneId === SEASON_FLAIR_MILESTONE,
            ),
            milestones_expired: SEASON_MILESTONES.length - claims.length,
            standings,
          }),
          closedAt: new Date(),
        })
        .where(eq(schema.seasons.id, latest.id));
    }
    const nextStart = addDaysKey(latest.endDayKey, 1);
    await db.insert(schema.seasons).values({
      id: latest.id + 1,
      startDayKey: nextStart,
      endDayKey: addDaysKey(nextStart, SEASON_LENGTH_DAYS - 1),
    });
    rows = await db
      .select()
      .from(schema.seasons)
      .orderBy(asc(schema.seasons.id));
  }
  return rows;
}

// ---------- Season 2 Contract — pick your 3 goals ----------
// Inside the season sheet: pick exactly 3 goals from the fixed
// printed menu below before Season 2 day 1; picks change freely
// until then and lock at Season 2's opening Detroit midnight (the
// lock derives from the seasons window — the stored Season 2 row,
// or the day after Season 1's stored end while Season 2 is still
// the preview — never an invented date). Progress derives ONLY
// from the real record inside the Season 2 window, reusing the
// game's own derivations: completed wagered duels, settled Daily
// Picks on their day_key, the Trade Journal's FIFO closes
// (computeTradeJournal), the streak's counted days (trade/duel
// days + freeze saves + the covered head gap, as Personal Records
// reads them), Trader Level XP (computeTraderLevel, with the
// baseline read as-of the Season 2 start), and completed Gauntlet
// rounds. Pre-season record counts 0. Completing all 3 picked
// goals earns the dated "Contract Kept — Season 2" flair exactly
// once (flair_granted_at stamp + one title-history row), cosmetic
// only — no coins move on pick, progress, or flair. Unpicked goals
// show their printed target and no progress claim; partial
// progress stays visible after the season ends.
const CONTRACT_SEASON = 2;
const CONTRACT_GOALS = [
  {
    key: "duel_wins",
    label: "Win 5 wagered duels",
    target: 5,
    unit: "wagered duel wins",
    detail:
      "Completed duels you win with coins wagered, finished inside Season 2. Free title and comeback duels don't count.",
  },
  {
    key: "daily_picks",
    label: "10 correct Daily Picks",
    target: 10,
    unit: "correct Daily Picks",
    detail:
      "Daily Picks for Season 2 days that settle correct. A pick for a day before Season 2 never counts, whenever it settles.",
  },
  {
    key: "green_closes",
    label: "Close 3 trades green",
    target: 3,
    unit: "green closes",
    detail:
      "BTC closes inside Season 2 that book green on the Trade Journal's FIFO walk — the same closes the journal scores.",
  },
  {
    key: "play_streak",
    label: "7-day play streak",
    target: 7,
    unit: "streak days",
    detail:
      "Your longest run of counted play days inside Season 2 — a trade or duel entered each day, freeze saves counting exactly as they do on your streak flame.",
  },
  {
    key: "next_level",
    label: "Reach the next Trader Level",
    target: 1,
    unit: "XP gained in Season 2",
    detail: "", // filled from the real level record below
  },
  {
    key: "gauntlet_finish",
    label: "Finish a Gauntlet",
    target: 1,
    unit: "Gauntlet round finished",
    detail:
      "Play a Gauntlet round to a result inside Season 2 — win or lose, the round must finish. An expired, unplayed round doesn't count.",
  },
] as const;
type ContractGoalKey = (typeof CONTRACT_GOALS)[number]["key"];

const seasonContractSchema = z.object({
  season: z.number(),
  start_day: z.string(),
  end_day: z.string(),
  // "picking": before Season 2 day 1, picks change freely.
  // "live": Season 2 running, picks locked. "ended": final
  // progress stays visible, picks stay locked.
  phase: z.enum(["picking", "live", "ended"]),
  locked: z.boolean(),
  lock_label: z.string(), // e.g. "Dec 31, 2026 at 12:00 AM Detroit"
  picked: z.array(z.string()),
  saved_at: z.string().nullable(),
  goals: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      detail: z.string(),
      target: z.number(),
      unit: z.string(),
      picked: z.boolean(),
      // Progress only for picked goals; unpicked goals claim none.
      progress: z.number().nullable(),
      progress_label: z.string().nullable(),
      complete: z.boolean().nullable(),
    }),
  ),
  completed_count: z.number(),
  flair: z
    .object({ label: z.string(), granted_at: z.string() })
    .nullable(),
});
type SeasonContractView = z.infer<typeof seasonContractSchema>;

// The Season 2 window from the stored season record: Season 2's own
// row once it exists; while Season 1 is still running, the day
// after Season 1's stored end (the same derivation the next-season
// preview prints). Season dates are never invented or mutated here.
function contractWindow(rows: SeasonRow[]): {
  startDayKey: string;
  endDayKey: string;
} {
  const row2 = rows.find((r) => r.id === CONTRACT_SEASON);
  if (row2) return { startDayKey: row2.startDayKey, endDayKey: row2.endDayKey };
  const prev = rows
    .filter((r) => r.id < CONTRACT_SEASON)
    .sort((a, b) => b.id - a.id)[0];
  const startDayKey = prev
    ? addDaysKey(prev.endDayKey, 1)
    : detroitDayKey(new Date());
  return {
    startDayKey,
    endDayKey: addDaysKey(startDayKey, SEASON_LENGTH_DAYS - 1),
  };
}

function contractLockLabel(startDayKey: string): string {
  const ms = detroitWallToUtcMs(startDayKey, 0, 0);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Detroit",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("month")} ${get("day")}, ${get("year")} at ${get("hour")}:${get("minute")} ${get("dayPeriod")} Detroit`;
}

async function loadSeasonContract(
  ctx: Ctx,
  rows: SeasonRow[],
  todayKey: string,
): Promise<SeasonContractView> {
  const db = ctx.db<typeof schema>();
  const { startDayKey, endDayKey } = contractWindow(rows);
  const inWindow = (k: string) => k >= startDayKey && k <= endDayKey;
  const phase =
    todayKey < startDayKey
      ? ("picking" as const)
      : todayKey <= endDayKey
        ? ("live" as const)
        : ("ended" as const);
  const contractRows = await db
    .select()
    .from(schema.seasonContracts)
    .where(eq(schema.seasonContracts.seasonId, CONTRACT_SEASON));
  const contractRow = contractRows[0] ?? null;
  let picked: string[] = [];
  if (contractRow) {
    try {
      const parsed: unknown = JSON.parse(contractRow.goalKeys);
      if (Array.isArray(parsed)) {
        picked = parsed.filter(
          (k): k is string =>
            typeof k === "string" &&
            CONTRACT_GOALS.some((g) => g.key === k),
        );
      }
    } catch {
      picked = [];
    }
  }
  const [duelRows, pickRows, tradeRows, txnRows, saveRows, streak] =
    await Promise.all([
      db.select().from(schema.duels),
      db.select().from(schema.dailyPicks),
      db.select().from(schema.trades),
      db.select().from(schema.walletTxns),
      db.select().from(schema.streakSaves),
      computeStreak(ctx, false),
    ]);
  // Level goal: baseline is the Trader Level as of the Season 2
  // start (records before day 1); progress is XP gained inside the
  // window toward the next rung's threshold, so pre-season XP is
  // the starting line and counts 0 toward the goal.
  const [baseline, current] = await Promise.all([
    computeTraderLevel(ctx, startDayKey),
    computeTraderLevel(
      ctx,
      addDaysKey(todayKey <= endDayKey ? todayKey : endDayKey, 1),
    ),
  ]);
  const journal = computeTradeJournal(tradeRows, txnRows, false, [], true);
  // Longest counted-day run inside the window — the Personal
  // Records play-streak counted set, windowed.
  const countedAll = new Set<string>();
  for (const t of tradeRows) countedAll.add(detroitDayKey(t.createdAt));
  for (const d of duelRows) countedAll.add(detroitDayKey(d.createdAt));
  for (const s of saveRows) countedAll.add(s.dayKey);
  if (streak.virtualFreezeDay) countedAll.add(streak.virtualFreezeDay);
  let streakRun = 0;
  {
    let run = 0;
    let prev: string | null = null;
    for (const key of [...countedAll].filter(inWindow).sort()) {
      run = prev != null && addDaysKey(prev, 1) === key ? run + 1 : 1;
      if (run > streakRun) streakRun = run;
      prev = key;
    }
  }
  const levelGap = baseline.next
    ? baseline.next.threshold - baseline.xp
    : 0;
  const levelGained = baseline.next
    ? Math.max(
        0,
        Math.min(current.xp, baseline.next.threshold) - baseline.xp,
      )
    : 0;
  const counts: Record<ContractGoalKey, number> = {
    duel_wins: duelRows.filter(
      (d) =>
        d.status === "completed" &&
        d.winner === "you" &&
        d.wager > 0 &&
        d.completedAt != null &&
        inWindow(detroitDayKey(d.completedAt)),
    ).length,
    daily_picks: pickRows.filter(
      (p) => p.settledAt != null && p.correct === 1 && inWindow(p.dayKey),
    ).length,
    green_closes: journal.slices.filter(
      (s) => s.pnl_coins > 0 && inWindow(s.day_key),
    ).length,
    play_streak: streakRun,
    next_level: baseline.next ? levelGained : 1,
    gauntlet_finish: duelRows.filter(
      (d) =>
        d.kind === "gauntlet" &&
        d.status === "completed" &&
        d.completedAt != null &&
        inWindow(detroitDayKey(d.completedAt)),
    ).length,
  };
  const targets: Record<ContractGoalKey, number> = {
    duel_wins: 5,
    daily_picks: 10,
    green_closes: 3,
    play_streak: 7,
    next_level: baseline.next ? levelGap : 1,
    gauntlet_finish: 1,
  };
  const levelDetail = baseline.next
    ? `From where you stand when Season 2 starts: Level ${baseline.level} ${baseline.levelName} at ${baseline.xp} XP — reach Level ${baseline.next.level} ${baseline.next.name} at ${baseline.next.threshold} XP, ${levelGap} XP gained inside Season 2. XP from before Season 2 is your starting line and counts 0 toward this goal.`
    : `You stand at Level ${baseline.level} ${baseline.levelName}, the top of the ladder — there is no next Trader Level to reach.`;
  const goals = CONTRACT_GOALS.map((g) => {
    const isPicked = picked.includes(g.key);
    const target = targets[g.key];
    const count = counts[g.key];
    const progress = Math.min(count, target);
    return {
      key: g.key,
      label: g.label,
      detail: g.key === "next_level" ? levelDetail : g.detail,
      target,
      unit: g.unit,
      picked: isPicked,
      progress: isPicked ? progress : null,
      progress_label: isPicked
        ? phase === "picking"
          ? `0 of ${target} ${g.unit} — progress starts when Season 2 starts`
          : `${progress} of ${target} ${g.unit}${count > target ? ` (${count} on the record)` : ""}`
        : null,
      complete: isPicked ? count >= target : null,
    };
  });
  const completedCount = goals.filter((g) => g.complete === true).length;
  // Contract kept: all 3 picked goals complete inside the window
  // earns the dated flair exactly once. The conditional stamp is
  // the once-only gate; the title-history row is the permanent
  // record. Cosmetic only — no wallet or ledger write anywhere.
  let flairGrantedAt = contractRow?.flairGrantedAt ?? null;
  if (
    contractRow &&
    picked.length === 3 &&
    completedCount === 3 &&
    !flairGrantedAt &&
    phase !== "picking"
  ) {
    const now = new Date();
    const stamped = await db
      .update(schema.seasonContracts)
      .set({ flairGrantedAt: now })
      .where(
        and(
          eq(schema.seasonContracts.seasonId, CONTRACT_SEASON),
          isNull(schema.seasonContracts.flairGrantedAt),
        ),
      )
      .returning({ seasonId: schema.seasonContracts.seasonId });
    if (stamped.length > 0) {
      flairGrantedAt = now;
      const profileRows = await db.select().from(schema.playerProfile);
      const handle = profileRows[0]?.handle?.trim() || "You";
      const keptLabels = CONTRACT_GOALS.filter((g) =>
        picked.includes(g.key),
      )
        .map((g) => g.label)
        .join("; ");
      await db.insert(schema.titleHistory).values({
        title: "season",
        event: "contract_kept",
        fromKind: null,
        fromName: null,
        toKind: "you",
        toName: handle,
        opponent: null,
        score: null,
        amountFrom: null,
        amountTo: 3,
        detail: `Contract Kept — Season ${CONTRACT_SEASON} flair earned — all 3 contract goals completed inside the Season ${CONTRACT_SEASON} window (${keptLabels}). Cosmetic only, no coins — earned, never bought.`,
      });
      ctx.invalidateQueries();
    }
  }
  return {
    season: CONTRACT_SEASON,
    start_day: startDayKey,
    end_day: endDayKey,
    phase,
    locked: phase !== "picking",
    lock_label: contractLockLabel(startDayKey),
    picked,
    saved_at: contractRow ? contractRow.savedAt.toISOString() : null,
    goals,
    completed_count: completedCount,
    flair: flairGrantedAt
      ? {
          label: `Contract Kept — Season ${CONTRACT_SEASON}`,
          granted_at: flairGrantedAt.toISOString(),
        }
      : null,
  };
}

const seasonFinalSchema = z.object({
  points: z.number(),
  milestones_claimed: z.number(),
  coins_claimed: z.number(),
  // Stamped at close since the finale build; defaults keep any
  // older snapshot readable.
  flair_earned: z.boolean().default(false),
  flair_claimed: z.boolean().default(false),
  milestones_expired: z.number().default(0),
  standings: z.array(
    z.object({ name: z.string(), is_you: z.boolean(), stack: z.number() }),
  ),
});

const seasonViewSchema = z.object({
  season: z.number(),
  start_day: z.string(),
  end_day: z.string(),
  is_current: z.boolean(),
  day_number: z.number(),
  days_left: z.number(),
  points: z.number(),
  breakdown: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      per: z.number(),
      count: z.number(),
      points: z.number(),
    }),
  ),
  events: z.array(
    z.object({
      day_key: z.string(),
      label: z.string(),
      points: z.number(),
    }),
  ),
  milestones: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      threshold: z.number(),
      coins: z.number(),
      flair_label: z.string().nullable(),
      // "expired": the season ended with this milestone unclaimed —
      // unclaimed milestones expire at season end, claimed
      // coins/flair are kept.
      state: z.enum(["claimed", "claimable", "locked", "expired"]),
      points_to_go: z.number(),
      claimed_at: z.string().nullable(),
    }),
  ),
  final: seasonFinalSchema.nullable(),
});

const seasonStateResponse = z.object({
  ok: z.boolean(),
  today_key: z.string(),
  points_table: z.array(
    z.object({ label: z.string(), points: z.number() }),
  ),
  current: seasonViewSchema,
  past: z.array(seasonViewSchema),
  // Season-end ceremony: the most recent closed season whose
  // exactly-once ceremony sheet has not been shown yet, or null.
  // Showing it stamps ceremony_seen_at (claimSeasonCeremony) — book-
  // keeping only, no coins move; the archive card stays forever.
  ceremony: z
    .object({
      season: z.number(),
      start_day: z.string(),
      end_day: z.string(),
      points: z.number(),
      milestones_claimed: z.number(),
      milestones_total: z.number(),
      coins_claimed: z.number(),
      milestones_expired: z.number(),
      flair_label: z.string(),
      flair_threshold: z.number(),
      flair_earned: z.boolean(),
      flair_claimed: z.boolean(),
    })
    .nullable(),
  // Next-season preview during the finale (final 48 hours) and
  // alongside the ceremony: real dates only — it starts no points
  // or rewards until its real start day.
  next_preview: z
    .object({
      season: z.number(),
      start_day: z.string(),
      end_day: z.string(),
      live: z.boolean(),
    })
    .nullable(),
  flair: z.array(
    z.object({
      season: z.number(),
      label: z.string(),
      claimed_at: z.string(),
    }),
  ),
  // Season 2 Contract: pick exactly 3 goals before Season 2 day 1,
  // locked at its opening Detroit midnight; progress from the real
  // in-window record only. See loadSeasonContract.
  contract: seasonContractSchema,
});
type SeasonStateResponse = z.infer<typeof seasonStateResponse>;
type SeasonView = z.infer<typeof seasonViewSchema>;

async function seasonView(
  ctx: Ctx,
  row: SeasonRow,
  claims: SeasonClaimRow[],
  todayKey: string,
  isCurrent: boolean,
): Promise<SeasonView> {
  const pts = await computeSeasonPoints(ctx, row.startDayKey, row.endDayKey);
  const points = row.finalPoints ?? pts.total;
  const mine = claims.filter((c) => c.seasonId === row.id);
  let final: SeasonView["final"] = null;
  if (row.finalStandings) {
    try {
      const parsed = seasonFinalSchema.safeParse(
        JSON.parse(row.finalStandings),
      );
      if (parsed.success) final = parsed.data;
    } catch {
      final = null;
    }
  }
  return {
    season: row.id,
    start_day: row.startDayKey,
    end_day: row.endDayKey,
    is_current: isCurrent,
    day_number: isCurrent
      ? Math.min(
          SEASON_LENGTH_DAYS,
          Math.max(1, dayKeyDiff(row.startDayKey, todayKey) + 1),
        )
      : SEASON_LENGTH_DAYS,
    days_left: isCurrent
      ? Math.max(0, dayKeyDiff(todayKey, row.endDayKey) + 1)
      : 0,
    points,
    breakdown: pts.breakdown,
    events: pts.events,
    milestones: SEASON_MILESTONES.map((m) => {
      const claim = mine.find((c) => c.milestoneId === m.id);
      return {
        id: m.id,
        name: m.name,
        threshold: m.threshold,
        coins: m.coins,
        flair_label:
          m.id === SEASON_FLAIR_MILESTONE ? seasonFlairLabel(row.id) : null,
        state: claim
          ? ("claimed" as const)
          : todayKey > row.endDayKey
            ? ("expired" as const)
            : points >= m.threshold
              ? ("claimable" as const)
              : ("locked" as const),
        points_to_go: Math.max(0, m.threshold - points),
        claimed_at: claim ? claim.claimedAt.toISOString() : null,
      };
    }),
    final,
  };
}

async function loadSeasonState(ctx: Ctx): Promise<SeasonStateResponse> {
  const db = ctx.db<typeof schema>();
  const todayKey = detroitDayKey(new Date());
  const rows = await ensureSeasons(ctx);
  const claims = await db
    .select()
    .from(schema.seasonClaims)
    .orderBy(asc(schema.seasonClaims.id));
  const currentRow = rows[rows.length - 1];
  if (!currentRow) throw new Error("Season failed to start.");
  const pastRows = rows.slice(0, -1).reverse();
  const current = await seasonView(ctx, currentRow, claims, todayKey, true);
  const contract = await loadSeasonContract(ctx, rows, todayKey);
  const past = await Promise.all(
    pastRows.map((r) => seasonView(ctx, r, claims, todayKey, false)),
  );
  // Exactly-once ceremony: newest closed season not yet shown.
  const ceremonyRow = pastRows.find((r) => r.closedAt && !r.ceremonySeenAt);
  const ceremonyView = ceremonyRow
    ? past.find((p) => p.season === ceremonyRow.id)
    : undefined;
  const flairMilestone = SEASON_MILESTONES.find(
    (m) => m.id === SEASON_FLAIR_MILESTONE,
  );
  const ceremony =
    ceremonyRow && ceremonyView
      ? {
          season: ceremonyRow.id,
          start_day: ceremonyRow.startDayKey,
          end_day: ceremonyRow.endDayKey,
          points: ceremonyView.points,
          milestones_claimed: ceremonyView.milestones.filter(
            (m) => m.state === "claimed",
          ).length,
          milestones_total: SEASON_MILESTONES.length,
          coins_claimed: claims
            .filter((c) => c.seasonId === ceremonyRow.id)
            .reduce((s, c) => s + c.rewardCoins, 0),
          milestones_expired: ceremonyView.milestones.filter(
            (m) => m.state === "expired",
          ).length,
          flair_label: seasonFlairLabel(ceremonyRow.id),
          flair_threshold: flairMilestone?.threshold ?? 200,
          flair_earned:
            ceremonyView.points >= (flairMilestone?.threshold ?? 200),
          flair_claimed: claims.some(
            (c) =>
              c.seasonId === ceremonyRow.id &&
              c.milestoneId === SEASON_FLAIR_MILESTONE,
          ),
        }
      : null;
  // Next-season preview: during the finale (final 48 hours — the
  // last two Detroit days) preview the coming season; alongside a
  // ceremony, preview the season that just started. Dates only —
  // nothing earns before the real start day.
  const nextPreview =
    current.days_left <= 2
      ? {
          season: currentRow.id + 1,
          start_day: addDaysKey(currentRow.endDayKey, 1),
          end_day: addDaysKey(currentRow.endDayKey, SEASON_LENGTH_DAYS),
          live: false,
        }
      : ceremony
        ? {
            season: currentRow.id,
            start_day: currentRow.startDayKey,
            end_day: currentRow.endDayKey,
            live: todayKey >= currentRow.startDayKey,
          }
        : null;
  return {
    ok: true,
    today_key: todayKey,
    points_table: SEASON_POINTS_TABLE.map((r) => ({
      label: r.label,
      points: r.points,
    })),
    current,
    past,
    ceremony,
    next_preview: nextPreview,
    flair: claims
      .filter((c) => c.milestoneId === SEASON_FLAIR_MILESTONE)
      .map((c) => ({
        season: c.seasonId,
        label: seasonFlairLabel(c.seasonId),
        claimed_at: c.claimedAt.toISOString(),
      })),
    contract,
  };
}

// ---------- Beat Buy-and-Hold (Home row → sheet) ----------
// Read-only comparison: the player's real total coins (free wallet
// + BTC position marked at the live Coinbase spot) against the
// counterfactual of converting the same starting total at Season
// start into BTC at that day's real Coinbase price and simply
// holding. Starting total derives from the real record at the
// season's opening Detroit midnight: free coins = current balance
// minus every ledger entry since that instant; BTC qty = buys
// minus sells before it; the position slice is marked at the
// season-start price (the open of the Coinbase hourly candle
// starting at that midnight). Both lines are charted at each
// Detroit midnight since (real Coinbase hourly-candle opens) plus
// the live point. Nothing is stored and no coins move. Coins
// escrowed in live duels are in neither side and are named.
const buyHoldResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  season: z.number(),
  season_start_day: z.string(),
  season_end_day: z.string(),
  start_price: z.number().nullable(),
  live_price: z.number().nullable(),
  start_free_coins: z.number(),
  start_btc_qty: z.number(),
  start_position_coins: z.number(),
  start_total_coins: z.number(),
  ledger_entries_since_start: z.number(),
  ledger_net_since_start: z.number(),
  current_free_coins: z.number(),
  current_btc_qty: z.number(),
  current_position_coins: z.number(),
  you_now_coins: z.number(),
  hold_now_coins: z.number(),
  diff_coins: z.number(),
  escrowed_coins: z.number(),
  points: z.array(
    z.object({
      day_key: z.string(),
      label: z.string(),
      price: z.number(),
      you_coins: z.number(),
      hold_coins: z.number(),
    }),
  ),
});
type BuyHoldResponse = z.infer<typeof buyHoldResponse>;

async function loadBuyHoldComparison(ctx: Ctx): Promise<BuyHoldResponse> {
  const db = ctx.db<typeof schema>();
  const empty = (
    message: string,
    season: number,
    startDay: string,
    endDay: string,
  ): BuyHoldResponse => ({
    ok: false,
    message,
    season,
    season_start_day: startDay,
    season_end_day: endDay,
    start_price: null,
    live_price: null,
    start_free_coins: 0,
    start_btc_qty: 0,
    start_position_coins: 0,
    start_total_coins: 0,
    ledger_entries_since_start: 0,
    ledger_net_since_start: 0,
    current_free_coins: 0,
    current_btc_qty: 0,
    current_position_coins: 0,
    you_now_coins: 0,
    hold_now_coins: 0,
    diff_coins: 0,
    escrowed_coins: 0,
    points: [],
  });
  const seasonRows = await db
    .select()
    .from(schema.seasons)
    .orderBy(asc(schema.seasons.id));
  const season = seasonRows[seasonRows.length - 1];
  if (!season) {
    return empty(
      "No season is on the record yet — open the season track first, then this comparison can start from its first day.",
      0,
      "",
      "",
    );
  }
  const now = new Date();
  const startMs = detroitWallToUtcMs(season.startDayKey, 0, 0);
  // Chart midnights: season start through today's Detroit midnight.
  const todayKey = detroitDayKey(now);
  const midnightKeys: string[] = [];
  for (
    let k = season.startDayKey;
    k <= todayKey && midnightKeys.length <= SEASON_LENGTH_DAYS + 1;
    k = addDaysKey(k, 1)
  ) {
    midnightKeys.push(k);
  }
  // Real Coinbase hourly candles covering every midnight (paged in
  // 7-day windows under the host's candle cap).
  const openBySec = new Map<number, number>();
  const endSec = Math.floor(now.getTime() / 1000);
  for (
    let w = Math.floor(startMs / 1000) - 3600;
    w <= endSec;
    w += 7 * 86400
  ) {
    const page = await fetchBtcCandlesPage(
      3600,
      w,
      Math.min(endSec, w + 7 * 86400),
    );
    if (!page.candles) {
      return empty(
        "Couldn't reach Coinbase for the season's BTC prices — nothing was guessed. Try again in a moment.",
        season.id,
        season.startDayKey,
        season.endDayKey,
      );
    }
    for (const c of page.candles) openBySec.set(c.t, c.open);
  }
  const startPrice = openBySec.get(Math.floor(startMs / 1000));
  const livePrice = await fetchBtcSpotPrice();
  if (startPrice == null || livePrice == null) {
    return empty(
      "Coinbase didn't send a usable BTC price for the season start or right now — nothing was guessed. Try again in a moment.",
      season.id,
      season.startDayKey,
      season.endDayKey,
    );
  }
  const [walletRows, txnRows, tradeRows, positionRows, duelRows] =
    await Promise.all([
      db.select().from(schema.wallet),
      db.select().from(schema.walletTxns).orderBy(asc(schema.walletTxns.id)),
      db.select().from(schema.trades).orderBy(asc(schema.trades.id)),
      db.select().from(schema.positions),
      db.select().from(schema.duels),
    ]);
  const balance = walletRows[0]?.balance ?? 0;
  const freeAt = (ms: number) =>
    balance -
    txnRows
      .filter((t) => t.createdAt.getTime() > ms)
      .reduce((s, t) => s + t.amount, 0);
  const qtyAt = (ms: number) =>
    Math.max(
      0,
      tradeRows
        .filter((t) => t.createdAt.getTime() <= ms)
        .reduce((s, t) => s + (t.side === "buy" ? t.qty : -t.qty), 0),
    );
  const startFree = freeAt(startMs);
  const startQty = qtyAt(startMs);
  const startPositionCoins = startQty * startPrice;
  const startTotal = startFree + startPositionCoins;
  if (!(startTotal > 0)) {
    return empty(
      `Your ledger shows no coins at the Season ${season.id} start (${season.startDayKey}) to compare from — nothing to hold, nothing guessed.`,
      season.id,
      season.startDayKey,
      season.endDayKey,
    );
  }
  const holdBtc = startTotal / startPrice;
  const points: BuyHoldResponse["points"] = [];
  for (const k of midnightKeys) {
    const ms = detroitWallToUtcMs(k, 0, 0);
    const price = openBySec.get(Math.floor(ms / 1000));
    if (price == null) continue;
    points.push({
      day_key: k,
      label: k === season.startDayKey ? "Season start" : "Midnight",
      price,
      you_coins: Math.round((freeAt(ms) + qtyAt(ms) * price) * 10) / 10,
      hold_coins: Math.round(holdBtc * price * 10) / 10,
    });
  }
  const currentQty = positionRows
    .filter((p) => p.symbol.toUpperCase() === "BTC" && p.qty > 0)
    .reduce((s, p) => s + p.qty, 0);
  const currentPositionCoins = currentQty * livePrice;
  const youNow = balance + currentPositionCoins;
  const holdNow = holdBtc * livePrice;
  points.push({
    day_key: todayKey,
    label: "Now · live",
    price: livePrice,
    you_coins: Math.round(youNow * 10) / 10,
    hold_coins: Math.round(holdNow * 10) / 10,
  });
  const sinceStart = txnRows.filter((t) => t.createdAt.getTime() > startMs);
  return {
    ok: true,
    message: "Compared from your real ledger and real Coinbase prices.",
    season: season.id,
    season_start_day: season.startDayKey,
    season_end_day: season.endDayKey,
    start_price: startPrice,
    live_price: livePrice,
    start_free_coins: startFree,
    start_btc_qty: startQty,
    start_position_coins: Math.round(startPositionCoins * 10) / 10,
    start_total_coins: Math.round(startTotal * 10) / 10,
    ledger_entries_since_start: sinceStart.length,
    ledger_net_since_start: sinceStart.reduce((s, t) => s + t.amount, 0),
    current_free_coins: balance,
    current_btc_qty: currentQty,
    current_position_coins: Math.round(currentPositionCoins * 10) / 10,
    you_now_coins: Math.round(youNow * 10) / 10,
    hold_now_coins: Math.round(holdNow * 10) / 10,
    diff_coins: Math.round(youNow - holdNow),
    escrowed_coins: duelRows
      .filter((d) => d.status === "open" || d.status === "active")
      .reduce((s, d) => s + d.wager, 0),
    points,
  };
}

// ---------- Chart Bar Replay Trainer (Trade tab) ----------
// TradingView-style bar replay on REAL historical Coinbase hourly
// candles. The server picks a random past window — 24 history
// candles shown, then 12 replay steps — stores the full window in
// replay_sessions, and sends the player ONLY the candles revealed
// so far, with timestamps stripped: the date is hidden until the
// end-screen reveal, not merely unrendered. Each step the player
// calls Buy (all-in), Sell (all-out), or Hold at the last shown
// candle's real close; the next real candle then reveals and the
// practice stack marks at its real close. The 1,000-coin PRACTICE
// stack lives only in the session row — no replay path reads or
// writes the wallet, ledger, positions, or trades, so no wallet
// coin can be won, lost, or spent here. The first completed replay
// of a Detroit day earns XP_PER_REPLAY_DAY Trader Level XP (the
// replay_credits unique day_key makes a second credit impossible);
// replays after that are practice-only. No coin prize, ever. The
// buy-and-hold comparison is the same 1,000 practice coins bought
// at the cut close (last history candle) and held to the final
// close — the identical window the player traded.

const REPLAY_HISTORY = 24;
const REPLAY_STEPS = 12;
const REPLAY_PRACTICE_STACK = 1000;
const REPLAY_FIRST_HOUR = Math.floor(Date.UTC(2020, 0, 1) / 3600000);

type ReplayCall = {
  step: number;
  call: "buy" | "sell" | "hold";
  exec_price: number;
  revealed_close: number;
  cash: number;
  btc_qty: number;
  equity: number;
  note: string;
};

type ReplaySessionRow = typeof schema.replaySessions.$inferSelect;

function parseReplayCandles(raw: string): PatternCandle[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (c): c is PatternCandle =>
        typeof c === "object" &&
        c !== null &&
        ["t", "open", "high", "low", "close", "volume"].every(
          (k) =>
            typeof (c as Record<string, unknown>)[k] === "number" &&
            Number.isFinite((c as Record<string, unknown>)[k] as number),
        ),
    );
  } catch {
    return [];
  }
}

function parseReplayCalls(raw: string): ReplayCall[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ReplayCall[]) : [];
  } catch {
    return [];
  }
}

// A random contiguous 36-candle historical window from Coinbase.
// The whole window must end at least 48 hours before now so every
// candle is final, and the 36 hourly timestamps must be exactly
// consecutive — a gappy window is refused and re-rolled, never
// patched. Returns null when Coinbase can't be reached.
async function fetchReplayWindow(): Promise<PatternCandle[] | null> {
  const total = REPLAY_HISTORY + REPLAY_STEPS;
  const lastStartHour =
    Math.floor(Date.now() / 3600000) - 48 - total;
  if (lastStartHour <= REPLAY_FIRST_HOUR) return null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const startHour =
      REPLAY_FIRST_HOUR +
      Math.floor(Math.random() * (lastStartHour - REPLAY_FIRST_HOUR));
    const startSec = startHour * 3600;
    const candles = await fetchBtcCandlesWindow(
      new Date(startSec * 1000).toISOString(),
      new Date((startSec + (total + 1) * 3600) * 1000).toISOString(),
    );
    if (!candles) continue;
    const window = candles.filter(
      (c) => c.t >= startSec && c.t < startSec + total * 3600,
    );
    if (window.length !== total) continue;
    const contiguous = window.every(
      (c, i) => c.t === startSec + i * 3600 && c.close > 0,
    );
    if (contiguous) return window;
  }
  return null;
}

const replayCandleSchema = z.object({
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number(),
});

const replayCallSchema = z.object({
  step: z.number(),
  call: z.enum(["buy", "sell", "hold"]),
  exec_price: z.number(),
  revealed_close: z.number(),
  cash: z.number(),
  btc_qty: z.number(),
  equity: z.number(),
  note: z.string(),
});

const replaySessionResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  session_id: z.number().nullable(),
  scored_eligible: z.boolean(),
  credit_awarded: z.boolean(),
  xp_credit: z.number(),
  step: z.number(),
  total_steps: z.number(),
  history_count: z.number(),
  practice_stack: z.number(),
  cash: z.number(),
  btc_qty: z.number(),
  mark_price: z.number(),
  equity: z.number(),
  candles: z.array(replayCandleSchema),
  calls: z.array(replayCallSchema),
  completed: z.boolean(),
  reveal: z
    .object({
      start_t: z.number(),
      cut_t: z.number(),
      end_t: z.number(),
      cut_price: z.number(),
      final_price: z.number(),
      final_equity: z.number(),
      buy_hold_equity: z.number(),
      practice_pct: z.number(),
      buy_hold_pct: z.number(),
      candles: z.array(patternCandleSchema),
    })
    .nullable(),
});

type ReplaySessionResponse = z.infer<typeof replaySessionResponse>;

function replayEmptyView(message: string): ReplaySessionResponse {
  return {
    ok: false,
    message,
    session_id: null,
    scored_eligible: false,
    credit_awarded: false,
    xp_credit: 0,
    step: 0,
    total_steps: REPLAY_STEPS,
    history_count: REPLAY_HISTORY,
    practice_stack: REPLAY_PRACTICE_STACK,
    cash: REPLAY_PRACTICE_STACK,
    btc_qty: 0,
    mark_price: 0,
    equity: REPLAY_PRACTICE_STACK,
    candles: [],
    calls: [],
    completed: false,
    reveal: null,
  };
}

// The player's view of a session: revealed candles only, no
// timestamps — until completion, when the reveal carries the real
// dates and prices for the whole window.
function replayView(
  row: ReplaySessionRow,
  message: string,
): ReplaySessionResponse {
  const candles = parseReplayCandles(row.candles);
  const calls = parseReplayCalls(row.calls);
  const completed = row.status === "completed";
  const visibleCount = completed
    ? candles.length
    : Math.min(candles.length, REPLAY_HISTORY + row.stepIndex);
  const visible = candles.slice(0, visibleCount);
  const mark = visible[visible.length - 1]?.close ?? 0;
  const equity = row.cash + row.btcQty * mark;
  const cut = candles[REPLAY_HISTORY - 1];
  const last = candles[candles.length - 1];
  return {
    ok: true,
    message,
    session_id: row.id,
    scored_eligible: row.scoredEligible === 1,
    credit_awarded: row.creditAwarded === 1,
    xp_credit: row.creditAwarded === 1 ? XP_PER_REPLAY_DAY : 0,
    step: row.stepIndex,
    total_steps: REPLAY_STEPS,
    history_count: REPLAY_HISTORY,
    practice_stack: REPLAY_PRACTICE_STACK,
    cash: row.cash,
    btc_qty: row.btcQty,
    mark_price: mark,
    equity,
    candles: visible.map((c) => ({
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
    })),
    calls,
    completed,
    reveal:
      completed && cut && last && candles[0]
        ? {
            start_t: candles[0].t,
            cut_t: cut.t,
            end_t: last.t,
            cut_price: cut.close,
            final_price: last.close,
            final_equity: row.finalEquity ?? equity,
            buy_hold_equity:
              row.buyHoldEquity ??
              (REPLAY_PRACTICE_STACK * last.close) / cut.close,
            practice_pct:
              (((row.finalEquity ?? equity) - REPLAY_PRACTICE_STACK) /
                REPLAY_PRACTICE_STACK) *
              100,
            buy_hold_pct: ((last.close - cut.close) / cut.close) * 100,
            candles,
          }
        : null,
  };
}

const replayStatusResponse = z.object({
  ok: z.boolean(),
  today_key: z.string(),
  scored_done_today: z.boolean(),
  xp_per_scored: z.number(),
  practice_stack: z.number(),
  total_steps: z.number(),
  history_count: z.number(),
  completed_today: z.number(),
  last_result: z
    .object({
      final_equity: z.number(),
      buy_hold_equity: z.number(),
      credit_awarded: z.boolean(),
      completed_at: z.string(),
    })
    .nullable(),
});

type ReplayStatusResponse = z.infer<typeof replayStatusResponse>;

async function loadReplayStatus(ctx: Ctx): Promise<ReplayStatusResponse> {
  const db = ctx.db<typeof schema>();
  const todayKey = detroitDayKey(new Date());
  const [credits, sessions] = await Promise.all([
    db.select().from(schema.replayCredits),
    db
      .select()
      .from(schema.replaySessions)
      .orderBy(desc(schema.replaySessions.id)),
  ]);
  const completed = sessions.filter((s) => s.status === "completed");
  const last = completed[0];
  return {
    ok: true,
    today_key: todayKey,
    scored_done_today: credits.some((c) => c.dayKey === todayKey),
    xp_per_scored: XP_PER_REPLAY_DAY,
    practice_stack: REPLAY_PRACTICE_STACK,
    total_steps: REPLAY_STEPS,
    history_count: REPLAY_HISTORY,
    completed_today: completed.filter(
      (s) => s.completedAt && detroitDayKey(s.completedAt) === todayKey,
    ).length,
    last_result:
      last && last.finalEquity != null && last.buyHoldEquity != null
        ? {
            final_equity: last.finalEquity,
            buy_hold_equity: last.buyHoldEquity,
            credit_awarded: last.creditAwarded === 1,
            completed_at: (last.completedAt ?? last.createdAt).toISOString(),
          }
        : null,
  };
}

// ---------- Pattern Rush 60s (Home tab) ----------
// A 60-second speed-read run on REAL historical Coinbase hourly
// candles. The rule, printed in the sheet and implemented exactly:
// show 12 closed hourly candles; the answer is the move from the
// last shown close to the close 3 hourly candles later — Up if
// > +0.15%, Down if < −0.15%, otherwise Sideways. The server deals
// a shuffled pool of windows and stores it whole in rush_sessions;
// start returns ONLY the first window's 12 shown candles
// (timestamps stripped, so the date is hidden, not just
// unrendered), and each answer returns correctness + that window's
// 3 reveal candles (with their real dates) + the next window's 12
// shown. Future/reveal candles never reach the device before the
// tap — the same honesty rule as Pattern Hunter and Bar Replay.
// Practice only: no rush path reads or writes wallet / ledger /
// positions / trades, so no coin can be won, lost, or spent here.
// The first COMPLETED rush of a Detroit day earns XP_PER_RUSH_DAY
// Trader Level XP (rush_credits unique day_key makes a second
// credit impossible); later rushes are practice-only. A quit or
// unfinished run scores nothing, earns no XP, and updates no
// best. The clock is the server's: started_at is stamped when the
// first window is dealt, answers arriving after expiry + grace
// are refused (and finish the run), and finishing is exactly-once
// — a repeat finish returns the recorded result unchanged.

const RUSH_SECONDS = 60;
const RUSH_SHOWN = 12; // hourly candles shown per read
const RUSH_REVEAL = 3; // hourly candles after the cut that decide it
const RUSH_THRESHOLD_PCT = 0.15; // |move| beyond this is Up/Down, else Sideways
const RUSH_GRACE_MS = 1500; // network grace for a tap made before the bell
const RUSH_FIRST_HOUR = Math.floor(Date.UTC(2020, 0, 1) / 3600000);

type RushRead = "up" | "down" | "sideways";
type RushSessionRow = typeof schema.rushSessions.$inferSelect;

function rushAnswerOf(window: PatternCandle[]): {
  answer: RushRead;
  movePct: number;
  baseClose: number;
  finalClose: number;
} {
  const baseClose = window[RUSH_SHOWN - 1]!.close;
  const finalClose = window[RUSH_SHOWN + RUSH_REVEAL - 1]!.close;
  const movePct = ((finalClose - baseClose) / baseClose) * 100;
  const answer: RushRead =
    movePct > RUSH_THRESHOLD_PCT
      ? "up"
      : movePct < -RUSH_THRESHOLD_PCT
        ? "down"
        : "sideways";
  return { answer, movePct, baseClose, finalClose };
}

function parseRushWindows(raw: string): PatternCandle[][] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (w): w is PatternCandle[] =>
        Array.isArray(w) &&
        w.length === RUSH_SHOWN + RUSH_REVEAL &&
        w.every(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            ["t", "open", "high", "low", "close", "volume"].every(
              (k) =>
                typeof (c as Record<string, unknown>)[k] === "number" &&
                Number.isFinite((c as Record<string, unknown>)[k] as number),
            ),
        ),
    );
  } catch {
    return [];
  }
}

// One chunk of rush windows: a random 300-hour stretch of real
// Coinbase hourly candles, cut into windows spaced 30 hours apart
// (15 used + a 15-hour gap) so no dealt window's shown candles can
// ever contain another window's reveal. Every window's 15 hourly
// timestamps must be exactly consecutive — a gappy window is
// dropped, never patched. Returns [] when Coinbase can't be
// reached; callers say so honestly rather than inventing candles.
async function fetchRushChunk(): Promise<PatternCandle[][]> {
  const chunkHours = 300;
  const lastStartHour =
    Math.floor(Date.now() / 3600000) - 48 - chunkHours;
  if (lastStartHour <= RUSH_FIRST_HOUR) return [];
  const startHour =
    RUSH_FIRST_HOUR +
    Math.floor(Math.random() * (lastStartHour - RUSH_FIRST_HOUR));
  const startSec = startHour * 3600;
  const candles = await fetchBtcCandlesWindow(
    new Date(startSec * 1000).toISOString(),
    new Date((startSec + (chunkHours + 1) * 3600) * 1000).toISOString(),
  );
  if (!candles) return [];
  const byT = new Map(candles.map((c) => [c.t, c]));
  const offset = Math.floor(Math.random() * 16); // same offset per chunk keeps the gap
  const windows: PatternCandle[][] = [];
  for (let block = 0; block < 10; block++) {
    const firstT = startSec + (block * 30 + offset) * 3600;
    const window: PatternCandle[] = [];
    for (let i = 0; i < RUSH_SHOWN + RUSH_REVEAL; i++) {
      const c = byT.get(firstT + i * 3600);
      if (!c || c.close <= 0) break;
      window.push(c);
    }
    if (window.length === RUSH_SHOWN + RUSH_REVEAL) windows.push(window);
  }
  return windows;
}

// The dealt pool: four chunks fetched in parallel (≈40 windows —
// more than a 60-second run can read), deduped by first-candle
// time and shuffled so reads jump around history. Null when too
// few real windows came back to run an honest rush.
async function fetchRushPool(): Promise<PatternCandle[][] | null> {
  const chunks = await Promise.all([
    fetchRushChunk(),
    fetchRushChunk(),
    fetchRushChunk(),
    fetchRushChunk(),
  ]);
  const seen = new Set<number>();
  const pool: PatternCandle[][] = [];
  for (const chunk of chunks) {
    for (const w of chunk) {
      const firstT = w[0]!.t;
      if (seen.has(firstT)) continue;
      seen.add(firstT);
      pool.push(w);
    }
  }
  if (pool.length < 16) return null;
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool;
}

const rushLastReadSchema = z.object({
  correct: z.boolean(),
  your_read: z.enum(["up", "down", "sideways"]),
  answer: z.enum(["up", "down", "sideways"]),
  move_pct: z.number(),
  base_close: z.number(),
  final_close: z.number(),
  reveal: z.array(patternCandleSchema),
});

const rushRunResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  session_id: z.number().nullable(),
  state: z.enum(["active", "completed", "quit", "none"]),
  scored_eligible: z.boolean(),
  credit_awarded: z.boolean(),
  xp_credit: z.number(),
  score: z.number(),
  attempted: z.number(),
  current_streak: z.number(),
  best_streak: z.number(),
  window_number: z.number(), // 1-based read being shown (0 when none)
  started_at_ms: z.number().nullable(),
  ends_at_ms: z.number().nullable(),
  server_now_ms: z.number(),
  remaining_ms: z.number(),
  shown: z.array(replayCandleSchema), // 12 shown candles, no timestamps
  last_read: rushLastReadSchema.nullable(),
  personal_best: z.number().nullable(),
  today_best: z.number().nullable(),
});

type RushRunResponse = z.infer<typeof rushRunResponse>;
type RushLastRead = z.infer<typeof rushLastReadSchema>;

const rushStatusResponse = z.object({
  ok: z.boolean(),
  today_key: z.string(),
  xp_earned_today: z.boolean(),
  xp_per_day: z.number(),
  run_seconds: z.number(),
  personal_best: z.number().nullable(),
  today_best: z.number().nullable(),
  completed_today: z.number(),
  last_result: z
    .object({
      score: z.number(),
      attempted: z.number(),
      best_streak: z.number(),
      credit_awarded: z.boolean(),
      completed_at: z.string(),
    })
    .nullable(),
});

type RushStatusResponse = z.infer<typeof rushStatusResponse>;

// Bests derive from COMPLETED runs only — a quit run never counts.
// Today's best is by Detroit completion day.
async function rushBests(ctx: Ctx): Promise<{
  personalBest: number | null;
  todayBest: number | null;
  completedToday: number;
  last: RushSessionRow | null;
}> {
  const db = ctx.db<typeof schema>();
  const todayKey = detroitDayKey(new Date());
  const sessions = await db
    .select()
    .from(schema.rushSessions)
    .orderBy(desc(schema.rushSessions.id));
  const completed = sessions.filter((s) => s.status === "completed");
  const today = completed.filter(
    (s) => s.completedAt && detroitDayKey(s.completedAt) === todayKey,
  );
  return {
    personalBest:
      completed.length > 0
        ? Math.max(...completed.map((s) => s.score))
        : null,
    todayBest:
      today.length > 0 ? Math.max(...today.map((s) => s.score)) : null,
    completedToday: today.length,
    last: completed[0] ?? null,
  };
}

async function loadRushStatus(ctx: Ctx): Promise<RushStatusResponse> {
  const db = ctx.db<typeof schema>();
  const todayKey = detroitDayKey(new Date());
  const [credits, bests] = await Promise.all([
    db.select().from(schema.rushCredits),
    rushBests(ctx),
  ]);
  const last = bests.last;
  return {
    ok: true,
    today_key: todayKey,
    xp_earned_today: credits.some((c) => c.dayKey === todayKey),
    xp_per_day: XP_PER_RUSH_DAY,
    run_seconds: RUSH_SECONDS,
    personal_best: bests.personalBest,
    today_best: bests.todayBest,
    completed_today: bests.completedToday,
    last_result: last
      ? {
          score: last.score,
          attempted: last.attempted,
          best_streak: last.bestStreak,
          credit_awarded: last.creditAwarded === 1,
          completed_at: (last.completedAt ?? last.startedAt).toISOString(),
        }
      : null,
  };
}

// The player's view of a run. While active, `shown` is ONLY the
// current window's 12 shown candles with timestamps stripped — the
// reveal and every later window stay server-side until tapped.
async function rushView(
  ctx: Ctx,
  row: RushSessionRow,
  message: string,
  lastRead: RushLastRead | null = null,
): Promise<RushRunResponse> {
  const windows = parseRushWindows(row.windows);
  const active = row.status === "active";
  const current = active ? windows[row.currentIndex] : undefined;
  const startedMs = row.startedAt.getTime();
  const endsMs = startedMs + RUSH_SECONDS * 1000;
  const nowMs = Date.now();
  const bests = await rushBests(ctx);
  return {
    ok: true,
    message,
    session_id: row.id,
    state: row.status,
    scored_eligible: row.scoredEligible === 1,
    credit_awarded: row.creditAwarded === 1,
    xp_credit: row.creditAwarded === 1 ? XP_PER_RUSH_DAY : 0,
    score: row.score,
    attempted: row.attempted,
    current_streak: row.currentStreak,
    best_streak: row.bestStreak,
    window_number: active && current ? row.currentIndex + 1 : 0,
    started_at_ms: startedMs,
    ends_at_ms: endsMs,
    server_now_ms: nowMs,
    remaining_ms: active ? Math.max(0, endsMs - nowMs) : 0,
    shown: current
      ? current.slice(0, RUSH_SHOWN).map((c) => ({
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
        }))
      : [],
    last_read: lastRead,
    personal_best: bests.personalBest,
    today_best: bests.todayBest,
  };
}

function rushEmptyView(message: string): RushRunResponse {
  return {
    ok: false,
    message,
    session_id: null,
    state: "none",
    scored_eligible: false,
    credit_awarded: false,
    xp_credit: 0,
    score: 0,
    attempted: 0,
    current_streak: 0,
    best_streak: 0,
    window_number: 0,
    started_at_ms: null,
    ends_at_ms: null,
    server_now_ms: Date.now(),
    remaining_ms: 0,
    shown: [],
    last_read: null,
    personal_best: null,
    today_best: null,
  };
}

// Complete a run exactly once and claim today's XP credit if it is
// still unearned. The completion update is conditional on the run
// still being active, so a concurrent finish/answer/quit can never
// complete it twice; the credit insert rides after, and the unique
// day_key refuses a second credit for the day no matter what.
async function finishRushSession(
  ctx: Ctx,
  row: RushSessionRow,
): Promise<RushSessionRow> {
  const db = ctx.db<typeof schema>();
  if (row.status !== "active") return row;
  const updated = await db
    .update(schema.rushSessions)
    .set({ status: "completed", completedAt: new Date() })
    .where(
      and(
        eq(schema.rushSessions.id, row.id),
        eq(schema.rushSessions.status, "active"),
      ),
    )
    .returning();
  const completedRow = updated[0];
  if (!completedRow) {
    const rows = await db
      .select()
      .from(schema.rushSessions)
      .where(eq(schema.rushSessions.id, row.id));
    return rows[0] ?? row;
  }
  let creditAwarded = false;
  try {
    await db.insert(schema.rushCredits).values({
      dayKey: detroitDayKey(new Date()),
      sessionId: row.id,
      xp: XP_PER_RUSH_DAY,
    });
    creditAwarded = true;
  } catch {
    // Today's credit was already earned — this run is practice-only.
  }
  if (creditAwarded) {
    await db
      .update(schema.rushSessions)
      .set({ creditAwarded: 1 })
      .where(eq(schema.rushSessions.id, row.id));
  }
  const rows = await db
    .select()
    .from(schema.rushSessions)
    .where(eq(schema.rushSessions.id, row.id));
  return rows[0] ?? completedRow;
}

// ---------- Receipts Wall (Profile row → sheet) ----------
// Read-only derivation for the three receipt categories the client
// cannot see whole (the biggest duel win, best closed trade, and
// title moments derive client-side from getState). Nothing here
// writes: Daily Pick rows are read already-settled only — this
// path never calls settleDueDailyPicks, so opening Receipts can
// never settle a pick or pay its coins — and season rows are read
// as stored, never through ensureSeasons, so no season is created,
// closed, or stamped by looking at the wall. A category with no
// real event behind it returns null and simply does not appear.
const receiptsResponse = z.object({
  ok: z.boolean(),
  pick_streak: z
    .object({
      length: z.number(),
      start_day_key: z.string(),
      end_day_key: z.string(),
      coins_earned: z.number(),
      final_pick: dailyPickRowSchema,
    })
    .nullable(),
  pattern_best_day: z
    .object({
      day_key: z.string(),
      correct_count: z.number(),
      answered_count: z.number(),
      coins_earned: z.number(),
    })
    .nullable(),
  season_milestone: z
    .object({
      season: z.number(),
      milestone_id: z.string(),
      name: z.string(),
      threshold: z.number(),
      coins: z.number(),
      flair_label: z.string().nullable(),
      points: z.number(),
      claimed: z.boolean(),
      claimed_at: z.string().nullable(),
      start_day: z.string(),
      end_day: z.string(),
    })
    .nullable(),
});
type ReceiptsResponse = z.infer<typeof receiptsResponse>;

async function loadReceipts(ctx: Ctx): Promise<ReceiptsResponse> {
  const db = ctx.db<typeof schema>();
  const [pickRows, patternRows, seasonRows, claimRows] = await Promise.all([
    db.select().from(schema.dailyPicks).orderBy(asc(schema.dailyPicks.dayKey)),
    db.select().from(schema.patternHunterPlays),
    db.select().from(schema.seasons).orderBy(asc(schema.seasons.id)),
    db.select().from(schema.seasonClaims),
  ]);

  // Longest run of correct settled picks on consecutive Detroit
  // days. Unsettled rows never count (and are never settled here);
  // a missed or skipped day breaks the run. Ties go to the most
  // recent run.
  let pickStreak: ReceiptsResponse["pick_streak"] = null;
  let run: DailyPickRow[] = [];
  const settledPicks = pickRows.filter(
    (r) => r.settledAt != null && r.correct != null,
  );
  for (const row of settledPicks) {
    const prev = run[run.length - 1];
    if (
      row.correct === 1 &&
      prev != null &&
      dayKeyDiff(prev.dayKey, row.dayKey) === 1
    ) {
      run.push(row);
    } else {
      run = row.correct === 1 ? [row] : [];
    }
    if (run.length > 0 && (pickStreak == null || run.length >= pickStreak.length)) {
      const first = run[0]!;
      const last = run[run.length - 1]!;
      pickStreak = {
        length: run.length,
        start_day_key: first.dayKey,
        end_day_key: last.dayKey,
        coins_earned: run.reduce((s, r) => s + r.reward, 0),
        final_pick: dailyPickToApi(last),
      };
    }
  }

  // Best Pattern Hunter day: most correct rounds, then most coins
  // earned, then the newest day. A day with no correct round is
  // not a receipt.
  const byDay = new Map<
    string,
    { correct: number; answered: number; coins: number }
  >();
  for (const r of patternRows) {
    if (r.answeredAt == null) continue;
    const day = byDay.get(r.dayKey) ?? { correct: 0, answered: 0, coins: 0 };
    day.answered += 1;
    if (r.correct === 1) day.correct += 1;
    day.coins += r.reward;
    byDay.set(r.dayKey, day);
  }
  let patternBest: ReceiptsResponse["pattern_best_day"] = null;
  for (const [dayKey, day] of byDay) {
    if (day.correct < 1) continue;
    if (
      patternBest == null ||
      day.correct > patternBest.correct_count ||
      (day.correct === patternBest.correct_count &&
        (day.coins > patternBest.coins_earned ||
          (day.coins === patternBest.coins_earned &&
            dayKey > patternBest.day_key)))
    ) {
      patternBest = {
        day_key: dayKey,
        correct_count: day.correct,
        answered_count: day.answered,
        coins_earned: day.coins,
      };
    }
  }

  // Highest season milestone actually reached (points at or past
  // its threshold, claimed or still claimable) across every stored
  // season. Points derive exactly as the season sheet derives
  // them; a closed season reads its stamped final points.
  let seasonMilestone: ReceiptsResponse["season_milestone"] = null;
  for (const row of seasonRows) {
    const points =
      row.finalPoints ??
      (await computeSeasonPoints(ctx, row.startDayKey, row.endDayKey)).total;
    for (const m of SEASON_MILESTONES) {
      if (points < m.threshold) continue;
      if (
        seasonMilestone != null &&
        (m.threshold < seasonMilestone.threshold ||
          (m.threshold === seasonMilestone.threshold &&
            row.id <= seasonMilestone.season))
      ) {
        continue;
      }
      const claim = claimRows.find(
        (c) => c.seasonId === row.id && c.milestoneId === m.id,
      );
      seasonMilestone = {
        season: row.id,
        milestone_id: m.id,
        name: m.name,
        threshold: m.threshold,
        coins: m.coins,
        flair_label:
          m.id === SEASON_FLAIR_MILESTONE ? seasonFlairLabel(row.id) : null,
        points,
        claimed: claim != null,
        claimed_at: claim ? claim.claimedAt.toISOString() : null,
        start_day: row.startDayKey,
        end_day: row.endDayKey,
      };
    }
  }

  return {
    ok: true,
    pick_streak: pickStreak,
    pattern_best_day: patternBest,
    season_milestone: seasonMilestone,
  };
}

// ---------- Personal Records + Tiered Medals (Profile row → sheet) ----------
// Eight personal records, each derived read-only from the real
// record with the same rules the rest of the game already uses, so
// a figure here can never disagree with its home surface:
// - duel score / pot / win streak read finished duels in record
//   (id) order — the order bestWinStreak and the bounty read, so
//   the streak here is the fighter card's best streak;
// - best closed trade is the Trade Journal's FIFO walk (ledger
//   coin amounts), best slice by booked coins;
// - Daily Pick streak reads already-settled picks only — this
//   path never settles a pick, exactly like Receipts;
// - Pattern Hunter best day groups answered rounds by quiz day;
// - Season Points read stored season rows (final points when
//   stamped, else the season sheet's own derivation) — no season
//   is created, closed, or stamped by looking;
// - play streak is the streak calendar's best: consecutive
//   Detroit days with a trade or duel entered, freeze-saved days
//   counting, read with applyAutoFreeze=false so looking records
//   no freeze.
// A record with no underlying event returns value null and reads
// as none yet — never zero-filled. A real best below bronze (a
// 1-pick streak, a −0.13-coin best close) shows its real value
// with the exact gap to bronze. No coins are paid for records:
// merit, not farming. Tier thresholds are printed on every card
// and anchored to the game's own scale (room pots 100/200/500,
// the 3-win bounty line, a perfect 3/3 Pattern Hunter day, the
// season track's milestone ladder).
const PERSONAL_RECORD_DEFS = [
  { key: "best_duel_score", label: "Best duel score", bronze: 55, silver: 70, gold: 85 },
  { key: "biggest_pot", label: "Biggest pot won", bronze: 100, silver: 200, gold: 500 },
  { key: "duel_win_streak", label: "Longest duel win streak", bronze: 3, silver: 5, gold: 8 },
  { key: "best_closed_trade", label: "Best closed trade", bronze: 5, silver: 25, gold: 100 },
  { key: "daily_pick_streak", label: "Longest Daily Pick streak", bronze: 2, silver: 4, gold: 7 },
  { key: "pattern_best_day", label: "Best Pattern Hunter day", bronze: 1, silver: 2, gold: 3 },
  { key: "season_points", label: "Most Season Points in a season", bronze: 100, silver: 275, gold: 550 },
  { key: "play_streak", label: "Longest play streak", bronze: 3, silver: 7, gold: 14 },
] as const;
type PersonalRecordDef = (typeof PERSONAL_RECORD_DEFS)[number];
type RecordTier = "none" | "bronze" | "silver" | "gold";
const RECORD_TIER_RANK: Record<RecordTier, number> = {
  none: 0,
  bronze: 1,
  silver: 2,
  gold: 3,
};

const recordSourceSchema = z.object({
  label: z.string().nullable(),
  detail: z.string().nullable(),
  duel_id: z.number().nullable(),
  sell_id: z.number().nullable(),
  pick_streak: z
    .object({
      length: z.number(),
      start_day_key: z.string(),
      end_day_key: z.string(),
      coins_earned: z.number(),
      final_pick: dailyPickRowSchema,
    })
    .nullable(),
  pattern_day: z
    .object({
      day_key: z.string(),
      correct_count: z.number(),
      answered_count: z.number(),
      coins_earned: z.number(),
    })
    .nullable(),
  season: z
    .object({
      season: z.number(),
      start_day: z.string(),
      end_day: z.string(),
      running: z.boolean(),
    })
    .nullable(),
  play_span: z
    .object({ start_day: z.string(), end_day: z.string() })
    .nullable(),
});
type RecordSource = z.infer<typeof recordSourceSchema>;

const personalRecordSchema = z.object({
  key: z.string(),
  label: z.string(),
  value: z.number().nullable(),
  tier: z.enum(["none", "bronze", "silver", "gold"]),
  thresholds: z.object({
    bronze: z.number(),
    silver: z.number(),
    gold: z.number(),
  }),
  next_tier: z.enum(["bronze", "silver", "gold"]).nullable(),
  gap: z.number().nullable(),
  source: recordSourceSchema,
});
type PersonalRecord = z.infer<typeof personalRecordSchema>;

const recordMomentSchema = z.object({
  key: z.string(),
  label: z.string(),
  value: z.number(),
  tier: z.enum(["bronze", "silver", "gold"]),
  kind: z.enum(["board", "tier_up", "new_pr"]),
  previous_value: z.number().nullable(),
  previous_tier: z.enum(["none", "bronze", "silver", "gold"]),
});
type RecordMoment = z.infer<typeof recordMomentSchema>;

const personalRecordsResponse = z.object({
  ok: z.boolean(),
  records: z.array(personalRecordSchema),
  pending_moments: z.array(recordMomentSchema),
  has_baseline: z.boolean(),
  medal_count: z.number(),
});
type PersonalRecordsResponse = z.infer<typeof personalRecordsResponse>;

const claimRecordMomentsResponse = z.object({
  ok: z.boolean(),
  moments: z.array(recordMomentSchema),
  records: z.array(personalRecordSchema),
});
type ClaimRecordMomentsResponse = z.infer<typeof claimRecordMomentsResponse>;

function emptyRecordSource(): RecordSource {
  return {
    label: null,
    detail: null,
    duel_id: null,
    sell_id: null,
    pick_streak: null,
    pattern_day: null,
    season: null,
    play_span: null,
  };
}

// Detroit date label for an instant ("Nov 17, 2026") — the same
// reading the share cards use, so a record's date matches its card.
function detroitDateLabel(d: Date): string {
  return d.toLocaleDateString("en-US", {
    timeZone: "America/Detroit",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

// Compact Detroit day-key range ("Nov 16–17, 2026",
// "Nov 17 – Dec 12, 2026", full years when they differ).
function dayKeyRangeLabel(startKey: string, endKey: string): string {
  if (startKey === endKey) return shortDayLabel(startKey) + `, ${startKey.slice(0, 4)}`;
  const sameYear = startKey.slice(0, 4) === endKey.slice(0, 4);
  const sameMonth = sameYear && startKey.slice(5, 7) === endKey.slice(5, 7);
  if (sameMonth) {
    return `${shortDayLabel(startKey)}–${Number(endKey.slice(8, 10))}, ${startKey.slice(0, 4)}`;
  }
  if (sameYear) {
    return `${shortDayLabel(startKey)} – ${shortDayLabel(endKey)}, ${startKey.slice(0, 4)}`;
  }
  return `${shortDayLabel(startKey)}, ${startKey.slice(0, 4)} – ${shortDayLabel(endKey)}, ${endKey.slice(0, 4)}`;
}

function recordTierOf(def: PersonalRecordDef, value: number | null): RecordTier {
  if (value == null) return "none";
  if (value >= def.gold) return "gold";
  if (value >= def.silver) return "silver";
  if (value >= def.bronze) return "bronze";
  return "none";
}

function buildPersonalRecord(
  def: PersonalRecordDef,
  value: number | null,
  source: RecordSource,
): PersonalRecord {
  const tier = recordTierOf(def, value);
  const nextTier: "bronze" | "silver" | "gold" | null =
    tier === "gold"
      ? null
      : tier === "silver"
        ? "gold"
        : tier === "bronze"
          ? "silver"
          : "bronze";
  return {
    key: def.key,
    label: def.label,
    value,
    tier,
    thresholds: { bronze: def.bronze, silver: def.silver, gold: def.gold },
    next_tier: nextTier,
    // No gap from nothing: a none-yet record states the bronze
    // threshold itself, never a gap measured from an invented 0.
    gap:
      value != null && nextTier != null ? def[nextTier] - value : null,
    source,
  };
}

function recordDef(key: string): PersonalRecordDef {
  const def = PERSONAL_RECORD_DEFS.find((d) => d.key === key);
  if (!def) throw new Error(`Unknown personal record ${key}`);
  return def;
}

// Coins actually credited for a duel win — the server twin of the
// client's duelPayoutCoins fallback for pre-payout-column rows.
function duelWinPayout(d: DuelRow): number {
  if (d.payoutCoins != null) return d.payoutCoins;
  if (d.winner !== "you") return 0;
  return d.kind === "comeback" ? COMEBACK_WIN_COINS : d.wager + d.opponentEscrow;
}

async function derivePersonalRecords(ctx: Ctx): Promise<PersonalRecord[]> {
  const db = ctx.db<typeof schema>();
  const [
    duelRows,
    tradeRows,
    txnRows,
    positionRows,
    pickRows,
    patternRows,
    seasonRows,
    saveRows,
  ] = await Promise.all([
    db.select().from(schema.duels).orderBy(asc(schema.duels.id)),
    db.select().from(schema.trades).orderBy(asc(schema.trades.id)),
    db.select().from(schema.walletTxns).orderBy(asc(schema.walletTxns.id)),
    db.select().from(schema.positions),
    db.select().from(schema.dailyPicks).orderBy(asc(schema.dailyPicks.dayKey)),
    db.select().from(schema.patternHunterPlays),
    db.select().from(schema.seasons).orderBy(asc(schema.seasons.id)),
    db.select().from(schema.streakSaves),
  ]);
  const todayKey = detroitDayKey(new Date());
  const completed = duelRows.filter(
    (d) => d.status === "completed" && d.winner != null,
  );
  const records: PersonalRecord[] = [];

  // Best duel score: the 5-part badge score total stamped at
  // settlement (0–100 scale; points settle sprint duels, the score
  // is the performance number). Ties go to the most recent duel.
  {
    const def = recordDef("best_duel_score");
    let best: DuelRow | null = null;
    for (const d of completed) {
      if (d.yourScore == null) continue;
      if (best == null || d.yourScore >= (best.yourScore ?? -Infinity)) {
        best = d;
      }
    }
    if (best && best.yourScore != null) {
      const pot = best.wager + best.opponentEscrow;
      const source = emptyRecordSource();
      source.label = `vs ${best.opponent} (BOT) · ${detroitDateLabel(best.completedAt ?? best.createdAt)}`;
      source.detail =
        `Final score ${best.yourScore.toFixed(1)}` +
        (best.oppScore != null ? `–${best.oppScore.toFixed(1)}` : "") +
        ` · ${best.winner === "you" ? "won" : "lost"}` +
        (pot > 0 ? ` · ${pot}-coin pot` : " · free room");
      source.duel_id = best.id;
      records.push(buildPersonalRecord(def, best.yourScore, source));
    } else {
      const source = emptyRecordSource();
      source.detail =
        completed.length > 0
          ? "No finished duel has a stamped score yet"
          : "No finished duel yet";
      records.push(buildPersonalRecord(def, null, source));
    }
  }

  // Biggest pot won: wager + matched escrow on a duel you won.
  // Ties break on coins actually taken (a bounty breaks a pot
  // tie), then most recent — the Receipts biggest-win order.
  {
    const def = recordDef("biggest_pot");
    let best: DuelRow | null = null;
    let bestPot = -1;
    let bestPayout = -1;
    for (const d of completed) {
      if (d.winner !== "you") continue;
      const pot = d.wager + d.opponentEscrow;
      const payout = duelWinPayout(d);
      if (pot > bestPot || (pot === bestPot && payout >= bestPayout)) {
        best = d;
        bestPot = pot;
        bestPayout = payout;
      }
    }
    if (best) {
      const source = emptyRecordSource();
      source.label = `vs ${best.opponent} (BOT) · ${detroitDateLabel(best.completedAt ?? best.createdAt)}`;
      source.detail =
        bestPot > 0
          ? `${best.wager} from you · ${best.opponentEscrow} from ${best.opponent} (BOT) · you took ${bestPayout} coins`
          : best.kind === "title"
            ? "Free title fight — the belt was the prize, no pot"
            : `Comeback room — free entry, win paid ${bestPayout} coins, no pot`;
      source.duel_id = best.id;
      records.push(buildPersonalRecord(def, bestPot, source));
    } else {
      const source = emptyRecordSource();
      source.detail =
        completed.length > 0 ? "No duel win yet" : "No finished duel yet";
      records.push(buildPersonalRecord(def, null, source));
    }
  }

  // Longest duel win streak: longest run of wins among finished
  // duels in record order — the same walk as bestWinStreak, so
  // this is the fighter card's number with its run named. Ties go
  // to the most recent run.
  {
    const def = recordDef("duel_win_streak");
    let run: DuelRow[] = [];
    let bestRun: DuelRow[] = [];
    for (const d of completed) {
      run = d.winner === "you" ? [...run, d] : [];
      if (run.length > 0 && run.length >= bestRun.length) {
        bestRun = run;
      }
    }
    if (bestRun.length > 0) {
      const first = bestRun[0]!;
      const last = bestRun[bestRun.length - 1]!;
      const source = emptyRecordSource();
      source.label = dayKeyRangeLabel(
        detroitDayKey(first.completedAt ?? first.createdAt),
        detroitDayKey(last.completedAt ?? last.createdAt),
      );
      source.detail = `${bestRun.length} straight: ${bestRun
        .map((d) => `${d.opponent} (BOT)`)
        .join(", ")}`;
      source.duel_id = last.id;
      records.push(buildPersonalRecord(def, bestRun.length, source));
    } else if (completed.length > 0) {
      const source = emptyRecordSource();
      source.detail = "No duel win yet — the streak starts with the first win";
      records.push(buildPersonalRecord(def, 0, source));
    } else {
      const source = emptyRecordSource();
      source.detail = "No finished duel yet";
      records.push(buildPersonalRecord(def, null, source));
    }
  }

  // Best closed trade: the journal's FIFO walk, best slice by
  // booked coins. The journal gates its best behind the 3-close
  // scorecard unlock; below that its slice list is complete
  // (under 3 closes), so the best slice is read from there —
  // either way the figure is the journal's own.
  {
    const def = recordDef("best_closed_trade");
    const hasOpenBtc = positionRows.some(
      (p) => p.symbol.toUpperCase() === "BTC" && p.qty > 0,
    );
    const journal = computeTradeJournal(tradeRows, txnRows, hasOpenBtc);
    const best =
      journal.best ??
      journal.slices.reduce<JournalSlice | null>(
        (acc, s) => (acc == null || s.pnl_coins > acc.pnl_coins ? s : acc),
        null,
      );
    if (best) {
      const fmt2 = (n: number) =>
        n.toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
      const fmtUsd = (n: number) =>
        `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
      const source = emptyRecordSource();
      source.label = `BTC/USD · sold ${detroitDateLabel(new Date(best.exit_at))}`;
      source.detail = `${fmt2(best.coins_out)} coins out · ${fmt2(best.coins_in)} coins in · entry ${fmtUsd(best.entry_price)} → exit ${fmtUsd(best.exit_price)}`;
      source.sell_id = best.sell_id;
      records.push(buildPersonalRecord(def, best.pnl_coins, source));
    } else {
      const source = emptyRecordSource();
      source.detail = "No closed BTC trade yet — open BTC doesn't count until it closes";
      records.push(buildPersonalRecord(def, null, source));
    }
  }

  // Longest Daily Pick streak: correct settled picks on
  // consecutive Detroit days (the Receipts walk). Unsettled picks
  // never count and are never settled here.
  {
    const def = recordDef("daily_pick_streak");
    const settled = pickRows.filter(
      (r) => r.settledAt != null && r.correct != null,
    );
    let run: DailyPickRow[] = [];
    let bestRun: DailyPickRow[] = [];
    for (const row of settled) {
      const prev = run[run.length - 1];
      if (
        row.correct === 1 &&
        prev != null &&
        dayKeyDiff(prev.dayKey, row.dayKey) === 1
      ) {
        run = [...run, row];
      } else {
        run = row.correct === 1 ? [row] : [];
      }
      if (run.length > 0 && run.length >= bestRun.length) {
        bestRun = run;
      }
    }
    if (bestRun.length > 0) {
      const first = bestRun[0]!;
      const last = bestRun[bestRun.length - 1]!;
      const coins = bestRun.reduce((s, r) => s + r.reward, 0);
      const source = emptyRecordSource();
      source.label = dayKeyRangeLabel(first.dayKey, last.dayKey);
      source.detail = `${bestRun.length} correct in a row · +${coins} coins · final call ${last.pick.toUpperCase()}`;
      source.pick_streak = {
        length: bestRun.length,
        start_day_key: first.dayKey,
        end_day_key: last.dayKey,
        coins_earned: coins,
        final_pick: dailyPickToApi(last),
      };
      records.push(buildPersonalRecord(def, bestRun.length, source));
    } else if (settled.length > 0) {
      const source = emptyRecordSource();
      source.detail = `${settled.length} settled pick${settled.length === 1 ? "" : "s"} · none correct yet`;
      records.push(buildPersonalRecord(def, 0, source));
    } else {
      const source = emptyRecordSource();
      source.detail = "No settled Daily Pick yet";
      records.push(buildPersonalRecord(def, null, source));
    }
  }

  // Best Pattern Hunter day: most correct rounds in one quiz day,
  // then most coins, then the newest day (the Receipts order).
  {
    const def = recordDef("pattern_best_day");
    const byDay = new Map<
      string,
      { correct: number; answered: number; coins: number }
    >();
    for (const r of patternRows) {
      if (r.answeredAt == null) continue;
      const day = byDay.get(r.dayKey) ?? { correct: 0, answered: 0, coins: 0 };
      day.answered += 1;
      if (r.correct === 1) day.correct += 1;
      day.coins += r.reward;
      byDay.set(r.dayKey, day);
    }
    let bestDay: {
      dayKey: string;
      correct: number;
      answered: number;
      coins: number;
    } | null = null;
    for (const [dayKey, day] of byDay) {
      if (
        bestDay == null ||
        day.correct > bestDay.correct ||
        (day.correct === bestDay.correct &&
          (day.coins > bestDay.coins ||
            (day.coins === bestDay.coins && dayKey > bestDay.dayKey)))
      ) {
        bestDay = { dayKey, ...day };
      }
    }
    if (bestDay) {
      const source = emptyRecordSource();
      source.label = dayKeyRangeLabel(bestDay.dayKey, bestDay.dayKey);
      source.detail = `${bestDay.correct} of ${bestDay.answered} correct · +${bestDay.coins} coins`;
      source.pattern_day = {
        day_key: bestDay.dayKey,
        correct_count: bestDay.correct,
        answered_count: bestDay.answered,
        coins_earned: bestDay.coins,
      };
      records.push(buildPersonalRecord(def, bestDay.correct, source));
    } else {
      const source = emptyRecordSource();
      source.detail = "No Pattern Hunter round answered yet";
      records.push(buildPersonalRecord(def, null, source));
    }
  }

  // Most Season Points in a season: stored season rows only,
  // final points when stamped, else the season sheet's own
  // derivation over the window. A running season is labeled as
  // still growing — its total is a best-so-far, not a final.
  {
    const def = recordDef("season_points");
    let best: {
      row: SeasonRow;
      points: number;
      breakdown: SeasonPoints["breakdown"];
    } | null = null;
    for (const row of seasonRows) {
      const pts = await computeSeasonPoints(ctx, row.startDayKey, row.endDayKey);
      const points = row.finalPoints ?? pts.total;
      if (best == null || points >= best.points) {
        best = { row, points, breakdown: pts.breakdown };
      }
    }
    if (best) {
      const running = best.row.closedAt == null && todayKey <= best.row.endDayKey;
      const partNames: Record<string, string> = {
        duel: "finished duels",
        quest: "quests",
        pick: "Daily Picks",
        pattern: "Pattern Hunter",
        sale: "BTC sales",
      };
      const parts = best.breakdown
        .filter((b) => b.points > 0)
        .map((b) => `${b.points} from ${partNames[b.key] ?? b.key}`);
      const source = emptyRecordSource();
      source.label = `Season ${best.row.id} · ${dayKeyRangeLabel(best.row.startDayKey, best.row.endDayKey)}`;
      source.detail =
        (running
          ? "Season still running — this total can still grow"
          : "Final total for the season") +
        (parts.length > 0 && best.row.finalPoints == null
          ? ` · ${parts.join(" · ")}`
          : "");
      source.season = {
        season: best.row.id,
        start_day: best.row.startDayKey,
        end_day: best.row.endDayKey,
        running,
      };
      records.push(buildPersonalRecord(def, best.points, source));
    } else {
      const source = emptyRecordSource();
      source.detail = "No season on the record yet";
      records.push(buildPersonalRecord(def, null, source));
    }
  }

  // Longest play streak: the streak calendar's best — longest
  // run of consecutive counted days (trade/duel days plus
  // freeze-saved days and the one covered head gap), never less
  // than the current flame number. Read-only: the freeze walk
  // records nothing here.
  {
    const def = recordDef("play_streak");
    const streak = await computeStreak(ctx, false);
    const played = new Set<string>();
    for (const t of tradeRows) played.add(detroitDayKey(t.createdAt));
    for (const d of duelRows) played.add(detroitDayKey(d.createdAt));
    const savedDays = new Set(saveRows.map((s) => s.dayKey));
    const countedAll = new Set<string>([...played, ...savedDays]);
    if (streak.virtualFreezeDay) countedAll.add(streak.virtualFreezeDay);
    let bestRun = 0;
    let bestStart: string | null = null;
    let bestEnd: string | null = null;
    let run = 0;
    let runStart: string | null = null;
    let prev: string | null = null;
    for (const key of [...countedAll].filter((k) => k <= todayKey).sort()) {
      if (prev != null && addDaysKey(prev, 1) === key) {
        run += 1;
      } else {
        run = 1;
        runStart = key;
      }
      if (run >= bestRun) {
        bestRun = run;
        bestStart = runStart;
        bestEnd = key;
      }
      prev = key;
    }
    const best = Math.max(bestRun, streak.days);
    if (best > 0 && bestStart != null && bestEnd != null) {
      const source = emptyRecordSource();
      if (streak.days > bestRun && streak.countedDays.length > 0) {
        // At-risk current run spanning its unsaved gap: the flame
        // number is the best, and the span says so plainly.
        const sorted = [...streak.countedDays].sort();
        const start = sorted[0]!;
        const end = sorted[sorted.length - 1]!;
        source.label = dayKeyRangeLabel(start, end);
        source.detail =
          `Current run · a trade or duel entered each counted day` +
          (streak.gapDay
            ? ` · ${dayKeyRangeLabel(streak.gapDay, streak.gapDay)} missed and not saved yet`
            : "");
        source.play_span = { start_day: start, end_day: end };
      } else {
        let freezeDays = 0;
        for (
          let k = bestStart;
          k <= bestEnd;
          k = addDaysKey(k, 1)
        ) {
          if (savedDays.has(k) || k === streak.virtualFreezeDay) {
            freezeDays += 1;
          }
        }
        source.label = dayKeyRangeLabel(bestStart, bestEnd);
        source.detail =
          freezeDays > 0
            ? `A trade or duel entered each day · ${freezeDays} freeze-saved day${freezeDays === 1 ? "" : "s"} inside the run`
            : "A trade or duel entered every day of the run";
        source.play_span = { start_day: bestStart, end_day: bestEnd };
      }
      records.push(buildPersonalRecord(def, best, source));
    } else {
      const source = emptyRecordSource();
      source.detail = "No trade or duel day on the record yet";
      records.push(buildPersonalRecord(def, null, source));
    }
  }

  return records;
}

// The one-time moment bookkeeping. The snapshot row holds the
// record values/tiers the player has already had a moment for.
// A moment is pending when:
// - there is no snapshot yet and a record already holds a medal
//   (the board posting: earned medals get their moment once,
//   below-bronze bests baseline silently), or
// - a record's tier rose past the snapshot, or
// - a medal record's value beat its snapshot best (a new PR
//   inside the same tier). Season Points celebrate at tier-ups
//   only: while a season runs its total grows by playing, and a
//   moment per points gain would be spam, not a record moment.
// Below-bronze improvements never fire and never advance the
// snapshot on their own, so the eventual bronze tier-up still
// compares against the last celebrated best.
type RecordSnapshot = Record<string, { value: number | null; tier: number }>;

function parseRecordSnapshot(raw: string): RecordSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed == null || typeof parsed !== "object") return null;
    const out: RecordSnapshot = {};
    for (const [key, entry] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (entry == null || typeof entry !== "object") continue;
      const e = entry as { value?: unknown; tier?: unknown };
      out[key] = {
        value: typeof e.value === "number" ? e.value : null,
        tier: typeof e.tier === "number" ? e.tier : 0,
      };
    }
    return out;
  } catch {
    return null;
  }
}

function tierNameOfRank(rank: number): RecordTier {
  return rank >= 3 ? "gold" : rank === 2 ? "silver" : rank === 1 ? "bronze" : "none";
}

function pendingRecordMoments(
  records: PersonalRecord[],
  snapshot: RecordSnapshot | null,
): RecordMoment[] {
  const moments: RecordMoment[] = [];
  for (const record of records) {
    if (record.value == null || record.tier === "none") continue;
    const seen = snapshot?.[record.key];
    if (snapshot == null || seen == null) {
      moments.push({
        key: record.key,
        label: record.label,
        value: record.value,
        tier: record.tier,
        kind: "board",
        previous_value: null,
        previous_tier: "none",
      });
      continue;
    }
    const rank = RECORD_TIER_RANK[record.tier];
    if (rank > seen.tier) {
      moments.push({
        key: record.key,
        label: record.label,
        value: record.value,
        tier: record.tier,
        kind: "tier_up",
        previous_value: seen.value,
        previous_tier: tierNameOfRank(seen.tier),
      });
    } else if (
      record.key !== "season_points" &&
      seen.tier >= 1 &&
      seen.value != null &&
      record.value > seen.value + 1e-9
    ) {
      moments.push({
        key: record.key,
        label: record.label,
        value: record.value,
        tier: record.tier,
        kind: "new_pr",
        previous_value: seen.value,
        previous_tier: tierNameOfRank(seen.tier),
      });
    }
  }
  return moments;
}

async function loadPersonalRecords(
  ctx: Ctx,
): Promise<PersonalRecordsResponse> {
  const db = ctx.db<typeof schema>();
  const records = await derivePersonalRecords(ctx);
  const rows = await db.select().from(schema.personalRecordMoments);
  const row = rows[0];
  const snapshot = row ? parseRecordSnapshot(row.snapshot) : null;
  return {
    ok: true,
    records,
    pending_moments: pendingRecordMoments(records, snapshot),
    has_baseline: row != null && snapshot != null,
    medal_count: records.filter((r) => r.tier !== "none").length,
  };
}

// Claim the pending moments exactly once: recompute against the
// snapshot, then advance the snapshot with a conditional write
// (first insert, or update where the version still matches the
// read). Only the claim whose write lands returns the moments;
// a racing Profile open claims nothing and shows nothing. The
// snapshot row is the only write — no coins or record rows move.
async function claimPersonalRecordMoments(
  ctx: Ctx,
): Promise<ClaimRecordMomentsResponse> {
  const db = ctx.db<typeof schema>();
  const records = await derivePersonalRecords(ctx);
  const rows = await db.select().from(schema.personalRecordMoments);
  const row = rows[0];
  const snapshot = row ? parseRecordSnapshot(row.snapshot) : null;
  const moments = pendingRecordMoments(records, snapshot);
  if (moments.length === 0) {
    return { ok: true, moments: [], records };
  }
  const nextSnapshot: RecordSnapshot = {};
  for (const record of records) {
    nextSnapshot[record.key] = {
      value: record.value,
      tier: RECORD_TIER_RANK[record.tier],
    };
  }
  const snapshotJson = JSON.stringify(nextSnapshot);
  if (!row || snapshot == null) {
    // First claim ever (or a snapshot that no longer parses —
    // self-heal by replacing it under the version guard below
    // when a row exists).
    if (!row) {
      try {
        await db.insert(schema.personalRecordMoments).values({
          id: 1,
          snapshot: snapshotJson,
          version: 1,
          updatedAt: new Date(),
        });
      } catch {
        const now = await db.select().from(schema.personalRecordMoments);
        if (now.length > 0) return { ok: true, moments: [], records };
        throw new Error("Personal Records moment could not be recorded.");
      }
      return { ok: true, moments, records };
    }
  }
  const updated = await db
    .update(schema.personalRecordMoments)
    .set({
      snapshot: snapshotJson,
      version: row.version + 1,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.personalRecordMoments.id, 1),
        eq(schema.personalRecordMoments.version, row.version),
      ),
    )
    .returning({ id: schema.personalRecordMoments.id });
  if (updated.length === 0) {
    return { ok: true, moments: [], records };
  }
  return { ok: true, moments, records };
}

// ---------- Trophy Showcase Pins (Profile fighter card) ----------
// Three showcase slots on the fighter card, pinned from moments
// already earned on the real record — nothing else is ever
// listed: title-history moments involving the player (belt/crown,
// never the opening house rows), the Receipts Wall cards (biggest
// duel win, best closed trade, longest Daily Pick streak, best
// Pattern Hunter day, highest season milestone reached), tiered
// medals at bronze or better, and claimed season flair. The same
// underlying event is never listed twice under two names (a flair
// milestone receipt covers that season's flair; the season
// title-history rows are the flair/track moments, not a second
// copy). Pins are cosmetic identity only: no coin, score, XP, or
// settlement path reads them, and setShowcasePins refuses any id
// outside this derived earned set. Derivation is read-only —
// settled picks only, stored season rows only, exactly like
// Receipts and Personal Records.
const showcaseMomentSchema = z.object({
  id: z.string(),
  category: z.enum(["title", "receipt", "medal", "flair"]),
  glyph: z.enum([
    "belt",
    "crown",
    "swords",
    "chart",
    "target",
    "candles",
    "season",
    "medal",
  ]),
  kicker: z.string(),
  headline: z.string(),
  detail: z.string(),
  short: z.string(),
  tier: z.enum(["bronze", "silver", "gold"]).nullable(),
  duel_id: z.number().nullable(),
  sell_id: z.number().nullable(),
  title_history_id: z.number().nullable(),
  record_key: z.string().nullable(),
  season: z.number().nullable(),
});
type ShowcaseMoment = z.infer<typeof showcaseMomentSchema>;

const showcaseResponse = z.object({
  ok: z.boolean(),
  // Exactly 3 slot positions; null = empty slot. Slot identity
  // is preserved — pinning slot 3 never compacts into slot 1.
  pins: z.array(z.string().nullable()),
  moments: z.array(showcaseMomentSchema),
});
type ShowcaseResponse = z.infer<typeof showcaseResponse>;

const setShowcasePinsResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  pins: z.array(z.string().nullable()),
});
type SetShowcasePinsResponse = z.infer<typeof setShowcasePinsResponse>;

function showcaseSignedCoins(n: number): string {
  return `${n >= 0 ? "+" : "−"}${Math.abs(n).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} coins`;
}

function showcasePoints(n: number): string {
  const v = Math.round(n * 10) / 10;
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)}`;
}

// Mirror of the client's formatRecordValue, so a medal reads the
// same in the picker as it does on the Records sheet.
function showcaseRecordValue(key: string, value: number): string {
  switch (key) {
    case "best_duel_score":
      return value.toFixed(1);
    case "biggest_pot":
      return `${value.toLocaleString()} coins`;
    case "duel_win_streak":
      return `${value} straight win${value === 1 ? "" : "s"}`;
    case "best_closed_trade":
      return showcaseSignedCoins(value);
    case "daily_pick_streak":
      return `${value} correct in a row`;
    case "pattern_best_day":
      return `${value} correct`;
    case "season_points":
      return `${value} pts`;
    case "play_streak":
      return `${value} day${value === 1 ? "" : "s"}`;
    default:
      return `${value}`;
  }
}

function parseShowcasePins(
  raw: string | null | undefined,
): Array<string | null> {
  const slots: Array<string | null> = [null, null, null];
  if (!raw) return slots;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return slots;
    for (let i = 0; i < 3; i++) {
      const item: unknown = parsed[i];
      if (
        typeof item === "string" &&
        item.length > 0 &&
        !slots.includes(item)
      ) {
        slots[i] = item;
      }
    }
    return slots;
  } catch {
    return slots;
  }
}

async function deriveShowcaseMoments(ctx: Ctx): Promise<ShowcaseMoment[]> {
  const db = ctx.db<typeof schema>();
  const [historyRows, duelRows, receipts, records, claimRows] =
    await Promise.all([
      db
        .select()
        .from(schema.titleHistory)
        .orderBy(desc(schema.titleHistory.id)),
      db.select().from(schema.duels),
      loadReceipts(ctx),
      derivePersonalRecords(ctx),
      db.select().from(schema.seasonClaims),
    ]);
  const moments: ShowcaseMoment[] = [];
  const base = {
    tier: null,
    duel_id: null,
    sell_id: null,
    title_history_id: null,
    record_key: null,
    season: null,
  } as const;

  // Title moments: belt/crown ledger rows the player was part of,
  // newest first — the Receipts Wall's title cards, same filter.
  for (const h of historyRows) {
    if (h.title === "season" || h.event === "opened") continue;
    if (h.toKind !== "you" && h.fromKind !== "you") continue;
    let headline: string;
    let short: string;
    if (h.title === "belt") {
      if (h.event === "won") {
        headline = `Won the Champion Belt vs ${h.opponent ?? h.fromName ?? ""} (BOT)${h.score ? `, ${h.score}` : ""}`;
        short = "Belt won";
      } else if (h.event === "defended" && h.toKind === "you") {
        headline = `Defended the Champion Belt vs ${h.opponent ?? ""} (BOT)${h.score ? `, ${h.score}` : ""}`;
        short = "Belt defended";
      } else if (h.event === "lost") {
        headline = `Lost the Champion Belt to ${h.toName} (BOT)${h.score ? `, ${h.score}` : ""}`;
        short = "Belt fight";
      } else if (h.event === "returned_to_house") {
        headline = `Champion Belt returned to the house — ${h.toName} (BOT)`;
        short = "Belt returned";
      } else {
        headline = `${h.toName} (BOT) defended the Champion Belt${h.score ? `, ${h.score}` : ""}`;
        short = "Belt fight";
      }
    } else if (h.toKind === "you") {
      headline = `Took the Richest Crown at ${(h.amountTo ?? 0).toLocaleString()} coins, past ${h.fromName ?? ""} (BOT) at ${(h.amountFrom ?? 0).toLocaleString()}`;
      short = "Crown taken";
    } else {
      headline = `Richest Crown moved to ${h.toName} (BOT) at ${(h.amountTo ?? 0).toLocaleString()} coins, past your ${(h.amountFrom ?? 0).toLocaleString()}`;
      short = "Crown held";
    }
    moments.push({
      ...base,
      id: `title-${h.id}`,
      category: "title",
      glyph: h.title === "belt" ? "belt" : "crown",
      kicker:
        h.title === "belt"
          ? "Title moment · Champion Belt"
          : "Title moment · Richest Crown",
      headline,
      detail: detroitDateLabel(h.createdAt),
      short,
      title_history_id: h.id,
    });
  }

  // Biggest duel win: biggest pot, then most coins taken, then
  // newest — the Receipts Wall's pick, derived the same way.
  const biggestWin =
    duelRows
      .filter((d) => d.status === "completed" && d.winner === "you")
      .slice()
      .sort(
        (a, b) =>
          b.wager + b.opponentEscrow - (a.wager + a.opponentEscrow) ||
          duelWinPayout(b) - duelWinPayout(a) ||
          (b.completedAt ?? b.createdAt).getTime() -
            (a.completedAt ?? a.createdAt).getTime(),
      )[0] ?? null;
  if (biggestWin) {
    const d = biggestWin;
    const pot = d.wager + d.opponentEscrow;
    const payout = duelWinPayout(d);
    const score =
      d.yourPoints != null && d.oppPoints != null
        ? `${showcasePoints(d.yourPoints)} – ${showcasePoints(d.oppPoints)} pts`
        : d.yourScore != null && d.oppScore != null
          ? `${d.yourScore.toFixed(1)} – ${d.oppScore.toFixed(1)}`
          : null;
    const money =
      d.kind === "title"
        ? `${pot}-coin pot · free title fight — the belt was the prize`
        : d.kind === "comeback"
          ? payout > 0
            ? `${pot}-coin pot · +${payout} coins · Comeback room`
            : `${pot}-coin pot · Comeback room win`
          : payout !== pot
            ? `${pot}-coin pot · you took ${payout} coins`
            : `${pot}-coin pot`;
    moments.push({
      ...base,
      id: `duel-${d.id}`,
      category: "receipt",
      glyph: "swords",
      kicker: "Biggest duel win",
      headline: `Beat ${d.opponent} (BOT)`,
      detail: `${money}${score ? ` · ${score}` : ""} · ${detroitDateLabel(d.completedAt ?? d.createdAt)}`,
      short: `${pot}-coin pot win`,
      duel_id: d.id,
    });
  }

  // Best closed trade: the Personal Records FIFO walk's best
  // slice — the same close the Receipts Wall grades.
  const bestTrade = records.find((r) => r.key === "best_closed_trade");
  if (bestTrade && bestTrade.value != null && bestTrade.source.sell_id != null) {
    moments.push({
      ...base,
      id: `trade-${bestTrade.source.sell_id}`,
      category: "receipt",
      glyph: "chart",
      kicker: "Best closed trade · BTC/USD",
      headline: `${showcaseSignedCoins(bestTrade.value)} booked`,
      detail: [bestTrade.source.detail, bestTrade.source.label]
        .filter((s): s is string => s != null && s.length > 0)
        .join(" · "),
      short: `${showcaseSignedCoins(bestTrade.value)} trade`,
      sell_id: bestTrade.source.sell_id,
    });
  }

  if (receipts.pick_streak) {
    const s = receipts.pick_streak;
    moments.push({
      ...base,
      id: "pick-streak",
      category: "receipt",
      glyph: "target",
      kicker: "Longest Daily Pick streak",
      headline:
        s.length > 1
          ? `${s.length} correct in a row`
          : "Called it — correct pick",
      detail: `+${s.coins_earned} coins · final call ${s.final_pick.pick.toUpperCase()} · ${dayKeyRangeLabel(s.start_day_key, s.end_day_key)}`,
      short:
        s.length > 1 ? `${s.length}-pick streak` : "Correct pick call",
    });
  }

  if (receipts.pattern_best_day) {
    const p = receipts.pattern_best_day;
    moments.push({
      ...base,
      id: "pattern-day",
      category: "receipt",
      glyph: "candles",
      kicker: "Best Pattern Hunter day",
      headline: `${p.correct_count} of ${p.answered_count} correct`,
      detail: `+${p.coins_earned} coins · ${dayKeyRangeLabel(p.day_key, p.day_key)}`,
      short: `Pattern ${p.correct_count}/${p.answered_count}`,
    });
  }

  if (receipts.season_milestone) {
    const m = receipts.season_milestone;
    moments.push({
      ...base,
      id: `season-${m.season}-${m.milestone_id}`,
      category: "receipt",
      glyph: "season",
      kicker: `Season milestone reached · Season ${m.season}`,
      headline: m.flair_label ?? m.name,
      detail: `${m.threshold} Season Points · you have ${m.points} · ${m.claimed ? "claimed" : "reached — claim in the season sheet"}`,
      short: m.flair_label ?? m.name,
      season: m.season,
    });
  }

  // Tiered medals at bronze or better, in record order.
  for (const record of records) {
    if (record.tier === "none" || record.value == null) continue;
    const tierLabel =
      record.tier === "gold"
        ? "Gold"
        : record.tier === "silver"
          ? "Silver"
          : "Bronze";
    moments.push({
      ...base,
      id: `medal-${record.key}`,
      category: "medal",
      glyph: "medal",
      kicker: `Medal · ${tierLabel}`,
      headline: record.label,
      detail: [
        showcaseRecordValue(record.key, record.value),
        record.source.label,
      ]
        .filter((s): s is string => s != null && s.length > 0)
        .join(" · "),
      short: `${tierLabel} · ${record.label}`,
      tier: record.tier,
      record_key: record.key,
    });
  }

  // Season flair: a claimed flair milestone is the ownership
  // record. Skipped when the season-milestone receipt above is
  // that same flair — one moment, listed once.
  const receiptFlairSeason =
    receipts.season_milestone?.flair_label != null
      ? receipts.season_milestone.season
      : null;
  for (const claim of claimRows
    .filter((c) => c.milestoneId === SEASON_FLAIR_MILESTONE)
    .sort((a, b) => b.seasonId - a.seasonId)) {
    if (claim.seasonId === receiptFlairSeason) continue;
    moments.push({
      ...base,
      id: `flair-${claim.seasonId}`,
      category: "flair",
      glyph: "season",
      kicker: `Season flair · Season ${claim.seasonId}`,
      headline: seasonFlairLabel(claim.seasonId),
      detail: `Earned on the free season track · claimed ${detroitDateLabel(claim.claimedAt)}`,
      short: seasonFlairLabel(claim.seasonId),
      season: claim.seasonId,
    });
  }

  return moments;
}

async function loadShowcase(ctx: Ctx): Promise<ShowcaseResponse> {
  const db = ctx.db<typeof schema>();
  const [profileRows, moments] = await Promise.all([
    db.select().from(schema.playerProfile),
    deriveShowcaseMoments(ctx),
  ]);
  const earned = new Set(moments.map((m) => m.id));
  // A pin whose moment is no longer on the earned set (the record
  // moved on) simply stops showing — never rendered as a trophy
  // that is not there.
  const pins = parseShowcasePins(profileRows[0]?.showcasePins).map((id) =>
    id != null && earned.has(id) ? id : null,
  );
  return { ok: true, pins, moments };
}

// ---------- Year in the League + Trader Skills (read-only) ----------
// One derivation feeding two sheets: the Home "Your 2026 in the
// League" story cards and the Profile "Trader Skills" bars. Every
// figure reuses an existing derivation — Personal Records (best
// duel score / biggest pot / win streak / best closed trade /
// Daily Pick streak / best Pattern Hunter day / season points /
// play streak), the Trade Journal FIFO walk (closed trades and
// their tags), rushBests (Pattern Rush), computeSeasonPoints +
// stored season rows (Season 1 finish, read as stored — never
// through ensureSeasons, so looking creates/closes nothing),
// computeStreak read-only (current flame; the freeze walk records
// nothing), and title history filtered exactly as Receipts
// filters it (belt/crown rows involving the player, never the
// opening house rows, never season-flair rows). The rest are
// plain counts of stored rows (finished duels, settled picks,
// answered Hunter rounds, claimed quests) — settled picks only,
// this path never settles a pick. Nothing here writes, pays, or
// grants XP; a category with no real event returns null/0 counts
// and the sheet omits its card instead of zero-filling it.
const recordYearResponse = z.object({
  ok: z.boolean(),
  handle: z.string(),
  today_key: z.string(),
  // Profile creation day (Detroit) and the earliest day any stored
  // record touches — the honest "since you joined" window.
  joined_day_key: z.string().nullable(),
  first_record_day_key: z.string().nullable(),
  // The eight Personal Records, verbatim — bests on the cards and
  // bars are these figures, never a second formula.
  records: z.array(personalRecordSchema),
  duels: z.object({
    finished: z.number(),
    wins: z.number(),
    losses: z.number(),
    voided: z.number(),
    win_pct: z.number().nullable(),
    // Latest title-fight series on the record, if the player ever
    // fought for the belt (win or lose — the shot itself is real).
    title_shot: z
      .object({
        opponent: z.string(),
        your_wins: z.number(),
        opp_wins: z.number(),
        games: z.number(),
        date_label: z.string(),
      })
      .nullable(),
  }),
  streak: z.object({
    current: z.number(),
    // Pattern Hunter perfect days: quiz days answered 3 of 3.
    perfect_pattern_days: z.number(),
  }),
  picks: z.object({
    settled: z.number(),
    correct: z.number(),
    missed: z.number(),
    coins_earned: z.number(),
  }),
  pattern: z.object({
    answered: z.number(),
    correct: z.number(),
    days_played: z.number(),
    perfect_days: z.number(),
  }),
  rush: z.object({
    completed: z.number(),
    best: z.number().nullable(),
    best_streak: z.number().nullable(),
  }),
  trades: z.object({
    count: z.number(),
    buys: z.number(),
    sells: z.number(),
    closed: z.number(),
    close_wins: z.number(),
    close_losses: z.number(),
    tagged: z.number(),
    plan_followed: z.number(),
    plan_not_followed: z.number(),
    // The Journal's own tag-group unlock (3 tagged closes) — the
    // Discipline bar gates on exactly this number.
    tag_unlock_at: z.number(),
  }),
  quests: z.object({
    daily_claimed: z.number(),
    weekly_claimed: z.number(),
    coins_earned: z.number(),
  }),
  season1: z
    .object({
      points: z.number(),
      start_day: z.string(),
      end_day: z.string(),
      closed: z.boolean(),
      milestones_claimed: z.number(),
      milestones_total: z.number(),
      coins_claimed: z.number(),
      milestones_expired: z.number(),
      flair_earned: z.boolean(),
      flair_claimed: z.boolean(),
      flair_threshold: z.number(),
    })
    .nullable(),
  // Belt/crown moments involving the player (Receipts filter),
  // newest first, detail verbatim from the stored ledger row.
  title_moments: z.array(
    z.object({
      id: z.number(),
      title: z.string(),
      event: z.string(),
      detail: z.string(),
      date_label: z.string(),
    }),
  ),
});
type RecordYearResponse = z.infer<typeof recordYearResponse>;

async function loadRecordYear(ctx: Ctx): Promise<RecordYearResponse> {
  const db = ctx.db<typeof schema>();
  const todayKey = detroitDayKey(new Date());
  const [
    profileRows,
    duelRows,
    tradeRows,
    txnRows,
    positionRows,
    tagRows,
    pickRows,
    patternRows,
    rushRows,
    questRows,
    weeklyQuestRows,
    seasonRows,
    claimRows,
    titleRows,
    records,
    streak,
  ] = await Promise.all([
    db.select().from(schema.playerProfile),
    db.select().from(schema.duels).orderBy(asc(schema.duels.id)),
    db.select().from(schema.trades).orderBy(asc(schema.trades.id)),
    db.select().from(schema.walletTxns).orderBy(asc(schema.walletTxns.id)),
    db.select().from(schema.positions),
    db.select().from(schema.journalTradeTags),
    db.select().from(schema.dailyPicks).orderBy(asc(schema.dailyPicks.dayKey)),
    db.select().from(schema.patternHunterPlays),
    db.select().from(schema.rushSessions),
    db.select().from(schema.questClaims),
    db.select().from(schema.weeklyQuestClaims),
    db.select().from(schema.seasons).orderBy(asc(schema.seasons.id)),
    db.select().from(schema.seasonClaims),
    db.select().from(schema.titleHistory).orderBy(desc(schema.titleHistory.id)),
    derivePersonalRecords(ctx),
    computeStreak(ctx, false),
  ]);
  const profile = profileRows[0];
  const handle = profile?.handle?.trim() || "You";

  const finished = duelRows.filter(
    (d) => d.status === "completed" && d.winner != null,
  );
  const wins = finished.filter((d) => d.winner === "you").length;

  // Latest title series: group finished title duels by series,
  // take the newest group.
  let titleShot: RecordYearResponse["duels"]["title_shot"] = null;
  {
    const titleDuels = finished.filter((d) => d.kind === "title");
    const last = titleDuels[titleDuels.length - 1];
    if (last) {
      const series = last.seriesId
        ? titleDuels.filter((d) => d.seriesId === last.seriesId)
        : [last];
      titleShot = {
        opponent: last.opponent,
        your_wins: series.filter((d) => d.winner === "you").length,
        opp_wins: series.filter((d) => d.winner !== "you").length,
        games: series.length,
        date_label: detroitDateLabel(last.completedAt ?? last.createdAt),
      };
    }
  }

  const settledPicks = pickRows.filter(
    (r) => r.settledAt != null && r.correct != null,
  );

  // Pattern Hunter days from answered rounds only (the Receipts
  // grouping); a perfect day is 3 answered, 3 correct.
  const patternByDay = new Map<string, { correct: number; answered: number }>();
  for (const r of patternRows) {
    if (r.answeredAt == null) continue;
    const day = patternByDay.get(r.dayKey) ?? { correct: 0, answered: 0 };
    day.answered += 1;
    if (r.correct === 1) day.correct += 1;
    patternByDay.set(r.dayKey, day);
  }
  const perfectDays = [...patternByDay.values()].filter(
    (d) => d.answered >= 3 && d.correct >= 3,
  ).length;

  const rushCompleted = rushRows.filter((s) => s.status === "completed");
  const rushBest = await rushBests(ctx);

  const hasOpenBtc = positionRows.some(
    (p) => p.symbol.toUpperCase() === "BTC" && p.qty > 0,
  );
  const journal = computeTradeJournal(tradeRows, txnRows, hasOpenBtc, tagRows, true);
  const taggedSlices = journal.slices.filter((s) => s.setup_tag != null);

  // Season 1 finish from the stored row + the season sheet's own
  // points derivation; final points when stamped.
  let season1: RecordYearResponse["season1"] = null;
  const s1 = seasonRows.find((r) => r.id === 1);
  if (s1) {
    const points =
      s1.finalPoints ??
      (await computeSeasonPoints(ctx, s1.startDayKey, s1.endDayKey)).total;
    const claims = claimRows.filter((c) => c.seasonId === 1);
    const flairThreshold =
      SEASON_MILESTONES.find((m) => m.id === SEASON_FLAIR_MILESTONE)
        ?.threshold ?? 200;
    const closed = s1.closedAt != null || todayKey > s1.endDayKey;
    season1 = {
      points,
      start_day: s1.startDayKey,
      end_day: s1.endDayKey,
      closed,
      milestones_claimed: claims.length,
      milestones_total: SEASON_MILESTONES.length,
      coins_claimed: claims.reduce((sum, c) => sum + c.rewardCoins, 0),
      milestones_expired: closed
        ? SEASON_MILESTONES.length - claims.length
        : 0,
      flair_earned: points >= flairThreshold,
      flair_claimed: claims.some(
        (c) => c.milestoneId === SEASON_FLAIR_MILESTONE,
      ),
      flair_threshold: flairThreshold,
    };
  }

  const titleMoments = titleRows
    .filter(
      (h) =>
        h.title !== "season" &&
        h.event !== "opened" &&
        (h.toKind === "you" || h.fromKind === "you"),
    )
    .map((h) => ({
      id: h.id,
      title: h.title,
      event: h.event,
      detail: h.detail,
      date_label: detroitDateLabel(h.createdAt),
    }));

  // Earliest day the stored record touches (ledger, duels, trades,
  // picks, profile) — the window's honest floor.
  const recordDays: string[] = [];
  for (const t of txnRows) recordDays.push(detroitDayKey(t.createdAt));
  for (const d of duelRows) recordDays.push(detroitDayKey(d.createdAt));
  for (const t of tradeRows) recordDays.push(detroitDayKey(t.createdAt));
  for (const p of pickRows) recordDays.push(p.dayKey);
  if (profile) recordDays.push(detroitDayKey(profile.createdAt));
  recordDays.sort();

  return {
    ok: true,
    handle,
    today_key: todayKey,
    joined_day_key: profile ? detroitDayKey(profile.createdAt) : null,
    first_record_day_key: recordDays[0] ?? null,
    records,
    duels: {
      finished: finished.length,
      wins,
      losses: finished.length - wins,
      voided: duelRows.filter((d) => d.status === "void").length,
      win_pct:
        finished.length > 0 ? (wins / finished.length) * 100 : null,
      title_shot: titleShot,
    },
    streak: {
      current: streak.days,
      perfect_pattern_days: perfectDays,
    },
    picks: {
      settled: settledPicks.length,
      correct: settledPicks.filter((r) => r.correct === 1).length,
      missed: settledPicks.filter((r) => r.correct !== 1).length,
      coins_earned: settledPicks.reduce((sum, r) => sum + r.reward, 0),
    },
    pattern: {
      answered: [...patternByDay.values()].reduce(
        (sum, d) => sum + d.answered,
        0,
      ),
      correct: [...patternByDay.values()].reduce(
        (sum, d) => sum + d.correct,
        0,
      ),
      days_played: patternByDay.size,
      perfect_days: perfectDays,
    },
    rush: {
      completed: rushCompleted.length,
      best: rushBest.personalBest,
      best_streak:
        rushCompleted.length > 0
          ? Math.max(...rushCompleted.map((s) => s.bestStreak))
          : null,
    },
    trades: {
      count: journal.btc_trade_count,
      buys: tradeRows.filter(
        (t) => t.symbol.toUpperCase() === "BTC" && t.side === "buy",
      ).length,
      sells: tradeRows.filter(
        (t) => t.symbol.toUpperCase() === "BTC" && t.side === "sell",
      ).length,
      closed: journal.closed_count,
      close_wins: journal.wins,
      close_losses: journal.losses,
      tagged: taggedSlices.length,
      plan_followed: taggedSlices.filter((s) => s.plan_followed === true)
        .length,
      plan_not_followed: taggedSlices.filter(
        (s) => s.plan_followed === false,
      ).length,
      tag_unlock_at: journal.tag_unlock_at,
    },
    quests: {
      daily_claimed: questRows.length,
      weekly_claimed: weeklyQuestRows.length,
      coins_earned:
        questRows.reduce((sum, q) => sum + q.reward, 0) +
        weeklyQuestRows.reduce((sum, q) => sum + q.reward, 0),
    },
    season1,
    title_moments: titleMoments,
  };
}

export const Actions = {
  getState: defineAction({
    description: "Load the full league state: wallet, positions, trades, duels, signals, and build milestones.",
    request: z.object({}),
    response: stateResponse,
    async handler(ctx): Promise<StateResponse> {
      return loadState(ctx);
    },
  }),

  // New-player setup: saves the player card (handle + home market),
  // marks onboarding complete, and pays the one-time 500-coin starter
  // grant (blueprint §2) if it was never granted. Idempotent on the
  // grant: a starter_grant ledger row is the proof it was paid, so
  // replaying setup (or signing in again) never pays twice.
  completeOnboarding: defineAction({
    description: "Finish new-player setup: save the player card, mark onboarding complete, and pay the one-time 500-coin starter grant if it was never granted.",
    request: z.object({
      handle: z.string().trim().min(2).max(20),
      homeMarket: z.string().trim().max(40).default(""),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      granted: z.boolean(),
    }),
    async handler(ctx, args) {
      if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(args.handle)) {
        return {
          ok: false,
          message:
            "That handle won't work — use 2–20 characters: letters, numbers, spaces, dots, dashes or underscores.",
          granted: false,
        };
      }
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const existing = await db.select().from(schema.playerProfile);
      if (existing.length === 0) {
        await db.insert(schema.playerProfile).values({
          id: 1,
          handle: args.handle,
          homeMarket: args.homeMarket,
          onboardedAt: now,
        });
      } else {
        await db
          .update(schema.playerProfile)
          .set({
            handle: args.handle,
            homeMarket: args.homeMarket,
            onboardedAt: now,
            updatedAt: now,
          })
          .where(eq(schema.playerProfile.id, 1));
      }

      let walletRows = await db.select().from(schema.wallet);
      if (walletRows.length === 0) {
        await db
          .insert(schema.wallet)
          .values({ id: 1, balance: 0, mmr: 1000 });
        walletRows = await db.select().from(schema.wallet);
      }
      const w = walletRows[0];
      const txns = await db.select().from(schema.walletTxns);
      const alreadyGranted = txns.some((t) => t.type === "starter_grant");
      let granted = false;
      if (w && !alreadyGranted) {
        await db
          .update(schema.wallet)
          .set({ balance: w.balance + 500 })
          .where(eq(schema.wallet.id, w.id));
        await db.insert(schema.walletTxns).values({
          type: "starter_grant",
          amount: 500,
          label: "Starter grant — 500 coins for joining the league (blueprint §2)",
        });
        granted = true;
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: granted
          ? `Welcome to the league, ${args.handle} — 500 starter coins are in your wallet.`
          : `Welcome to the league, ${args.handle} — your starter coins were already claimed, so your balance stands as it was.`,
        granted,
      };
    },
  }),

  // Player-card edits after setup (Profile tab settings). Never
  // touches onboarding state or the wallet.
  updateProfile: defineAction({
    description: "Update the player card's handle and home market from the Profile settings.",
    request: z.object({
      handle: z.string().trim().min(2).max(20),
      homeMarket: z.string().trim().max(40).default(""),
    }),
    response: okResponse,
    async handler(ctx, args) {
      if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(args.handle)) {
        return {
          ok: false,
          message:
            "That handle won't work — use 2–20 characters: letters, numbers, spaces, dots, dashes or underscores.",
        };
      }
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.playerProfile);
      if (existing.length === 0) {
        await db.insert(schema.playerProfile).values({
          id: 1,
          handle: args.handle,
          homeMarket: args.homeMarket,
        });
      } else {
        await db
          .update(schema.playerProfile)
          .set({
            handle: args.handle,
            homeMarket: args.homeMarket,
            updatedAt: new Date(),
          })
          .where(eq(schema.playerProfile.id, 1));
      }
      ctx.invalidateQueries();
      return { ok: true, message: "Player card updated." };
    },
  }),

  // Avatar picker save (Profile tab): stores the illustrated avatar
  // id + ring color on the player card so the choice survives reloads
  // and shows everywhere the player appears (app bar, standings, VS
  // room). Touches nothing else on the profile — handle, home market,
  // onboarding state, wallet, and history are all left as they were.
  updateAvatar: defineAction({
    description: "Save the player's chosen illustrated avatar and ring color to the player card.",
    request: z.object({
      avatarId: z.enum(AVATAR_IDS),
      ringColor: z.enum(RING_COLORS),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.playerProfile);
      if (existing.length === 0) {
        await db.insert(schema.playerProfile).values({
          id: 1,
          avatarId: args.avatarId,
          ringColor: args.ringColor,
        });
      } else {
        await db
          .update(schema.playerProfile)
          .set({
            avatarId: args.avatarId,
            ringColor: args.ringColor,
            updatedAt: new Date(),
          })
          .where(eq(schema.playerProfile.id, 1));
      }
      ctx.invalidateQueries();
      return { ok: true, message: "Avatar saved — that's your new look across the league." };
    },
  }),

  // Avatar Reactions mute (Battle duel surfaces): persists whether
  // bot reaction bubbles are silenced, on the player card so it
  // survives reloads and devices. Cosmetic preference only — this
  // writes one profile column and nothing else: no coins, scores,
  // positions, or duel state can move here.
  setBotReactionsMuted: defineAction({
    description: "Mute or unmute bot avatar-reaction bubbles in duels; the choice persists on the player card.",
    request: z.object({ muted: z.boolean() }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      muted: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.playerProfile);
      if (existing.length === 0) {
        await db.insert(schema.playerProfile).values({
          id: 1,
          botReactionsMuted: args.muted ? 1 : 0,
        });
      } else {
        await db
          .update(schema.playerProfile)
          .set({
            botReactionsMuted: args.muted ? 1 : 0,
            updatedAt: new Date(),
          })
          .where(eq(schema.playerProfile.id, 1));
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: args.muted
          ? "Bot reactions muted — rival bubbles stay silent."
          : "Bot reactions on — rivals can answer your reactions.",
        muted: args.muted,
      };
    },
  }),

  // Cosmetics shop purchase (Profile → Customize sheet): charges the
  // item's flat coin price through the wallet ledger, records
  // ownership forever, and equips the item. Server-enforced end to
  // end: an unknown item, an already-owned item (no double charge),
  // or a wallet that can't cover the price all refuse with the
  // reason and change nothing. Cosmetic only — this action writes
  // the wallet, the ledger, the purchases table, and the profile's
  // cosmetic columns, and nothing else in the game.
  buyCosmetic: defineAction({
    description: "Buy a cosmetics-shop item (ring color, card frame, or nameplate style) with coins: charges the wallet through the ledger, records permanent ownership, and equips it.",
    request: z.object({ itemId: z.string().min(1).max(40) }),
    response: okResponse,
    async handler(ctx, args) {
      const item = cosmeticById(args.itemId);
      if (!item) {
        return { ok: false, message: "That item isn't in the shop. Nothing was charged." };
      }
      const db = ctx.db<typeof schema>();
      const owned = await db.select().from(schema.cosmeticPurchases);
      if (owned.some((c) => c.itemId === item.id)) {
        return {
          ok: false,
          message: `You already own the ${item.name} — cosmetics are bought once and kept forever. No coins were charged.`,
        };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      if (w.balance < item.price) {
        return {
          ok: false,
          message: `The ${item.name} costs ${item.price} coins but only ${w.balance} free coins are in your wallet. Nothing was charged.`,
        };
      }
      await db
        .update(schema.wallet)
        .set({ balance: w.balance - item.price })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "cosmetic_purchase",
        amount: -item.price,
        label: `Cosmetics shop — ${item.name}`,
      });
      await db.insert(schema.cosmeticPurchases).values({
        itemId: item.id,
        price: item.price,
      });
      await applyCosmeticEquip(ctx, item);
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `${item.name} bought for ${item.price} coins — it's yours forever and equipped now.`,
      };
    },
  }),

  // Cosmetics equip (Profile → Customize sheet): wears an owned item
  // — or, for frames and nameplates, the free "default" look — by
  // writing only the profile's cosmetic columns. Rings equip through
  // the stored ring_color, so an equipped shop ring shows in every
  // avatar spot (Profile card, app bar, standings, VS room) exactly
  // like a free ring. Unowned shop items refuse; nothing is charged.
  equipCosmetic: defineAction({
    description: "Equip an owned cosmetics-shop item (or the default frame/nameplate) so it renders on the player card, avatar ring, and standings rows.",
    request: z.object({ itemId: z.string().min(1).max(40) }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Free default looks for the two slot kinds that have one.
      if (args.itemId === "frame-default" || args.itemId === "plate-default") {
        const kind = args.itemId === "frame-default" ? "frame" : "nameplate";
        await setProfileCosmetics(ctx, {
          ...(kind === "frame"
            ? { cardFrame: "default" }
            : { nameplateStyle: "default" }),
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          message:
            kind === "frame"
              ? "Default card frame equipped."
              : "Default nameplate equipped.",
        };
      }
      const item = cosmeticById(args.itemId);
      if (!item) {
        return { ok: false, message: "That item isn't in the shop. Nothing changed." };
      }
      const owned = await db.select().from(schema.cosmeticPurchases);
      if (!owned.some((c) => c.itemId === item.id)) {
        return {
          ok: false,
          message: `You don't own the ${item.name} yet — buy it first and it's yours forever.`,
        };
      }
      await applyCosmeticEquip(ctx, item);
      ctx.invalidateQueries();
      return { ok: true, message: `${item.name} equipped.` };
    },
  }),

  // Saved Looks — save/overwrite a preset slot (Profile → Customize
  // chip row). The combo is the player's equipped look or their
  // current Try-On preview combo; the server validates every piece
  // names a real avatar/ring/frame/nameplate. Saving stores only a
  // reference: a previewed-but-unowned shop piece is named in the
  // reply as not owned, grants no ownership, and charges no coins —
  // equipping later skips it until it is owned. Overwriting a slot
  // keeps its custom name (rename is its own action).
  saveSavedLook: defineAction({
    description: "Save the current equipped or previewed outfit combo (avatar, ring, card frame, nameplate) into one of three Saved Looks preset slots, overwriting that slot.",
    request: z.object({
      slot: z.number().int().min(1).max(3),
      avatarId: z.enum(AVATAR_IDS),
      ringColor: z.string().min(1).max(24),
      cardFrame: z.string().min(1).max(24),
      nameplateStyle: z.string().min(1).max(24),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (
        !validLookPiece("ring", args.ringColor) ||
        !validLookPiece("frame", args.cardFrame) ||
        !validLookPiece("nameplate", args.nameplateStyle)
      ) {
        return {
          ok: false,
          message: "That combo names a piece that doesn't exist. Nothing was saved.",
        };
      }
      const existing = await db
        .select()
        .from(schema.savedLooks)
        .where(eq(schema.savedLooks.slot, args.slot));
      const prev = existing[0];
      const name = prev?.name || `Look ${args.slot}`;
      const combo = {
        avatarId: args.avatarId,
        ringColor: args.ringColor,
        cardFrame: args.cardFrame,
        nameplateStyle: args.nameplateStyle,
      };
      if (prev) {
        await db
          .update(schema.savedLooks)
          .set({ ...combo, updatedAt: new Date() })
          .where(eq(schema.savedLooks.slot, args.slot));
      } else {
        await db.insert(schema.savedLooks).values({
          slot: args.slot,
          name,
          ...combo,
        });
      }
      ctx.invalidateQueries();
      const unowned = unownedLookPieces(combo, await ownedCosmeticIds(ctx));
      const verb = prev ? `Overwrote ${name}` : `Saved as ${name}`;
      if (unowned.length > 0) {
        const names = unowned.map((p) => `the ${p.name}`).join(" and ");
        return {
          ok: true,
          message: `${verb} — avatar, ring, frame, and nameplate together. Heads up: ${names} ${unowned.length === 1 ? "is" : "are"} not owned yet, so equipping this look skips ${unowned.length === 1 ? "it" : "them"} until you own ${unowned.length === 1 ? "it" : "them"}. Nothing was charged.`,
        };
      }
      return {
        ok: true,
        message: `${verb} — avatar, ring, frame, and nameplate together. One tap equips the whole look.`,
      };
    },
  }),

  // Saved Looks — equip a whole preset atomically: avatar + ring +
  // frame + nameplate land in ONE player_profile write, so the look
  // never half-changes. Unowned shop pieces are skipped (the current
  // piece of that kind stays) and named plainly — equipping never
  // grants ownership and never charges coins.
  equipSavedLook: defineAction({
    description: "Equip a whole Saved Looks preset at once (avatar, ring, card frame, nameplate together); pieces not owned yet are skipped and named, never granted or charged.",
    request: z.object({ slot: z.number().int().min(1).max(3) }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.savedLooks)
        .where(eq(schema.savedLooks.slot, args.slot));
      const look = rows[0];
      if (!look) {
        return {
          ok: false,
          message: `Slot ${args.slot} is empty — save a look there first. Nothing changed.`,
        };
      }
      const ownedIds = await ownedCosmeticIds(ctx);
      const skipped = unownedLookPieces(look, ownedIds);
      const skippedKinds = new Set(skipped.map((p) => p.kind));
      // Avatars are free; each cosmetic piece applies only if owned.
      const patch: {
        avatarId: string;
        ringColor?: string;
        cardFrame?: string;
        nameplateStyle?: string;
      } = { avatarId: look.avatarId };
      if (!skippedKinds.has("ring")) patch.ringColor = look.ringColor;
      if (!skippedKinds.has("frame")) patch.cardFrame = look.cardFrame;
      if (!skippedKinds.has("nameplate")) {
        patch.nameplateStyle = look.nameplateStyle;
      }
      const profiles = await db.select().from(schema.playerProfile);
      if (profiles.length === 0) {
        await db.insert(schema.playerProfile).values({ id: 1, ...patch });
      } else {
        await db
          .update(schema.playerProfile)
          .set({ ...patch, updatedAt: new Date() })
          .where(eq(schema.playerProfile.id, 1));
      }
      ctx.invalidateQueries();
      const name = look.name || `Look ${look.slot}`;
      if (skipped.length > 0) {
        const detail = skipped
          .map((p) => `the ${p.name} (not owned — your current ${LOOK_KIND_LABEL[p.kind]} stayed)`)
          .join("; ");
        return {
          ok: true,
          message: `${name} equipped, except ${detail}. No coins charged — own ${skipped.length === 1 ? "it" : "them"} and the look equips whole.`,
        };
      }
      return {
        ok: true,
        message: `${name} equipped — avatar, ring, frame, and nameplate changed together.`,
      };
    },
  }),

  // Saved Looks — rename a preset (up to 16 characters). Longer
  // names refuse plainly with the count; nothing is truncated
  // silently and the old name stays.
  renameSavedLook: defineAction({
    description: "Rename a Saved Looks preset, up to 16 characters; longer names are refused with the count and nothing changes.",
    request: z.object({
      slot: z.number().int().min(1).max(3),
      name: z.string().max(64),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.savedLooks)
        .where(eq(schema.savedLooks.slot, args.slot));
      if (!rows[0]) {
        return {
          ok: false,
          message: `Slot ${args.slot} is empty — save a look there before naming it.`,
        };
      }
      const name = args.name.trim();
      if (!name) {
        return { ok: false, message: "Give the look a name first — it can't be blank." };
      }
      if (name.length > 16) {
        return {
          ok: false,
          message: `Look names are up to 16 characters — that one's ${name.length}. Nothing was renamed.`,
        };
      }
      await db
        .update(schema.savedLooks)
        .set({ name, updatedAt: new Date() })
        .where(eq(schema.savedLooks.slot, args.slot));
      ctx.invalidateQueries();
      return { ok: true, message: `Renamed to ${name}.` };
    },
  }),

  // Saved Looks — delete a preset; the slot returns to empty with
  // its default "Look N" name. Equipped pieces and owned cosmetics
  // are untouched.
  deleteSavedLook: defineAction({
    description: "Delete a Saved Looks preset, returning its slot to empty; equipped and owned cosmetics are untouched.",
    request: z.object({ slot: z.number().int().min(1).max(3) }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.savedLooks)
        .where(eq(schema.savedLooks.slot, args.slot));
      const look = rows[0];
      if (!look) {
        return { ok: false, message: `Slot ${args.slot} is already empty.` };
      }
      await db
        .delete(schema.savedLooks)
        .where(eq(schema.savedLooks.slot, args.slot));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `${look.name || `Look ${look.slot}`} deleted — slot ${args.slot} is empty again. Your equipped look didn't change.`,
      };
    },
  }),

  // Collection-set bonus claim (Profile → Customize sheet): pays a
  // completed set's fixed bonus exactly once, through the wallet
  // ledger (type "cosmetic_set_bonus"). Server-enforced end to end:
  // an unknown set, a set with any piece still missing (partial sets
  // pay nothing), or a set already claimed all refuse and change
  // nothing. The claim row, wallet credit, and ledger row land in
  // one batch, and cosmetic_set_claims' unique set_id is the final
  // guard — even two simultaneous claims can only pay once; the
  // loser of that race gets the already-claimed refusal. Nothing
  // auto-pays: completing a set (by buying or by a level grant) only
  // makes the bonus claimable by the player's own tap here.
  claimCosmeticSet: defineAction({
    description: "Claim a completed cosmetic collection set's one-time coin bonus (all three pieces owned) through the wallet ledger; partial or already-claimed sets pay nothing.",
    request: z.object({ setId: z.string().min(1).max(40) }),
    response: okResponse,
    async handler(ctx, args) {
      const set = cosmeticSetById(args.setId);
      if (!set) {
        return { ok: false, message: "That set isn't in the collection. Nothing was paid." };
      }
      const db = ctx.db<typeof schema>();
      const [owned, claims, walletRows] = await Promise.all([
        db.select().from(schema.cosmeticPurchases),
        db.select().from(schema.cosmeticSetClaims),
        db.select().from(schema.wallet),
      ]);
      if (claims.some((c) => c.setId === set.id)) {
        return {
          ok: false,
          message: `The ${set.name} set bonus was already claimed — it pays once, ever. Nothing was paid again.`,
        };
      }
      const ownedIds = new Set(owned.map((c) => c.itemId));
      const missing = set.itemIds
        .map((id) => cosmeticById(id))
        .filter((item) => item != null && !ownedIds.has(item.id));
      if (missing.length > 0) {
        return {
          ok: false,
          message: `The ${set.name} set isn't complete yet — still to find: ${missing.map((i) => i!.name).join(", ")}. Partial sets pay nothing.`,
        };
      }
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      try {
        await db.batch([
          db.insert(schema.cosmeticSetClaims).values({
            setId: set.id,
            bonus: set.bonus,
          }),
          db
            .update(schema.wallet)
            .set({ balance: w.balance + set.bonus })
            .where(eq(schema.wallet.id, w.id)),
          db.insert(schema.walletTxns).values({
            type: "cosmetic_set_bonus",
            amount: set.bonus,
            label: `Collection set complete — ${set.name}`,
          }),
        ]);
      } catch {
        // Unique set_id refused a second claim (a simultaneous tap
        // won the race): the whole batch rolled back, nothing paid.
        return {
          ok: false,
          message: `The ${set.name} set bonus was already claimed — it pays once, ever. Nothing was paid again.`,
        };
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `${set.name} set complete — +${set.bonus} coins bonus paid once, through your ledger. Wallet: ${w.balance + set.bonus} coins.`,
      };
    },
  }),

  // Indicator settings save (Trade chart sheet): stores the player's
  // chart setup — EMA / RSI / MACD / Bollinger / Stochastic periods,
  // the overlay toggles, and which oscillator pane is showing — on
  // the player card so it survives reloads. Touches nothing else:
  // handle, market, avatar, wallet, and history are left as they were.
  updateIndicatorSettings: defineAction({
    description: "Save the player's Trade-chart indicator settings (periods, overlay toggles including anchored VWAP, Auto Fibonacci levels with its hourly lookback, Supertrend with its ATR period/multiplier, the Ichimoku Cloud on/off with its Tenkan/Kijun/Senkou periods, Pivot Points on/off with its daily/weekly (prior UTC period) choice, the Market Structure Map on/off with its swing length 3/5/8, the Donchian Channels on/off with its period of prior closed hourly candles (5–100), and the ADX trend-strength pane on/off with its Wilder period, active oscillator pane, ATR Risk Planner period/multiplier/risk budget, and the My Trade Markers on/off toggle) to the player card.",
    request: indicatorSettingsSchema,
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const settings: IndicatorSettings = {
        emaOn: args.emaOn,
        emaPeriod: args.emaPeriod,
        rsiPeriod: args.rsiPeriod,
        macdFast: args.macdFast,
        macdSlow: args.macdSlow,
        macdSignal: args.macdSignal,
        bbOn: args.bbOn,
        bbPeriod: args.bbPeriod,
        bbStdDev: args.bbStdDev,
        stochKPeriod: args.stochKPeriod,
        stochDPeriod: args.stochDPeriod,
        oscillator: args.oscillator,
        vwapOn: args.vwapOn,
        vwapAnchor: args.vwapAnchor,
        vwapBands: args.vwapBands,
        atrPeriod: args.atrPeriod,
        atrMultiplier: args.atrMultiplier,
        atrRiskCoins: args.atrRiskCoins,
        fibOn: args.fibOn,
        fibLookback: args.fibLookback,
        stOn: args.stOn,
        stPeriod: args.stPeriod,
        stMultiplier: args.stMultiplier,
        adxOn: args.adxOn,
        adxPeriod: args.adxPeriod,
        obvOn: args.obvOn,
        obvEmaPeriod: args.obvEmaPeriod,
        cloudOn: args.cloudOn,
        cloudTenkan: args.cloudTenkan,
        cloudKijun: args.cloudKijun,
        cloudSenkou: args.cloudSenkou,
        pivotOn: args.pivotOn,
        pivotPeriod: args.pivotPeriod,
        tradeMarkersOn: args.tradeMarkersOn,
        structureOn: args.structureOn,
        structureLength: args.structureLength,
        dcOn: args.dcOn,
        dcPeriod: args.dcPeriod,
      };
      const existing = await db.select().from(schema.playerProfile);
      if (existing.length === 0) {
        await db.insert(schema.playerProfile).values({
          id: 1,
          indicatorSettings: JSON.stringify(settings),
        });
      } else {
        await db
          .update(schema.playerProfile)
          .set({
            indicatorSettings: JSON.stringify(settings),
            updatedAt: new Date(),
          })
          .where(eq(schema.playerProfile.id, 1));
      }
      ctx.invalidateQueries();
      return { ok: true, message: "Indicator settings saved — your chart setup sticks." };
    },
  }),

  // Saved Chart Templates + candle theme (Trade -> Templates pill).
  // Read-only list: the saved templates (full settings each) and the
  // player card's candle theme, so the sheet and the chart restore
  // exactly after a reload.
  getChartTemplates: defineAction({
    description: "Load the player's saved chart templates (name + full indicator settings each, max 5) and their Trade-chart candle theme (classic, blue/orange, or hollow/solid). Read-only — nothing stored, no coins move.",
    request: z.object({}),
    response: chartTemplatesResponse,
    async handler(ctx): Promise<ChartTemplatesResponse> {
      return loadChartTemplates(ctx);
    },
  }),

  // Save the current chart setup as a named template. The name is
  // required and trimmed; a name that already exists (any casing)
  // overwrites that template with the new setup instead of taking a
  // second slot — the sheet prints that rule. A sixth distinct name
  // is refused with the reason and nothing is stored, so the player
  // deletes one first and is never stuck at the cap.
  saveChartTemplate: defineAction({
    description: "Save the current Trade-chart setup as a named template (full indicator settings: overlays on/off including the Market Structure Map and its swing length and the Donchian Channels and its period, oscillator pane, periods, VWAP anchor, Fib lookback, Supertrend ATR period/multiplier, ADX pane on/off + period). Max 5 saved; reusing a name overwrites that template. Chart state only — no order is placed and no coins move.",
    request: z.object({
      name: z.string().trim().min(1, "Name your template first — a blank name can't be saved.").max(32),
      settings: indicatorSettingsSchema,
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const name = args.name.trim();
      const rows = await db.select().from(schema.chartTemplates);
      const existing = rows.find(
        (r) => r.name.trim().toLowerCase() === name.toLowerCase(),
      );
      if (existing) {
        await db
          .update(schema.chartTemplates)
          .set({
            name,
            settings: JSON.stringify(args.settings),
            updatedAt: new Date(),
          })
          .where(eq(schema.chartTemplates.id, existing.id));
        ctx.invalidateQueries();
        return {
          ok: true,
          message: `“${name}” updated — it now holds your current chart setup exactly.`,
        };
      }
      if (rows.length >= MAX_CHART_TEMPLATES) {
        return {
          ok: false,
          message: `You already have ${MAX_CHART_TEMPLATES} saved templates — that's the max. Delete one above before saving “${name}”. Nothing was saved.`,
        };
      }
      await db.insert(schema.chartTemplates).values({
        name,
        settings: JSON.stringify(args.settings),
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Template “${name}” saved — ${rows.length + 1} of ${MAX_CHART_TEMPLATES} slots used. One tap on it restores this exact setup.`,
      };
    },
  }),

  // Delete a saved template, freeing its slot. The chart itself is
  // untouched — deleting the template you are currently looking at
  // does not change what's drawn.
  deleteChartTemplate: defineAction({
    description: "Delete one saved chart template by id, freeing its slot. The current chart setup is unchanged; no coins move.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.chartTemplates)
        .where(eq(schema.chartTemplates.id, args.id));
      const row = rows[0];
      if (!row) {
        return {
          ok: false,
          message: "That template is already gone — nothing was deleted.",
        };
      }
      await db
        .delete(schema.chartTemplates)
        .where(eq(schema.chartTemplates.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Template “${row.name}” deleted — its slot is free. Your chart is unchanged.`,
      };
    },
  }),

  // Candle theme (same sheet): classic lime/red, blue/orange, or
  // hollow-up/solid-down. Stored on the player card so it survives
  // reloads; read only by the Trade chart's candle drawing.
  setCandleTheme: defineAction({
    description: "Set the Trade chart's candle theme — classic (lime/red), blue_orange (color-blind set), or hollow (hollow up, solid down) — persisted on the player card. Candles only; buttons, tabs, and cards are unchanged and no coins move.",
    request: z.object({ theme: candleThemeSchema }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.playerProfile);
      if (existing.length === 0) {
        await db.insert(schema.playerProfile).values({
          id: 1,
          candleTheme: args.theme,
        });
      } else {
        await db
          .update(schema.playerProfile)
          .set({ candleTheme: args.theme, updatedAt: new Date() })
          .where(eq(schema.playerProfile.id, 1));
      }
      ctx.invalidateQueries();
      const label =
        args.theme === "classic"
          ? "Classic lime/red"
          : args.theme === "blue_orange"
            ? "Blue/Orange"
            : "Hollow/Solid";
      return {
        ok: true,
        message: `Candle theme: ${label} — Trade chart candles only, and it sticks across reloads.`,
      };
    },
  }),

  // One-time import of the exact values from the user's Streamlit
  // prototype (app.py) + blueprint starter state. Idempotent: it only
  // seeds tables that are still empty, and never overwrites user edits.
  importPrototype: defineAction({
    description: "One-time import of the exact Streamlit prototype snapshot (portfolio, signals, starter wallet, build plan) into empty tables.",
    request: z.object({}),
    response: z.object({ imported: z.boolean(), message: z.string() }),
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return { imported: false, message: OWNER_ONLY_MESSAGE };
      }
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.positions);
      const existingSignals = await db.select().from(schema.signals);
      const existingMilestones = await db.select().from(schema.milestones);
      if (
        existing.length > 0 ||
        existingSignals.length > 0 ||
        existingMilestones.length > 0
      ) {
        return { imported: false, message: "Prototype already imported." };
      }

      // Wallet: 500-coin starter grant (blueprint §2, User Story 1.1).
      let walletRows = await db.select().from(schema.wallet);
      if (walletRows.length === 0) {
        await db
          .insert(schema.wallet)
          .values({ id: 1, balance: 0, mmr: 1000 });
        walletRows = await db.select().from(schema.wallet);
      }
      const w = walletRows[0];
      if (w && w.balance === 0) {
        await db
          .update(schema.wallet)
          .set({ balance: 500 })
          .where(eq(schema.wallet.id, 1));
        await db.insert(schema.walletTxns).values({
          type: "starter_grant",
          amount: 500,
          label: "Starter grant — blueprint §2 (500 coins on signup)",
        });
      }

      // One-money coin system: the book starts CLEAN — 500 coins, 0 BTC.
      // The old prototype dollar portfolio (BTC 0.52 / ETH / KAS) is
      // retired (migration 0008 deletes prototype positions); a fresh
      // import must never resurrect it, so no positions are seeded here.
      // Players open their first BTC position by spending coins.

      // ML Signals from app.py tab 3.
      await db.insert(schema.signals).values([
        {
          symbol: "KAS",
          signal: "STRONG BUY",
          confidence: 94,
          note: "VisualML Signals tab — Streamlit prototype",
          source: "prototype",
        },
        {
          symbol: "BTC",
          signal: "BUY",
          confidence: 87,
          note: "VisualML Signals tab — Streamlit prototype",
          source: "prototype",
        },
        {
          symbol: "ETH",
          signal: "HOLD",
          confidence: 52,
          note: "VisualML Signals tab — Streamlit prototype",
          source: "prototype",
        },
      ]);

      // 8-week build order from README §10, each with its verified
      // status stored on the record (kept in sync with migration 0004,
      // which sets the same values on already-imported rows). Ready =
      // built & verified in this app; app-scope = built for this app
      // edition, limit named in the note; deploy-step = deploy only;
      // mixed (Week 8) = prices ready, store submission is deploy.
      const plan: Array<{
        week: number;
        label: string;
        detail: string;
        status: "ready" | "app-scope" | "deploy-step" | "mixed";
        statusNote: string;
      }> = [
        { week: 1, label: "Auth + Wallet", detail: "Expo login via Google · 500-coin starter wallet · Wallet API + DB live", status: "ready", statusNote: "Wallet, integer coins, and the full ledger run live in this app (Google sign-in itself ships with the mobile build)." },
        { week: 2, label: "Trading Core", detail: "Buy/sell with mock prices · positions + live P/L", status: "ready", statusNote: "Paper trading core live: weighted-average cost, positions, live P/L." },
        { week: 3, label: "Duel Flow", detail: "Create duel · accept via deep link · coins escrowed correctly", status: "app-scope", statusNote: "Create, then the bot rival accepts and matches escrow (recorded in the ledger), then live battle. Limit: bot accept, not a human deep-link — rivals here are bots and are labeled as bots; human invite / deep-link accept belongs to the shipped app." },
        { week: 4, label: "Realtime", detail: "Socket.io rooms · both players see each other's trades live", status: "app-scope", statusNote: "The board refreshes itself every 15 seconds. Limit: polling, not Socket.io — Socket.io rooms belong to the shipped app." },
        { week: 5, label: "Scoring + End", detail: "Duels auto-end · score calc runs · winner paid", status: "ready", statusNote: "Server-side settlement on points at the bell (the 5-part R·K·C·A·B score is result badges only), pot paid or refunded." },
        { week: 6, label: "Anti-Abuse + Polish", detail: "Cooldowns · device check · fair rules", status: "app-scope", statusNote: "Fair rules enforced server-side: points settle, forfeit only for never tapping, void only if neither side tapped; 5 duels/hour, 3 games per opponent per 24h, 60 trades/hour. Limit: the shared-device check belongs to the shipped app." },
        { week: 7, label: "TestFlight Beta", detail: "EAS submit · 20 friends testing duels", status: "deploy-step", statusNote: "TestFlight beta happens when you say deploy — not built, not faked." },
        { week: 8, label: "Store Submit", detail: "Screenshots + listing · Polygon.io for real prices", status: "mixed", statusNote: "Live BTC/USD price via the free Coinbase public API is ready — no key, no account, no cost (BTC/USD is the only market in this edition). Store submission is a deploy step, when you say deploy; Polygon.io is no longer required." },
      ];
      await db.insert(schema.milestones).values(
        plan.map((p, i) => ({
          week: p.week,
          label: p.label,
          detail: p.detail,
          done: 0,
          status: p.status,
          statusNote: p.statusNote,
          sort: i,
        })),
      );

      ctx.invalidateQueries();
      return { imported: true, message: "Prototype snapshot imported." };
    },
  }),

  // Paper trade: inserts the trade and upserts the position with a
  // weighted-average cost, exactly per blueprint §5.1.
  addTrade: defineAction({
    description: "Record a BTC/USD paper trade and update the position with weighted-average cost.",
    request: z.object({
      symbol: z.string().min(1).max(12),
      side: z.enum(["buy", "sell"]),
      qty: z.number().positive(),
      price: z.number().positive(),
      note: z.string().max(200).default(""),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const symbol = normalizeTradableSymbol(args.symbol);
      if (!symbol) return { ok: false, message: BTC_ONLY_MESSAGE };

      // Anti-abuse (blueprint §7): 60 trades per hour rate cap.
      const [recentTrades, recentDuelTrades] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duelTrades),
      ]);
      const tradesLastHour =
        recentTrades.filter((t) => Date.now() - t.createdAt.getTime() < 3600_000).length +
        recentDuelTrades.filter(
          (t) => t.side === "you" && Date.now() - t.createdAt.getTime() < 3600_000,
        ).length;
      if (tradesLastHour >= 60) {
        return {
          ok: false,
          message:
            "Rate limit: 60 trades per hour max (blueprint anti-abuse). Nothing was recorded.",
        };
      }

      const rows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.symbol, symbol));
      const pos = rows[0];

      if (args.side === "buy") {
        if (!pos) {
          await db.insert(schema.positions).values({
            symbol,
            qty: args.qty,
            avgCost: args.price,
            currentPrice: args.price,
            source: "user",
          });
        } else {
          const newQty = round8(pos.qty + args.qty);
          const newAvg =
            newQty > 0
              ? round8((pos.qty * pos.avgCost + args.qty * args.price) / newQty)
              : args.price;
          await db
            .update(schema.positions)
            .set({
              qty: newQty,
              avgCost: newAvg,
              currentPrice: args.price,
              updatedAt: new Date(),
            })
            .where(eq(schema.positions.id, pos.id));
        }
      } else {
        if (!pos || pos.qty <= 0) {
          return {
            ok: false,
            message: `No open ${symbol} position to sell.`,
          };
        }
        if (args.qty > pos.qty + 1e-9) {
          return {
            ok: false,
            message: `You only hold ${pos.qty} ${symbol}.`,
          };
        }
        const newQty = round8(pos.qty - args.qty);
        if (newQty <= 1e-9) {
          await db
            .delete(schema.positions)
            .where(eq(schema.positions.id, pos.id));
        } else {
          await db
            .update(schema.positions)
            .set({ qty: newQty, currentPrice: args.price, updatedAt: new Date() })
            .where(eq(schema.positions.id, pos.id));
        }
      }

      await db.insert(schema.trades).values({
        symbol,
        side: args.side,
        qty: args.qty,
        price: args.price,
        note: args.note,
      });
      const crownNote = args.side === "sell" ? await runCrownCheck(ctx, "sale_close") : null;
      ctx.invalidateQueries();
      return { ok: true, message: crownNote ? `Trade recorded. ${crownNote}` : "Trade recorded." };
    },
  }),

  // --- One-money coin trading -------------------------------------
  // Coins are the ONLY money in the game: the 500-coin starter wallet
  // funds BOTH trades and duel wagers. A buy spends whole coins from
  // the wallet at the live Coinbase spot price (fractional BTC behind
  // the scenes, qty = coins / price). A sell closes a slice of the
  // position measured in current coin value: selling N coins' worth
  // removes N / livePrice BTC and credits exactly N coins, so price
  // moves land in the wallet as coin P/L. Coins in (cost) for the
  // position = qty x avg_cost; current value = qty x live price.
  buyBtcWithCoins: defineAction({
    description: "Buy BTC by spending whole coins from the wallet at the live Coinbase price (coins are the game's only money).",
    request: z.object({
      coins: z.number().int().positive().max(1000000),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [recentTrades, recentDuelTrades] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duelTrades),
      ]);
      const tradesLastHour =
        recentTrades.filter((t) => Date.now() - t.createdAt.getTime() < 3600_000).length +
        recentDuelTrades.filter(
          (t) => t.side === "you" && Date.now() - t.createdAt.getTime() < 3600_000,
        ).length;
      if (tradesLastHour >= 60) {
        return {
          ok: false,
          message:
            "Rate limit: 60 trades per hour max (blueprint anti-abuse). Nothing was recorded.",
        };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      if (args.coins > w.balance) {
        return {
          ok: false,
          message: `You tried to spend ${args.coins} coins but only ${w.balance} free coins are in your wallet. Coins locked in BTC or escrowed in a duel can't be spent twice.`,
        };
      }
      const price = await fetchBtcSpotPrice();
      if (price == null) {
        return {
          ok: false,
          message:
            "Couldn't reach Coinbase for the live BTC price — no coins were spent. Try again in a moment.",
        };
      }
      const qty = round8(args.coins / price);
      if (!(qty > 0)) {
        return { ok: false, message: "That coin amount buys too little BTC to record." };
      }
      const rows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.symbol, "BTC"));
      const pos = rows[0];
      if (!pos) {
        await db.insert(schema.positions).values({
          symbol: "BTC",
          qty,
          avgCost: price,
          currentPrice: price,
          source: "user",
        });
      } else {
        const newQty = round8(pos.qty + qty);
        const newAvg =
          newQty > 0
            ? round8((pos.qty * pos.avgCost + qty * price) / newQty)
            : price;
        await db
          .update(schema.positions)
          .set({ qty: newQty, avgCost: newAvg, currentPrice: price, updatedAt: new Date() })
          .where(eq(schema.positions.id, pos.id));
      }
      await db
        .update(schema.wallet)
        .set({ balance: w.balance - args.coins })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "trade_buy",
        amount: -args.coins,
        label: `Bought BTC with ${args.coins} coins @ $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
      });
      await db.insert(schema.trades).values({
        symbol: "BTC",
        side: "buy",
        qty,
        price,
        note: `${args.coins} coins in`,
      });
      const guardNote = await clearPositionGuards(ctx);
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Bought ${qty} BTC with ${args.coins} coins @ $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}. ${w.balance - args.coins} free coins left.${guardNote}`,
      };
    },
  }),

  sellBtcForCoins: defineAction({
    description: "Sell a coin-value slice of the BTC position (or close it all) at the live Coinbase price, crediting coins back to the wallet.",
    request: z.object({
      coins: z.number().int().positive().max(1000000).optional(),
      closeAll: z.boolean().default(false),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [recentTrades, recentDuelTrades] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duelTrades),
      ]);
      const tradesLastHour =
        recentTrades.filter((t) => Date.now() - t.createdAt.getTime() < 3600_000).length +
        recentDuelTrades.filter(
          (t) => t.side === "you" && Date.now() - t.createdAt.getTime() < 3600_000,
        ).length;
      if (tradesLastHour >= 60) {
        return {
          ok: false,
          message:
            "Rate limit: 60 trades per hour max (blueprint anti-abuse). Nothing was recorded.",
        };
      }
      const rows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.symbol, "BTC"));
      const pos = rows[0];
      if (!pos || pos.qty <= 0) {
        return { ok: false, message: "No open BTC position to sell." };
      }
      const price = await fetchBtcSpotPrice();
      if (price == null) {
        return {
          ok: false,
          message:
            "Couldn't reach Coinbase for the live BTC price — nothing was sold. Try again in a moment.",
        };
      }
      const currentValue = pos.qty * price;
      let credit: number;
      let qtyToSell: number;
      if (args.closeAll) {
        credit = Math.round(currentValue);
        qtyToSell = pos.qty;
        if (credit <= 0) {
          return { ok: false, message: "Your BTC position is worth less than 1 coin right now — nothing to close." };
        }
      } else {
        if (args.coins == null) {
          return { ok: false, message: "Pick how many coins' worth of BTC to sell, or close all." };
        }
        if (args.coins > currentValue + 1e-9) {
          return {
            ok: false,
            message: `You tried to sell ${args.coins} coins' worth but your BTC position is only worth ${Math.floor(currentValue)} coins right now.`,
          };
        }
        credit = args.coins;
        qtyToSell = round8(credit / price);
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      const newQty = round8(pos.qty - qtyToSell);
      if (args.closeAll || newQty <= 1e-9) {
        await db.delete(schema.positions).where(eq(schema.positions.id, pos.id));
      } else {
        await db
          .update(schema.positions)
          .set({ qty: newQty, currentPrice: price, updatedAt: new Date() })
          .where(eq(schema.positions.id, pos.id));
      }
      await db
        .update(schema.wallet)
        .set({ balance: w.balance + credit })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "trade_sell",
        amount: credit,
        label: `Sold BTC for ${credit} coins @ $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
      });
      await db.insert(schema.trades).values({
        symbol: "BTC",
        side: "sell",
        qty: qtyToSell,
        price,
        note: `${credit} coins out`,
      });
      const guardNote = await clearPositionGuards(ctx);
      // Crown check: a sale closing is one of its two triggers.
      const crownNote = await runCrownCheck(ctx, "sale_close");
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Sold ${qtyToSell} BTC for ${credit} coins @ $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}. ${w.balance + credit} free coins now.${guardNote}${crownNote ? ` ${crownNote}` : ""}`,
      };
    },
  }),

  // Live quote refresh (Week 8 price feed): pulls the real BTC/USD spot
  // price from the free Coinbase public API (no key, no account, no cost)
  // and writes it into the BTC position's current_price. BTC/USD is the
  // only market in this edition, so only the BTC-USD spot pair is
  // fetched. The blueprint's originally named provider, Polygon.io, is
  // no longer required — the free Coinbase feed covers the price need.
  // The UI labels this source honestly. On any fetch failure nothing
  // changes (the last known price stands).
  refreshPrices: defineAction({
    description: "Fetch the live BTC/USD spot price from the free Coinbase public API and update the BTC position's current price.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      updated: z.array(
        z.object({ symbol: z.string(), price: z.number() }),
      ),
      asOf: z.string().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const url =
        "https://api.coinbase.com/v2/prices/BTC-USD/spot";
      let quotes: Record<string, number> = {};
      try {
        const res = await fetch(url, {
          headers: { accept: "application/json" },
        });
        if (!res.ok) {
          return {
            ok: false,
            message: `Coinbase quote source returned ${res.status} — price left unchanged (last known price stands).`,
            updated: [],
            asOf: null,
          };
        }
        const json = (await res.json()) as {
          data?: { amount?: string; base?: string; currency?: string };
        };
        // Coinbase returns the spot amount as a string; only accept it
        // if it is for the BTC-USD pair and parses to a positive number.
        if (json.data?.base === "BTC" && json.data?.currency === "USD") {
          const amount = Number(json.data.amount);
          if (Number.isFinite(amount) && amount > 0) quotes.BTC = amount;
        }
      } catch {
        return {
          ok: false,
          message:
            "Couldn't reach the Coinbase quote source — prices left unchanged (last known price stands).",
          updated: [],
          asOf: null,
        };
      }
      if (Object.keys(quotes).length === 0) {
        return {
          ok: false,
          message:
            "Coinbase quote source sent no usable BTC/USD price — price left unchanged (last known price stands).",
          updated: [],
          asOf: null,
        };
      }
      const rows = await db.select().from(schema.positions);
      const updated: Array<{ symbol: string; price: number }> = [];
      for (const p of rows) {
        // BTC/USD only: legacy holdings (ETH/KAS) are never repriced here.
        if (p.symbol.toUpperCase() !== "BTC") continue;
        const q = quotes[p.symbol.toUpperCase()];
        if (typeof q === "number" && q > 0) {
          await db
            .update(schema.positions)
            .set({ currentPrice: q, updatedAt: new Date() })
            .where(eq(schema.positions.id, p.id));
          updated.push({ symbol: p.symbol, price: q });
        }
      }
      ctx.invalidateQueries();
      const asOf = new Date().toISOString();
      return {
        ok: true,
        message:
          updated.length > 0
            ? `Live prices refreshed from Coinbase (free public API — no key needed): ${updated.map((u) => `${u.symbol} $${u.price.toLocaleString("en-US", { maximumFractionDigits: u.price < 1 ? 5 : 2 })}`).join(" · ")}`
            : "Live quote fetched, but you hold no BTC position — nothing to update.",
        updated,
        asOf,
      };
    },
  }),

  // Real BTC/USD candles from Coinbase's free public APIs (no key;
  // Advanced Trade primary, Exchange fallback — see
  // fetchBtcCandlesPage). We return them oldest-first.
  getBtcCandles: defineAction({
    description: "Fetch real BTC/USD candles from the free Coinbase public API for the market chart (24H, 7D, or 1M range).",
    request: z.object({
      range: z.enum(["24H", "7D", "1M"]),
      // Optional deeper history so long-period indicators —
      // RSI(100), EMA(200) — have real candles to warm up on, and
      // anchored VWAP can accumulate from a month-old anchor
      // (800 hourly candles ≈ 33 days). Timeframe Check asks for
      // 3,600 hourly candles (150 days) so its Detroit-day buckets
      // give EMA50 and RSI(100) real daily history to warm up on.
      // Coinbase caps one request at ~300 candles, so deeper
      // limits page backwards with start/end windows. Omitted =
      // the display window only.
      limit: z.number().int().min(24).max(3600).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      // True only when Coinbase just failed and these are the last
      // real candles fetched earlier (fetched_at says when) — the
      // chart labels them instead of passing them off as live.
      stale: z.boolean(),
      fetched_at: z.string().nullable(),
      candles: z.array(
        z.object({
          t: z.number(),
          open: z.number(),
          high: z.number(),
          low: z.number(),
          close: z.number(),
          volume: z.number(),
        }),
      ),
    }),
    async handler(_ctx, args) {
      const granularity =
        args.range === "24H" ? 3600 : args.range === "7D" ? 21600 : 86400;
      const want =
        args.limit ?? (args.range === "24H" ? 24 : args.range === "7D" ? 28 : 30);
      type CandleRow = {
        t: number;
        low: number;
        high: number;
        open: number;
        close: number;
        volume: number;
      };
      // One Coinbase page. Returns null on any failure; the caller
      // decides whether a partial history is still usable (it is
      // for display, and anchored VWAP checks its own anchor
      // coverage before drawing — never a silently truncated line).
      const fetchPage = async (
        window: { startSec: number; endSec: number } | null,
      ): Promise<CandlePageResult> => {
        // No window = the newest page: the last 300 candles ending
        // now (the still-forming candle included, as before).
        const endSec = window ? window.endSec : Math.floor(Date.now() / 1000);
        const startSec = window
          ? window.startSec
          : endSec - 300 * granularity;
        return fetchBtcCandlesPage(granularity, startSec, endSec);
      };
      const cacheKey = `${args.range}:${want}`;
      const firstPage = await fetchPage(null);
      const first = firstPage.candles;
      if (!first || first.length === 0) {
        const reason = firstPage.error
          ? ` (${firstPage.error})`
          : "";
        const cached = lastGoodCandles.get(cacheKey);
        if (cached && cached.candles.length >= 2) {
          return {
            ok: true,
            stale: true,
            fetched_at: cached.fetchedAt,
            message: `Couldn't reach Coinbase for fresh candles${reason} — showing the last real candles fetched at ${cached.fetchedAt}.`,
            candles: cached.candles,
          };
        }
        return {
          ok: false,
          stale: false,
          fetched_at: null,
          message: `Couldn't reach Coinbase for candles${reason} — chart shows your stored price instead.`,
          candles: [],
        };
      }
      const byT = new Map<number, CandleRow>();
      for (const c of first) byT.set(c.t, c);
      // Page backwards until the requested depth is covered. The
      // extra pages are 300-candle windows tiling backwards from
      // just before the oldest candle held — the same windows a
      // one-at-a-time walk would request — fetched four at a time
      // so a 150-day Timeframe Check history (12 pages) lands in
      // about three round trips instead of twelve. A failed page
      // just leaves its window out; the real history already
      // fetched is returned either way, and callers that need a
      // specific anchor check their own coverage.
      if (byT.size < want) {
        const oldest = Math.min(...byT.keys());
        const pagesNeeded = Math.ceil((want - byT.size) / 300);
        const windows = Array.from({ length: pagesNeeded }, (_, i) => {
          const endSec = oldest - 1 - i * 300 * granularity;
          return { startSec: endSec - 300 * granularity, endSec };
        });
        for (let i = 0; i < windows.length; i += 4) {
          if (byT.size >= want) break;
          const batch = await Promise.all(
            windows.slice(i, i + 4).map((w) => fetchPage(w)),
          );
          const before = byT.size;
          for (const page of batch) {
            if (!page.candles) continue;
            for (const c of page.candles) byT.set(c.t, c);
          }
          if (byT.size === before) break;
        }
      }
      const candles = [...byT.values()]
        .sort((a, b) => a.t - b.t)
        .slice(-want);
      if (candles.length === 0) {
        return { ok: false, stale: false, fetched_at: null, message: "Coinbase sent no usable candles — chart shows your stored price instead.", candles: [] };
      }
      const fetchedAt = new Date().toISOString();
      lastGoodCandles.set(cacheKey, { candles, fetchedAt });
      return { ok: true, stale: false, fetched_at: fetchedAt, message: "Coinbase candles loaded.", candles };
    },
  }),

  updatePrice: defineAction({
    description: "Manually set the current price of the BTC position (legacy holdings are not editable).",
    request: z.object({
      positionId: z.number().int().positive(),
      currentPrice: z.number().positive(),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.id, args.positionId));
      const pos = rows[0];
      if (!pos) return { ok: false, message: "Position not found." };
      if (pos.symbol.toUpperCase() !== "BTC") {
        return {
          ok: false,
          message: `${pos.symbol} is a legacy holding from the prototype — it stays on the books but is not tradable in this BTC/USD-only edition, so its price can't be edited here.`,
        };
      }
      await db
        .update(schema.positions)
        .set({ currentPrice: args.currentPrice, updatedAt: new Date() })
        .where(eq(schema.positions.id, args.positionId));
      ctx.invalidateQueries();
      return { ok: true, message: "Price updated." };
    },
  }),

  deletePosition: defineAction({
    description: "Remove a position row from the book.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, message: OWNER_ONLY_MESSAGE };
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.id, args.id));
      await db
        .delete(schema.positions)
        .where(eq(schema.positions.id, args.id));
      // Removing the BTC position dissolves its exit guard
      // (bracket or trailing stop) in the same step — it guards a
      // position that no longer exists.
      if (rows[0]?.symbol === "BTC") await clearPositionGuards(ctx);
      ctx.invalidateQueries();
      return { ok: true, message: "Position removed." };
    },
  }),

  adjustWallet: defineAction({
    description: "Adjust the coin balance by a whole-coin amount and record it in the ledger.",
    request: z.object({
      amount: z.number().int().refine((n) => n !== 0, "Amount cannot be zero"),
      label: z.string().min(1).max(120),
    }),
    response: okResponse,
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, message: OWNER_ONLY_MESSAGE };
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.wallet);
      const w = rows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      const next = w.balance + args.amount;
      if (next < 0) {
        return { ok: false, message: "Balance can't go below zero." };
      }
      await db
        .update(schema.wallet)
        .set({ balance: next })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "adjustment",
        amount: args.amount,
        label: args.label,
      });
      ctx.invalidateQueries();
      return { ok: true, message: "Wallet adjusted." };
    },
  }),

  createDuel: defineAction({
    description: "Create a 3-minute sprint duel against a bot rival (game 1 of a best-of-3 series), escrowing the wager from the wallet.",
    request: z.object({
      opponent: z.string().min(1).max(40),
      wager: z.number().int().positive(),
      durationLabel: z.string().min(1).max(30),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      duelId: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Anti-abuse: max 5 duels/hour and max 3 games per opponent per
      // 24h (series games count) — the old 24h rematch cooldown is
      // gone, so a full best-of-3 against one rival fits in a day.
      const now = Date.now();
      const opponent = canonicalRivalName(args.opponent);
      if (!isLeagueRival(opponent)) {
        return {
          ok: false,
          message: `${args.opponent.trim()} isn't a league rival — rooms are hosted by Nova, BearTrap, KasKing, SteadyEddie, PixelPete, and HodlQueen (all BOT). No coins moved.`,
          duelId: null,
        };
      }
      const allDuels = await db.select().from(schema.duels);
      const refusal = duelCreationRefusal(allDuels, opponent, now);
      if (refusal) return { ok: false, message: refusal, duelId: null };
      const rows = await db.select().from(schema.wallet);
      const w = rows[0];
      if (!w) return { ok: false, message: "Wallet not initialized.", duelId: null };
      const check = standardCreationCheck(allDuels, opponent, args.wager, w.balance, await botStackOf(ctx, opponent));
      if ("refusal" in check) return { ok: false, message: check.refusal, duelId: null };
      if (args.wager > w.balance) {
        return {
          ok: false,
          message: `Wager is ${args.wager} coins but your balance is ${w.balance}.`,
          duelId: null,
        };
      }
      const bounty = check.bounty;
      // A bounty YOU carry escrows with the wager (refunded if you
      // win or it voids, paid out if the bot beats you).
      const escrowTotal = args.wager + (bounty?.holder === "you" ? bounty.coins : 0);
      await db
        .update(schema.wallet)
        .set({ balance: w.balance - escrowTotal })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "duel_entry",
        amount: -escrowTotal,
        label: `Duel entry vs ${opponent} (3 min sprint · series game 1)${bounty?.holder === "you" ? ` · includes your ${bounty.coins}-coin streak bounty escrow` : ""}`,
      });
      const inserted = await db
        .insert(schema.duels)
        .values({
          opponent,
          wager: args.wager,
          // Every duel is a 3-minute sprint now, whatever label the
          // client sent — the format is server-enforced.
          durationLabel: "3 min sprint",
          status: "open",
          phase: "open",
          gameNumber: 1,
          buyingPower: DUEL_BUYING_POWER,
          yourCash: DUEL_BUYING_POWER,
          oppCash: DUEL_BUYING_POWER,
          kind: "standard",
          bountyCoins: bounty?.coins ?? 0,
          bountyHolder: bounty?.holder ?? null,
          acceptDeadlineAt: new Date(now + 30_000),
        })
        .returning({ id: schema.duels.id });
      const duelId = inserted[0]?.id ?? null;
      if (duelId != null) {
        await db
          .update(schema.duels)
          .set({ seriesId: `series-${duelId}` })
          .where(eq(schema.duels.id, duelId));
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Duel created — wager escrowed. Game 1 of a best-of-3 series.${bounty ? bounty.holder === "opponent" ? ` ${opponent} carries a ${bounty.coins}-coin bounty (${bounty.streak}-win streak) — beat them and it pays on top of the pot.` : ` You carry a ${bounty.coins}-coin bounty (${bounty.streak}-win streak) — escrowed with your wager, back if you win.` : ""}`,
        duelId,
      };
    },
  }),

  startDuel: defineAction({
    description: "Accept a duel: the bot rival matches escrow instantly and the 10-second secret pick begins.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const d = await loadDuel(ctx, args.id);
      if (!d) return { ok: false, message: "Duel not found." };
      if (d.status !== "open") {
        return { ok: false, message: `Duel is already ${d.status}.` };
      }
      const begun = await beginSealedOpening(ctx, d);
      if (!begun) {
        const stack = await botStackOf(ctx, d.opponent);
        return {
          ok: false,
          message: `${d.opponent} (BOT) has ${(stack ?? 0).toLocaleString()} coins in its stack — it cannot cover the ${d.wager}-coin stake, so the room can't start. Cancel it for a full refund, or stake less.`,
        };
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: d.kind === "title"
          ? `Title fight vs ${d.opponent} (BOT) — free best-of-3 for the Champion Belt, no wager. Secret pick: how much rides on BTC?`
          : d.kind === "comeback"
            ? `Comeback room vs ${d.opponent} (bot rival) — free entry, win pays ${COMEBACK_WIN_COINS} coins, no MMR at stake. Secret pick: how much rides on BTC?`
            : d.kind === "gauntlet"
              ? `Weekend Gauntlet round vs ${d.opponent} (BOT) — ${d.wager} coins each, pot ${d.wager * 2}. Secret pick: how much rides on BTC?`
              : `${d.opponent} (bot rival) accepted and matched escrow from its own stack — ${d.wager} + ${d.wager} coins, pot ${d.wager * 2}${d.bountyCoins > 0 ? `, plus a ${d.bountyCoins}-coin bounty on ${d.bountyHolder === "you" ? "you" : d.opponent}` : ""}. Secret pick: how much rides on BTC?`,
      };
    },
  }),


  // Comeback room: under 200 free coins, a free duel vs a bot.
  // Win pays 25 coins, max 4 paid wins per Detroit day, counts for
  // XP/quests, never moves MMR. Server-enforced on every leg.
  createComebackDuel: defineAction({
    description: "Open a free Comeback room duel vs a bot rival (wallet under 200 coins): win pays 25 coins, max 4 paid wins per Detroit day, counts for XP and quests, never for MMR. Starts the secret pick immediately.",
    request: z.object({ opponent: z.string().min(1).max(40) }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      duelId: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const opponent = canonicalRivalName(args.opponent);
      if (!isLeagueRival(opponent)) {
        return { ok: false, message: `${args.opponent.trim()} isn't a league rival — pick Nova, BearTrap, KasKing, SteadyEddie, PixelPete, or HodlQueen (all BOT). No coins moved.`, duelId: null };
      }
      const now = Date.now();
      const allDuels = await db.select().from(schema.duels);
      const refusal = duelCreationRefusal(allDuels, opponent, now, { skipOpponentCap: true });
      if (refusal) return { ok: false, message: refusal, duelId: null };
      const rows = await db.select().from(schema.wallet);
      const w = rows[0];
      if (!w) return { ok: false, message: "Wallet not initialized.", duelId: null };
      if (w.balance >= COMEBACK_WALLET_UNDER) {
        return {
          ok: false,
          message: `The Comeback room is for wallets under ${COMEBACK_WALLET_UNDER} coins — you have ${w.balance.toLocaleString()} free, so the standard rooms are yours. No coins moved.`,
          duelId: null,
        };
      }
      const dayKey = detroitDayKey(new Date());
      const paidWins = comebackPaidWinsToday(allDuels, dayKey);
      if (paidWins >= COMEBACK_MAX_PAID_WINS_PER_DAY) {
        return {
          ok: false,
          message: `Comeback room done for today — ${COMEBACK_MAX_PAID_WINS_PER_DAY} paid wins banked. It reopens tomorrow. No coins moved.`,
          duelId: null,
        };
      }
      const bank = botBank(allDuels, opponent, dayKey);
      if (bank.resting || bank.remaining < COMEBACK_WIN_COINS) {
        return {
          ok: false,
          message: `${opponent}'s bank is ${bank.resting ? "broken — it rests until tomorrow" : `down to ${bank.remaining} coins today`}. Pick another rival for the Comeback room. No coins moved.`,
          duelId: null,
        };
      }
      const inserted = await db
        .insert(schema.duels)
        .values({
          opponent,
          wager: 0,
          durationLabel: "3 min sprint",
          status: "open",
          phase: "open",
          gameNumber: 1,
          buyingPower: DUEL_BUYING_POWER,
          yourCash: DUEL_BUYING_POWER,
          oppCash: DUEL_BUYING_POWER,
          kind: "comeback",
          acceptDeadlineAt: new Date(now + 30_000),
        })
        .returning({ id: schema.duels.id });
      const duelId = inserted[0]?.id ?? null;
      if (duelId == null) return { ok: false, message: "The Comeback room didn't open — try again.", duelId: null };
      await db.update(schema.duels).set({ seriesId: `series-${duelId}` }).where(eq(schema.duels.id, duelId));
      const fresh = await loadDuel(ctx, duelId);
      if (fresh) await beginSealedOpening(ctx, fresh);
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Comeback room vs ${opponent} (bot rival) — free entry, win pays ${COMEBACK_WIN_COINS} coins (${paidWins} of ${COMEBACK_MAX_PAID_WINS_PER_DAY} paid wins banked today), counts for XP and quests, no MMR at stake. Secret pick is live.`,
        duelId,
      };
    },
  }),

  submitSealedPick: defineAction({
    description: "Secretly pick your sealed-opening bet (Out / ¼ in / ½ in / All in) before the 10-second clock runs out; no pick means Out. Change it until zero.",
    request: z.object({
      duelId: z.number().int().positive(),
      pct: z.union([z.literal(0), z.literal(25), z.literal(50), z.literal(100)]),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const d = await loadDuel(ctx, args.duelId);
      if (!d) return { ok: false, message: "Duel not found." };
      if (d.phase !== "sealed" || d.status !== "active") {
        return { ok: false, message: "The secret pick is over — cards are flipping." };
      }
      if (d.sealedEndsAt && Date.now() >= d.sealedEndsAt.getTime()) {
        return { ok: false, message: "The sealed clock hit zero — picks are locked." };
      }
      await db
        .update(schema.duels)
        .set({ yourPickPct: args.pct })
        .where(eq(schema.duels.id, d.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Secret pick: ${betName(args.pct)}. Your rival can't see it — both cards flip at zero and fill at the same price.`,
      };
    },
  }),

  duelTrade: defineAction({
    description: "Change your bet inside a live sprint duel: Out / ¼ in / ½ in / All in (0/25/50/100% of buying power) at the live Coinbase price. Never touches your wallet or Trade-tab position.",
    request: z.object({
      duelId: z.number().int().positive(),
      targetPct: z.union([z.literal(0), z.literal(25), z.literal(50), z.literal(100)]),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let d = await loadDuel(ctx, args.duelId);
      if (!d) return { ok: false, message: "Duel not found." };
      if (d.phase === "sealed") {
        // Advance the flip first: a tap right at zero must not be
        // refused just because no poll has revealed the picks yet.
        d = (await tickDuel(ctx, d)).duel;
      }
      if (d.phase === "sealed") {
        return { ok: false, message: "Still in the secret pick — betting starts when the cards flip." };
      }
      if (d.phase !== "live" || d.status !== "active") {
        return { ok: false, message: "This duel isn't live — no trade was made." };
      }
      if (d.sprintStartedAt && Date.now() < d.sprintStartedAt.getTime()) {
        return { ok: false, message: "The picks just flipped — the duel starts in a moment." };
      }
      if (d.sprintEndsAt && Date.now() >= d.sprintEndsAt.getTime()) {
        return { ok: false, message: "The sprint clock ran out — trading is closed and the duel is settling." };
      }
      // Final bell order lock (2:50): server-enforced, so no client
      // can sneak a trade into the settlement window.
      const ordersLocked = (row: DuelRow) =>
        row.sprintStartedAt != null &&
        Date.now() >= row.sprintStartedAt.getTime() + ORDER_LOCK_SEC * 1000;
      if (ordersLocked(d)) {
        return { ok: false, message: "Orders locked at 2:50 — no new trades in the final 10 seconds. Settlement uses the average price over that window." };
      }
      // 60 trades/hour across the Trade tab and duels combined.
      const [recentTrades, recentDuelTrades] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duelTrades),
      ]);
      const tradesLastHour =
        recentTrades.filter((t) => Date.now() - t.createdAt.getTime() < 3600_000).length +
        recentDuelTrades.filter(
          (t) => t.side === "you" && Date.now() - t.createdAt.getTime() < 3600_000,
        ).length;
      if (tradesLastHour >= MAX_TRADES_PER_HOUR) {
        return {
          ok: false,
          message: "Rate limit: 60 trades per hour max (blueprint anti-abuse). Nothing was recorded.",
        };
      }
      const ticked = await tickDuel(ctx, d);
      d = ticked.duel;
      const price = ticked.price;
      if (price == null) {
        return { ok: false, message: "Couldn't reach Coinbase for the live BTC price — no duel trade was made. Try again in a moment." };
      }
      if (d.phase !== "live") {
        return { ok: false, message: "The duel just changed phase — no trade was made." };
      }
      if (ordersLocked(d)) {
        return { ok: false, message: "Orders locked at 2:50 — no new trades in the final 10 seconds. Settlement uses the average price over that window." };
      }
      const before = (d.yourBtc * price) / (d.buyingPower || DUEL_BUYING_POWER) * 100;
      const coins = await applyExposureTrade(ctx, d, "you", args.targetPct, price, "buy");
      if (coins <= 0.01) {
        return { ok: false, message: `You're already ${betName(args.targetPct)} — nothing to trade.` };
      }
      await persistDuelPortfolio(ctx, d);
      await recordDuelTick(ctx, d, price, true);
      ctx.invalidateQueries();
      const bought = args.targetPct > before;
      return {
        ok: true,
        message: `${bought ? "Bought" : "Sold"} ${betDeltaName(args.targetPct - before)}, now ${betName(args.targetPct)} @ BTC $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}.`,
      };
    },
  }),

  getDuelSprint: defineAction({
    description: "Live sprint state for one duel: advances the sealed reveal and bot moves at the real Coinbase price, and returns points (the number that settles), badge-score build-up, ticks, your duel trades, rival-move blips (buy/sell revealed 20s after each move), lap dots, the 2:30 holdings snapshot, and the 2:50 order-lock state.",
    request: z.object({ duelId: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      price: z.number().nullable(),
      server_now: z.string(),
      phase: z.string(),
      status: z.string(),
      sealed_ends_at: z.string().nullable(),
      sprint_started_at: z.string().nullable(),
      sprint_ends_at: z.string().nullable(),
      your_pick_pct: z.number().nullable(),
      opp_pick_pct: z.number().nullable(),
      opening_price: z.number().nullable(),
      buying_power: z.number(),
      // Final bell + middle (Stage 2).
      orders_locked: z.boolean(),
      laps: z.object({
        winners: z.array(z.string().nullable()),
        your_laps: z.number(),
        opp_laps: z.number(),
      }),
      snapshot: z.object({
        your_exposure_pct: z.number(),
        opp_exposure_pct: z.number(),
        price: z.number(),
      }).nullable(),
      settlement_price: z.number().nullable(),
      settlement_tick_count: z.number().nullable(),
      you: z.object({
        equity: z.number(), points: z.number(), return_pct: z.number(),
        exposure_pct: z.number(), taps: z.number(), tapped: z.boolean(), base_total: z.number(),
        parts: z.array(z.object({ key: z.string(), label: z.string(), raw: z.number(), weight: z.number(), contribution: z.number() })),
      }).nullable(),
      opp: z.object({
        equity: z.number(), points: z.number(), return_pct: z.number(),
        exposure_pct: z.number().nullable(), taps: z.number(), tapped: z.boolean(), base_total: z.number(),
        parts: z.array(z.object({ key: z.string(), label: z.string(), raw: z.number(), weight: z.number(), contribution: z.number() })),
      }).nullable(),
      ticks: z.array(z.object({ t: z.string(), price: z.number(), your_equity: z.number(), opp_equity: z.number() })),
      your_trades: z.array(z.object({ id: z.number(), kind: z.string(), coins: z.number(), qty: z.number(), price: z.number(), created_at: z.string() })),
      opp_trades: z.array(z.object({ id: z.number(), kind: z.string(), coins: z.number(), qty: z.number(), price: z.number(), created_at: z.string() })),
      // Rival in-sprint moves for the chart blips. kind/coins stay
      // null until 20s after the move (anti-copy delay) or the finish.
      opp_moves: z.array(z.object({
        id: z.number(),
        kind: z.string().nullable(),
        coins: z.number().nullable(),
        price: z.number(),
        created_at: z.string(),
        reveal_at: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const empty = {
        price: null, server_now: new Date().toISOString(), phase: "legacy",
        status: "void", sealed_ends_at: null, sprint_started_at: null, sprint_ends_at: null,
        your_pick_pct: null, opp_pick_pct: null, opening_price: null,
        buying_power: DUEL_BUYING_POWER, orders_locked: false,
        laps: { winners: [], your_laps: 0, opp_laps: 0 },
        snapshot: null, settlement_price: null, settlement_tick_count: null,
        you: null, opp: null,
        ticks: [], your_trades: [], opp_trades: [], opp_moves: [],
      };
      const loaded = await loadDuel(ctx, args.duelId);
      if (!loaded) return { ok: false, message: "Duel not found.", ...empty };
      const ticked = await tickDuel(ctx, loaded);
      const d = ticked.duel;
      if (ticked.changed) ctx.invalidateQueries();
      const { trades, ticks } = await loadDuelTradesTicks(ctx, d.id);
      // A finished duel scores at its settlement price (the final-10s
      // average), not wherever BTC wandered after the bell.
      const lastTickPrice = ticks.length > 0 ? (ticks[ticks.length - 1]?.price ?? null) : null;
      const price = ticked.price ?? d.settlementPrice ?? lastTickPrice ?? d.openingPrice ?? null;
      const scores = price != null && d.phase !== "sealed" && d.phase !== "open"
        ? sprintScores(d, trades, ticks, price)
        : null;
      const done = d.status === "completed" || d.status === "void";
      const mapTrade = (t: DuelTradeRow) => ({
        id: t.id, kind: t.kind, coins: t.coins, qty: t.qty, price: t.price,
        created_at: t.createdAt.toISOString(),
      });
      const nowMs = Date.now();
      const laps = d.sprintStartedAt
        ? computeLaps(tickPoints(ticks), d.sprintStartedAt.getTime(), done ? d.sprintStartedAt.getTime() + SPRINT_SECONDS * 1000 : nowMs)
        : { winners: [], yourLaps: 0, oppLaps: 0 };
      const snap = duelSnapshot(d, trades, ticks, nowMs);
      return {
        ok: true,
        message: price != null ? "Live BTC/USD spot from Coinbase." : "Coinbase unreachable — sprint waits on the last real price.",
        price,
        server_now: new Date().toISOString(),
        phase: d.phase,
        status: d.status,
        sealed_ends_at: d.sealedEndsAt ? d.sealedEndsAt.toISOString() : null,
        sprint_started_at: d.sprintStartedAt ? d.sprintStartedAt.toISOString() : null,
        sprint_ends_at: d.sprintEndsAt ? d.sprintEndsAt.toISOString() : null,
        your_pick_pct: d.yourPickPct ?? null,
        opp_pick_pct: d.pickRevealedAt ? (d.oppPickPct ?? null) : null,
        opening_price: d.openingPrice ?? null,
        buying_power: d.buyingPower || DUEL_BUYING_POWER,
        orders_locked:
          d.phase === "live" &&
          d.sprintStartedAt != null &&
          nowMs >= d.sprintStartedAt.getTime() + ORDER_LOCK_SEC * 1000,
        laps: {
          winners: laps.winners,
          your_laps: laps.yourLaps,
          opp_laps: laps.oppLaps,
        },
        snapshot: snap
          ? {
              your_exposure_pct: snap.yourExposurePct,
              opp_exposure_pct: snap.oppExposurePct,
              price: snap.price,
            }
          : null,
        settlement_price: d.settlementPrice ?? null,
        settlement_tick_count: d.settlementTickCount ?? null,
        you: scores ? {
          equity: scores.you.equity, points: scores.you.points,
          return_pct: scores.you.returnPct, exposure_pct: scores.you.exposurePct,
          taps: scores.you.taps, tapped: scores.you.tapped, base_total: scores.you.baseTotal,
          parts: scores.you.parts,
        } : null,
        opp: scores ? {
          equity: scores.opp.equity, points: scores.opp.points,
          return_pct: scores.opp.returnPct,
          // Live rival exposure stays hidden (anti-copy); it is
          // revealed with their trades at the finish.
          exposure_pct: done ? scores.opp.exposurePct : null,
          taps: scores.opp.taps, tapped: scores.opp.tapped, base_total: scores.opp.baseTotal,
          parts: scores.opp.parts,
        } : null,
        ticks: ticks.map((t) => ({
          t: t.createdAt.toISOString(), price: t.price,
          your_equity: t.yourEquity, opp_equity: t.oppEquity,
        })),
        your_trades: trades.filter((t) => t.side === "you").map(mapTrade),
        opp_trades: done ? trades.filter((t) => t.side === "opponent").map(mapTrade) : [],
        // The blip lands the moment the rival trades; what it was
        // (buy/sell, size) stays server-side until the 20s reveal.
        opp_moves: trades
          .filter((t) => t.side === "opponent" && t.kind !== "sealed_open")
          .map((t) => {
            const revealMs = t.createdAt.getTime() + RIVAL_REVEAL_DELAY_SEC * 1000;
            const revealed = done || nowMs >= revealMs;
            return {
              id: t.id,
              kind: revealed ? t.kind : null,
              coins: revealed ? t.coins : null,
              price: t.price,
              created_at: t.createdAt.toISOString(),
              reveal_at: new Date(revealMs).toISOString(),
            };
          }),
      };
    },
  }),

  getDuelReview: defineAction({
    description: "Read-only lap-by-lap review of a finished duel: score and positions at each 30-second lap mark from the stored tick/trade record, each lap's BTC move and points-gap delta (the six deltas sum exactly to the final points gap), best and costliest laps, and the turning-point replay payload. Duels without a stored lap record return has_lap_data false. Moves no coins and starts nothing.",
    request: z.object({ duelId: z.number().int().positive() }),
    response: duelReviewResponse,
    async handler(ctx, args): Promise<DuelReviewResponse> {
      return loadDuelReview(ctx, args.duelId);
    },
  }),

  getGhostRace: defineAction({
    description: "Read-only ghost for Ghost Race practice: your best finished duel with a stored lap record (highest final points), with its real 30-second lap splits from the same record Duel Review shows. Returns ghost null with a plain message when no finished duel has lap data — a ghost is never simulated. Moves no coins and starts nothing.",
    request: z.object({}),
    response: ghostRaceResponse,
    async handler(ctx): Promise<GhostRaceResponse> {
      return loadGhostRace(ctx);
    },
  }),

  getSeriesReview: defineAction({
    description: "Read-only review of a finished best-of-3 series (title series included), opened from any game of the series: series score, each completed game's score and winner, combined lap deltas across the games with stored lap data reconciling exactly to their summed points gap, the series turning point (largest lap swing, by game and lap), and best/costliest laps. Games without lap data are named and excluded from the lap math; an undecided series or a gauntlet round returns ok false. Moves no coins and starts nothing.",
    request: z.object({ duelId: z.number().int().positive() }),
    response: seriesReviewResponse,
    async handler(ctx, args): Promise<SeriesReviewResponse> {
      return loadSeriesReview(ctx, args.duelId);
    },
  }),

  completeDuel: defineAction({
    description: "Manual duel completion is retired: sprint duels settle only on points at the bell, so no result can be entered by hand.",
    request: z.object({
      id: z.number().int().positive(),
      winner: z.enum(["you", "opponent"]),
      yourScore: z.number().min(0).max(100),
      oppScore: z.number().min(0).max(100),
    }),
    response: okResponse,
    async handler() {
      return {
        ok: false,
        message: "Duels settle on points at the bell — manual scores can't be entered. Nothing was changed.",
      };
    },
  }),

  // Settle a sprint duel at the bell (or a legacy duel). POINTS pick
  // the winner — the big shown number. Forfeit only a side that
  // never tapped; void + refund only if neither tapped, a dead
  // points tie laps can't break, or the price feed stalled in the
  // final 10 seconds. The 5-part score is stored for result badges
  // only. Sprint settlement price = average of the real ticks
  // sampled over the final 10 seconds (anti-sniping).
  autoCompleteDuel: defineAction({
    description: "Settle a duel on points: both duel portfolios valued at the average Coinbase price over the final 10 seconds; most points takes the pot (laps break a points tie). Forfeit only if a side never tapped; void if neither tapped or the feed stalled in that window.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      yourScore: z.number().nullable(),
      oppScore: z.number().nullable(),
      winner: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const loaded = await loadDuel(ctx, args.id);
      if (!loaded)
        return { ok: false, message: "Duel not found.", yourScore: null, oppScore: null, winner: null };
      if (loaded.status !== "open" && loaded.status !== "active") {
        return { ok: false, message: `Duel is already ${loaded.status}.`, yourScore: null, oppScore: null, winner: null };
      }

      const settleMoney = async (
        d: DuelRow,
        decision: ReturnType<typeof settleDecision>,
        yourScore: number,
        oppScore: number,
        detail: string,
        opts?: {
          voidReason?: string;
          voidLabel?: string;
          voidMessage?: string;
          settlementPrice?: number | null;
          settlementTickCount?: number | null;
          trailingAtSnapshot?: boolean;
          yourPoints?: number | null;
          oppPoints?: number | null;
        },
      ) => {
        const walletRows = await db.select().from(schema.wallet);
        const w = walletRows[0];
        if (!w) return { ok: false, message: "Wallet not initialized.", yourScore: null, oppScore: null, winner: null };
        const escrowOk = await recordBotEscrow(ctx, d);
        if (!escrowOk && decision.kind !== "void") {
          // The bot's finite stack cannot cover its escrow (drained
          // since the room opened) — void + refund both sides rather
          // than invent the pot.
          decision = { kind: "void", reason: "neither_tapped" };
          opts = {
            ...opts,
            voidReason: "void_bot_stack_short",
            voidLabel: `Duel voided vs ${d.opponent} — its stack couldn't cover the escrow, wager refunded`,
            voidMessage: `Duel void: ${d.opponent} (BOT) couldn't cover the ${d.wager}-coin escrow from its stack, so your wager is refunded in full. ${detail}`,
          };
        }
        const comeback = d.kind === "comeback";
        const titleGame = d.kind === "title";
        const bountyEscrow = d.bountyHolder === "you" ? d.bountyCoins : 0;
        // Prior record (this duel excluded) for Nemesis / Revenge /
        // bank-broken — read before this result lands on it.
        const allBefore = (await db.select().from(schema.duels)).filter((x) => x.id !== d.id);
        const priorVs = vsOpponent(allBefore, d.opponent);
        const priorWins = priorVs.filter((x) => x.winner === "you").length;
        const priorLosses = priorVs.length - priorWins;
        const wasNemesis = rivalryStatus(priorWins, priorLosses) === "nemesis";
        const priorDone = completedDuels(allBefore);
        const lastPrior = priorDone[priorDone.length - 1];
        const revenge =
          lastPrior != null &&
          lastPrior.winner === "opponent" &&
          lastPrior.opponent.trim().toLowerCase() === d.opponent.trim().toLowerCase();
        const dayKey = detroitDayKey(new Date());
        const bankBefore = botBank(allBefore, d.opponent, dayKey);
        let balance = w.balance;
        let mmr = w.mmr;
        let message: string;
        let winner: string | null = null;
        let status: "completed" | "void" = "completed";
        let reason: string;
        let xpBonus = 0;
        const titles: string[] = [];
        let bankBroken = 0;
        // Coins credited to the wallet by this settlement — stamped
        // on the row so result copy states what was actually won
        // (comeback 25 or 0 at the cap; standard pot + bounty paid
        // back/collected; void refund; loss 0).
        let payoutCoins = 0;
        if (decision.kind === "void") {
          status = "void";
          reason = opts?.voidReason ?? (decision.reason === "dead_tie" ? "void_dead_tie" : "void_neither_tapped");
          const refund = d.wager + bountyEscrow;
          balance += refund;
          payoutCoins = refund;
          if (refund > 0) {
            await db.insert(schema.walletTxns).values({
              type: "duel_refund",
              amount: refund,
              label: opts?.voidLabel ?? `Duel voided vs ${d.opponent} — ${decision.reason === "dead_tie" ? "dead tie on points" : "neither side ever tapped"}, wager${bountyEscrow > 0 ? " and bounty escrow" : ""} refunded`,
            });
          }
          await releaseBotEscrow(ctx, d);
          message = opts?.voidMessage ?? (refund <= 0
            ? decision.reason === "dead_tie"
              ? `Dead tie on points — free entry, nothing to refund, and the game replays. ${detail}`
              : `Duel void: neither side ever tapped. Free entry, nothing to refund. ${detail}`
            : decision.reason === "dead_tie"
              ? `Dead tie on points — your ${refund}-coin escrow is refunded and the game replays. ${detail}`
              : `Duel void: neither side ever tapped, so your ${refund}-coin escrow is refunded. ${detail}`);
        } else {
          winner = decision.winner;
          reason = decision.kind === "forfeit"
            ? winner === "you" ? "forfeit_opponent" : "forfeit_you"
            : "points";
          if (comeback) {
            // Free room: win pays 25 (cap enforced at creation and
            // re-checked here), MMR never moves either way.
            if (winner === "you") {
              const paidWins = comebackPaidWinsToday(allBefore, dayKey);
              const pay = paidWins < COMEBACK_MAX_PAID_WINS_PER_DAY ? COMEBACK_WIN_COINS : 0;
              balance += pay;
              payoutCoins = pay;
              if (pay > 0) {
                await db.insert(schema.walletTxns).values({
                  type: "comeback_win",
                  amount: pay,
                  label: `Comeback room win vs ${d.opponent} — ${pay} coins (paid win ${paidWins + 1} of ${COMEBACK_MAX_PAID_WINS_PER_DAY} today)`,
                });
              }
              message = `Comeback win vs ${d.opponent} — ${pay > 0 ? `+${pay} coins` : "today's paid-win cap was already banked, so no coins"}. No MMR change; XP and quests count. ${detail}`;
            } else {
              message = decision.kind === "forfeit"
                ? `Forfeit: you never tapped, so ${d.opponent} (bot rival) takes the Comeback room. Free entry, nothing lost, no MMR change. ${detail}`
                : `${d.opponent} (bot rival) finished with more points and took the Comeback room. Free entry, nothing lost, no MMR change. ${detail}`;
            }
          } else if (winner === "you") {
            const pot = d.wager * 2;
            balance += pot;
            payoutCoins = pot;
            mmr += 25;
            if (pot > 0) {
              await db.insert(schema.walletTxns).values({
                type: "duel_win",
                amount: pot,
                label: decision.kind === "forfeit"
                  ? `Duel win vs ${d.opponent} — forfeit, pot payout`
                  : `Duel win vs ${d.opponent} — sprint pot payout`,
              });
            }
            message = titleGame
              ? `Title game won vs ${d.opponent} (BOT) — free fight, no coins at stake. MMR +25. ${detail}`
              : decision.kind === "forfeit"
                ? `${d.opponent} (bot rival) never tapped and forfeits — you take the ${pot}-coin pot. MMR +25. ${detail}`
                : `Most points wins — you took the ${pot}-coin pot. MMR +25. ${detail}`;
            if (d.bountyHolder === "opponent" && d.bountyCoins > 0) {
              balance += d.bountyCoins;
              payoutCoins += d.bountyCoins;
              await db.insert(schema.walletTxns).values({
                type: "bounty_win",
                amount: d.bountyCoins,
                label: `Bounty collected — beat ${d.opponent} on their win streak (+${d.bountyCoins} coins, separate from the pot)`,
              });
              message += ` Bounty collected: +${d.bountyCoins} coins.`;
            }
            if (bountyEscrow > 0) {
              balance += bountyEscrow;
              payoutCoins += bountyEscrow;
              await db.insert(schema.walletTxns).values({
                type: "bounty_refund",
                amount: bountyEscrow,
                label: `Your streak bounty escrow returned — you defended it vs ${d.opponent} (+${bountyEscrow} coins)`,
              });
              message += ` Your ${bountyEscrow}-coin bounty escrow is back.`;
            }
          } else {
            mmr = Math.max(0, mmr - 15);
            message = titleGame
              ? `Title game lost vs ${d.opponent} (BOT) — free fight, no coins lost. MMR −15. ${detail}`
              : decision.kind === "forfeit"
                ? `Forfeit: you never tapped — no pick above Out, no bet change — so ${d.opponent} takes the pot. MMR −15. ${detail}`
                : `${d.opponent} (bot rival) finished with more points and took the pot. MMR −15. ${detail}`;
            if (bountyEscrow > 0) {
              // Already escrowed at creation — ledger note only, no
              // second debit.
              await db.insert(schema.walletTxns).values({
                type: "bounty_lost",
                amount: 0,
                label: `Bounty paid out — ${d.opponent} beat you on your win streak and collects your ${bountyEscrow}-coin bounty escrow`,
              });
              message += ` ${d.opponent} also collects your ${bountyEscrow}-coin bounty.`;
            }
          }
          if (winner === "you") {
            if (wasNemesis) {
              xpBonus = NEMESIS_XP_BONUS;
              message += ` Nemesis beaten — double XP (+${25 + NEMESIS_XP_BONUS} total for the win).`;
            }
            if (revenge) titles.push("revenge");
            if (opts?.trailingAtSnapshot) titles.push("comeback");
            // Bank broken: this win pushed today's net loss to the
            // 500 cap (creation guarantees it cannot pass it).
            const thisLoss = comeback
              ? COMEBACK_WIN_COINS
              : d.wager + (d.bountyHolder === "opponent" ? d.bountyCoins : 0);
            if (!bankBefore.resting && bankBefore.netLost + thisLoss >= BOT_DAILY_BANK) {
              bankBroken = 1;
              titles.push("bank_breaker");
              message += ` BANK BROKEN — ${d.opponent} has lost its 500 coins for today and rests until tomorrow.`;
            }
            if (titles.length > 0) {
              const names: Record<string, string> = {
                revenge: "Revenge",
                comeback: "Comeback",
                bank_breaker: "Bank Breaker",
              };
              message += ` Title earned: ${titles.map((t) => names[t] ?? t).join(", ")}.`;
            }
          }
        }
        await db.update(schema.wallet).set({ balance, mmr }).where(eq(schema.wallet.id, w.id));
        await db.update(schema.duels).set({
          status,
          winner,
          yourScore,
          oppScore,
          yourPoints: opts?.yourPoints ?? d.yourPoints ?? null,
          oppPoints: opts?.oppPoints ?? d.oppPoints ?? null,
          phase: "done",
          resultReason: reason,
          settlementPrice: opts?.settlementPrice ?? d.settlementPrice ?? null,
          settlementTickCount: opts?.settlementTickCount ?? d.settlementTickCount ?? null,
          xpBonus,
          earnedTitles: titles.join(","),
          bankBroken,
          payoutCoins,
          completedAt: new Date(),
        }).where(eq(schema.duels.id, d.id));
        // Phase 1 bot-stack settlement, exactly once under the
        // bot_stack_settled claim: a bot win credits its escrow back
        // plus your wager (and your bounty escrow, if it collected
        // it); your win leaves the escrow+bounty with you — the stack
        // was already debited at accept, so only the audit row lands.
        // Comeback +25 is house money and never touches the stack.
        if (status === "completed" && d.botEscrowDebited === 1 && d.botStackSettled !== 1) {
          if (winner === "opponent") {
            const credit = d.opponentEscrow + d.wager + bountyEscrow;
            const after = await moveBotStack(
              ctx,
              d.opponent,
              credit,
              "duel_win",
              d.id,
              `${canonicalRivalName(d.opponent)} (BOT) wins the pot — ${credit} coins back into its stack (its ${d.opponentEscrow} escrow + your ${d.wager} wager${bountyEscrow > 0 ? ` + your ${bountyEscrow} bounty` : ""})`,
            );
            if (after != null) message += ` ${canonicalRivalName(d.opponent)} stack: ${after.toLocaleString()}.`;
          } else {
            const after = await moveBotStack(
              ctx,
              d.opponent,
              0,
              "duel_loss",
              d.id,
              `${canonicalRivalName(d.opponent)} (BOT) loses its ${d.opponentEscrow}-coin escrow${(d.botBountyEscrow ?? 0) > 0 ? ` and ${d.botBountyEscrow}-coin bounty` : ""} to you — stack stays debited`,
            );
            if (after != null) message += ` ${canonicalRivalName(d.opponent)} stack: ${after.toLocaleString()}.`;
          }
          await db
            .update(schema.duels)
            .set({ botStackSettled: 1 })
            .where(eq(schema.duels.id, d.id));
          d.botStackSettled = 1;
        }
        if (d.kind === "gauntlet") {
          // Bracket reconciliation (advance / eliminate / champion +
          // exactly-once bonus / void replay) before the crown
          // check, so a champion bonus counts in the crown stack.
          const gauntletNote = await gauntletAfterDuelSettled(ctx, d, status, winner);
          if (gauntletNote) message += ` ${gauntletNote}`;
        }
        if (status === "completed") {
          // Crown check: duel settlement is one of its two triggers.
          const crownNote = await runCrownCheck(ctx, "duel_settle");
          if (crownNote) message += ` ${crownNote}`;
          if (titleGame) {
            const seriesGames = (await db.select().from(schema.duels)).filter(
              (g) => g.seriesId != null && g.seriesId === d.seriesId,
            );
            const titleNote = await settleTitleSeries(ctx, d, seriesGames);
            if (titleNote) message += ` ${titleNote}`;
            else {
              const st = seriesState(seriesGames);
              message += ` Title series: you ${st.yourWins}, ${d.opponent} ${st.oppWins} — run it back for game ${st.nextGameNumber}.`;
            }
          } else if ((d.kind === "standard" || d.kind === "gauntlet") && winner === "you") {
            const { title } = await ensureTitleFoundation(ctx);
            if (title.beltHolderKind === "bot") {
              const allNow = await db.select().from(schema.duels);
              const shot = titleShotProgress(allNow, title.shotResetAfterDuelId, mmr);
              if (shot.qualified) {
                message += ` Title shot earned (${shot.qualifiedVia === "power_ranking" ? "#1 Power Ranking" : `${shot.streak} straight wins vs ${shot.rivalsBeaten} rivals`}) — challenge ${title.beltHolderName} (BOT) for the belt in Battle, free best-of-3.`;
              } else if (shot.streak > 0) {
                message += ` Title shot: ${shot.progress}/3${shot.needsDifferentRival ? " — beat a different rival to qualify" : ""}.`;
              }
            }
          }
        }
        ctx.invalidateQueries();
        return { ok: true, message, yourScore, oppScore, winner };
      };

      // --- Sprint path ---
      if (loaded.phase === "sealed" || loaded.phase === "live" || loaded.phase === "open") {
        if (loaded.phase === "open") {
          return { ok: false, message: "This room hasn't started — the bot rival accepts first, then the secret pick runs.", yourScore: null, oppScore: null, winner: null };
        }
        const ticked = await tickDuel(ctx, loaded);
        const d = ticked.duel;
        if (d.phase === "sealed") {
          return { ok: false, message: "Still in the secret pick — the sprint hasn't started yet.", yourScore: null, oppScore: null, winner: null };
        }
        if (d.sprintEndsAt && Date.now() < d.sprintEndsAt.getTime()) {
          const left = Math.ceil((d.sprintEndsAt.getTime() - Date.now()) / 1000);
          return { ok: false, message: `The sprint is still running — ${left}s to the bell. Duels settle at the bell, never early.`, yourScore: null, oppScore: null, winner: null };
        }
        // Final bell: settlement price is the average of the real
        // ticks sampled over the final 10 seconds — never one
        // snipable last tick, never an invented price. The settling
        // poll's own tick is recorded first (it lands inside the
        // window's small grace) when Coinbase answers.
        if (ticked.price != null) {
          await recordDuelTick(ctx, d, ticked.price, true);
        }
        const { trades, ticks } = await loadDuelTradesTicks(ctx, d.id);
        const endMs = d.sprintEndsAt ? d.sprintEndsAt.getTime() : Date.now();
        const window = assessSettlementWindow(tickPoints(ticks), endMs);
        if (!window.ok) {
          // Give the feed a short grace to deliver the closing ticks
          // (the room polls every second in the final stretch); past
          // that, a thin window is a stall: void + refund both sides.
          if (Date.now() < endMs + 15_000) {
            return { ok: false, message: "Waiting on the closing price ticks to settle at the final-10-second average — nothing moved yet.", yourScore: null, oppScore: null, winner: null };
          }
          const lastTickPrice = ticks.length > 0 ? (ticks[ticks.length - 1]?.price ?? null) : null;
          const scoresAtOpen = sprintScores(d, trades, ticks, lastTickPrice ?? d.openingPrice ?? ticked.price ?? 0);
          return settleMoney(
            d,
            { kind: "void", reason: "neither_tapped" },
            Math.round(scoresAtOpen.you.baseTotal * 10) / 10,
            Math.round(scoresAtOpen.opp.baseTotal * 10) / 10,
            "",
            {
              voidReason: "void_feed_stall",
              voidLabel: `Duel voided vs ${d.opponent} — price feed stalled in the final 10 seconds${d.wager > 0 ? ", wager refunded" : ", free entry"}`,
              voidMessage: d.wager > 0 ? `Duel void: the price feed stalled in the final stretch (${window.reason}), so it can't settle fairly — your ${d.wager}-coin wager is refunded and ${d.opponent}'s escrow is released.` : `Duel void: the price feed stalled in the final stretch (${window.reason}), so it can't settle fairly — free entry, nothing to refund.`,
              settlementPrice: null,
              settlementTickCount: window.tickCount,
              yourPoints: Math.round(scoresAtOpen.you.points * 10) / 10,
              oppPoints: Math.round(scoresAtOpen.opp.points * 10) / 10,
            },
          );
        }
        const price = window.price;
        const scores = sprintScores(d, trades, ticks, price);
        const laps = d.sprintStartedAt
          ? computeLaps(tickPoints(ticks), d.sprintStartedAt.getTime(), endMs)
          : { winners: [], yourLaps: 0, oppLaps: 0 };
        const decision = settleDecision({
          yourTapped: scores.you.tapped,
          oppTapped: scores.opp.tapped,
          yourPoints: scores.you.points,
          oppPoints: scores.opp.points,
          yourLaps: laps.yourLaps,
          oppLaps: laps.oppLaps,
        });
        const yourScore = Math.round((scores.you.baseTotal + (decision.kind !== "void" && decision.winner === "you" ? 1 : 0)) * 10) / 10;
        const oppScore = Math.round((scores.opp.baseTotal + (decision.kind !== "void" && decision.winner === "opponent" ? 1 : 0)) * 10) / 10;
        const fmtPts = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)} pts`;
        const lapNote = laps.yourLaps + laps.oppLaps > 0
          ? ` · laps ${laps.yourLaps}–${laps.oppLaps}`
          : "";
        const detail = `Final points: you ${fmtPts(scores.you.points)}, ${d.opponent} ${fmtPts(scores.opp.points)}${lapNote} · settled at BTC $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })} (average of ${window.tickCount} ticks over the final 10 seconds).`;
        // Comeback title fact: trailing on equity at the 2:30 mark
        // (tick nearest it, same window the snapshot uses).
        let trailingAtSnapshot = false;
        if (d.sprintStartedAt) {
          const markMs = d.sprintStartedAt.getTime() + SNAPSHOT_SEC * 1000;
          let best: DuelTickRow | null = null;
          for (const t of ticks) {
            const dt = Math.abs(t.createdAt.getTime() - markMs);
            if (dt > 8000) continue;
            if (!best || dt < Math.abs(best.createdAt.getTime() - markMs)) best = t;
          }
          trailingAtSnapshot = best != null && best.yourEquity < best.oppEquity - 0.01;
        }
        return settleMoney(d, decision, yourScore, oppScore, detail, {
          settlementPrice: price,
          settlementTickCount: window.tickCount,
          trailingAtSnapshot,
          yourPoints: Math.round(scores.you.points * 10) / 10,
          oppPoints: Math.round(scores.opp.points * 10) / 10,
        });
      }

      // --- Legacy path (duels created before sprint duels) ---
      // Settled on points from the old record under the current
      // rules: never trading at all forfeits; holding settles.
      const [allPositions, allTrades] = await Promise.all([
        db.select().from(schema.positions),
        db.select().from(schema.trades),
      ]);
      const posRows = allPositions.filter((p) => p.symbol.toUpperCase() === "BTC");
      const tradeRows = allTrades.filter(
        (t) => t.symbol.toUpperCase() === "BTC" && t.createdAt.getTime() >= loaded.createdAt.getTime(),
      );
      const cost = posRows.reduce((s, p) => s + p.qty * p.avgCost, 0);
      const value = posRows.reduce((s, p) => s + p.qty * p.currentPrice, 0);
      const returnsPct = cost > 0 ? ((value - cost) / cost) * 100 : 0;
      const winningPos = posRows.filter((p) => p.currentPrice > p.avgCost).length;
      const winRate = posRows.length > 0 ? (winningPos / posRows.length) * 100 : 50;
      const yourTaps = tradeRows.length;
      const pls = posRows.map((p) => (p.avgCost > 0 ? ((p.currentPrice - p.avgCost) / p.avgCost) * 100 : 0));
      const mean = pls.length ? pls.reduce((a, b) => a + b, 0) / pls.length : 0;
      const sd = pls.length > 1 ? Math.sqrt(pls.reduce((s, x) => s + (x - mean) ** 2, 0) / pls.length) : 10;
      const sharpe = sd > 0 ? clampN(mean / sd, -1, 3) : 0;
      const seed = botSeed(loaded.id, loaded.opponent);
      const oppReturns = Math.round((seededRnd(seed, 1) * 44 - 14) * 10) / 10;
      const oppSharpe = Math.round((seededRnd(seed, 2) * 2.6 - 0.4) * 10) / 10;
      const oppWinRate = Math.round(35 + seededRnd(seed, 3) * 45);
      const oppTaps = 3 + Math.floor(seededRnd(seed, 4) * 10);
      const baseYou = scoreParts({
        points: pointsFromReturnPct(returnsPct),
        riskRaw: clampN(((sharpe + 1) / 4) * 100, 0, 100),
        consistencyRaw: winRate,
        taps: yourTaps,
        winner: false,
      }).total;
      const baseOpp = scoreParts({
        points: pointsFromReturnPct(oppReturns),
        riskRaw: clampN(((oppSharpe + 1) / 4) * 100, 0, 100),
        consistencyRaw: oppWinRate,
        taps: oppTaps,
        winner: false,
      }).total;
      const decision = settleDecision({
        yourTapped: yourTaps > 0,
        oppTapped: true,
        yourPoints: pointsFromReturnPct(returnsPct),
        oppPoints: pointsFromReturnPct(oppReturns),
      });
      const yourScore = Math.round((baseYou + (decision.kind !== "void" && decision.winner === "you" ? 1 : 0)) * 10) / 10;
      const oppScore = Math.round((baseOpp + (decision.kind !== "void" && decision.winner === "opponent" ? 1 : 0)) * 10) / 10;
      return settleMoney(
        loaded,
        decision,
        yourScore,
        oppScore,
        `Final points: you ${pointsFromReturnPct(returnsPct).toFixed(1)}, ${loaded.opponent} ${pointsFromReturnPct(oppReturns).toFixed(1)}.`,
        {
          yourPoints: Math.round(pointsFromReturnPct(returnsPct) * 10) / 10,
          oppPoints: Math.round(pointsFromReturnPct(oppReturns) * 10) / 10,
        },
      );
    },
  }),

  voidDuel: defineAction({
    description: "Cancel an open (not yet accepted) duel room and refund the wager. A live sprint can never be voided by hand — it settles at the bell.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const d = await loadDuel(ctx, args.id);
      if (!d) return { ok: false, message: "Duel not found." };
      if (d.status !== "open") {
        return {
          ok: false,
          message: d.status === "active"
            ? "A live duel can't be voided — it settles on points at the bell. Leaving doesn't forfeit; never tapping does. Nothing was changed."
            : `Duel is already ${d.status}.`,
        };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      const refund = d.wager + (d.bountyHolder === "you" ? d.bountyCoins : 0);
      await db
        .update(schema.wallet)
        .set({ balance: w.balance + refund })
        .where(eq(schema.wallet.id, w.id));
      if (refund > 0) {
        await db.insert(schema.walletTxns).values({
          type: "duel_refund",
          amount: refund,
          label: `Duel room cancelled vs ${d.opponent} — wager${d.bountyHolder === "you" && d.bountyCoins > 0 ? " and bounty escrow" : ""} refunded`,
        });
      }
      await releaseBotEscrow(ctx, d);
      await db
        .update(schema.duels)
        .set({ status: "void", phase: "done", resultReason: "cancelled", payoutCoins: refund, completedAt: new Date() })
        .where(eq(schema.duels.id, d.id));
      ctx.invalidateQueries();
      return { ok: true, message: refund > 0 ? "Room cancelled — wager refunded." : "Room cancelled — free entry, nothing to refund." };
    },
  }),


  // Coached first duel (duel clarity D6): the one-time 90-second
  // free practice duel stakes nothing, so it runs client-side on
  // live Coinbase prices; the server only persists whether coaching
  // is still offered. Skip and completion both end it forever, and
  // neither can be undone or re-armed by any action.
  skipCoachDuel: defineAction({
    description: "Skip the one-time coached practice duel forever (it will never be offered again).",
    request: z.object({}),
    response: okResponse,
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.playerProfile);
      if (rows.length === 0) {
        await db.insert(schema.playerProfile).values({ id: 1, coachDuelState: "skipped" });
      } else if (rows[0]?.coachDuelState === "pending") {
        await db
          .update(schema.playerProfile)
          .set({ coachDuelState: "skipped", updatedAt: new Date() })
          .where(eq(schema.playerProfile.id, 1));
      }
      ctx.invalidateQueries();
      return { ok: true, message: "Coaching skipped — the practice duel won't be offered again." };
    },
  }),

  completeCoachDuel: defineAction({
    description: "Mark the one-time coached practice duel completed (played to the bell); coaching ends forever. No coins, rating, or record changes — practice stakes nothing.",
    request: z.object({}),
    response: okResponse,
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.playerProfile);
      if (rows.length === 0) {
        await db.insert(schema.playerProfile).values({ id: 1, coachDuelState: "done" });
      } else if (rows[0]?.coachDuelState === "pending") {
        await db
          .update(schema.playerProfile)
          .set({ coachDuelState: "done", updatedAt: new Date() })
          .where(eq(schema.playerProfile.id, 1));
      }
      ctx.invalidateQueries();
      return { ok: true, message: "Practice duel complete — coaching done. Real rooms are open." };
    },
  }),

  addSignal: defineAction({
    description: "Post a BTC/USD signal to the signal board.",
    request: z.object({
      symbol: z.string().min(1).max(12),
      signal: z.enum(["STRONG BUY", "BUY", "HOLD", "SELL", "STRONG SELL"]),
      confidence: z.number().int().min(0).max(100),
      note: z.string().max(200).default(""),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const symbol = normalizeTradableSymbol(args.symbol);
      if (!symbol) return { ok: false, message: BTC_ONLY_MESSAGE };
      await db.insert(schema.signals).values({
        symbol,
        signal: args.signal,
        confidence: args.confidence,
        note: args.note,
        source: "user",
      });
      ctx.invalidateQueries();
      return { ok: true, message: "Signal added." };
    },
  }),

  deleteSignal: defineAction({
    description: "Remove a signal from the signal board.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.signals).where(eq(schema.signals.id, args.id));
      ctx.invalidateQueries();
      return { ok: true, message: "Signal removed." };
    },
  }),

  toggleMilestone: defineAction({
    description: "Set the user's own done checkbox on a build-plan milestone.",
    request: z.object({
      id: z.number().int().positive(),
      done: z.boolean(),
    }),
    response: okResponse,
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, message: OWNER_ONLY_MESSAGE };
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.milestones)
        .set({ done: args.done ? 1 : 0 })
        .where(eq(schema.milestones.id, args.id));
      ctx.invalidateQueries();
      return { ok: true, message: "Milestone updated." };
    },
  }),

  // Today's daily quests + the streak, all derived server-side from
  // the real trades / duels / claims record. Reading the quest state
  // can record the week's free streak freeze the first time a single
  // missed day is seen (that is the freeze applying, exactly once) —
  // it never moves coins and never touches trades or duels.
  getQuestState: defineAction({
    description: "Load today's three daily quests (with the day's free swap applied) and this Mon–Sun weekly quest, live progress from the real trade/duel record, plus the play streak and its freeze status.",
    request: z.object({}),
    response: questStateResponse,
    async handler(ctx): Promise<QuestStateResponse> {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      const { board, rerollUsed } = await effectiveQuestBoard(ctx, todayKey);
      const weekStart = weekStartKey(todayKey);
      const weeklyDef = weeklyQuestForWeek(weekStart);
      const [allTrades, allDuels, claims, allClaims, weeklyClaims] =
        await Promise.all([
          db.select().from(schema.trades),
          db.select().from(schema.duels),
          db
            .select()
            .from(schema.questClaims)
            .where(eq(schema.questClaims.questDate, todayKey)),
          db.select().from(schema.questClaims),
          db
            .select()
            .from(schema.weeklyQuestClaims)
            .where(eq(schema.weeklyQuestClaims.weekStart, weekStart)),
        ]);
      const weeklyProgress = weeklyQuestProgress(
        weeklyDef,
        weekStart,
        allTrades,
        allDuels,
        allClaims,
      );
      const todayTrades = allTrades.filter(
        (t) => detroitDayKey(t.createdAt) === todayKey,
      );
      const todayCreated = allDuels.filter(
        (d) => detroitDayKey(d.createdAt) === todayKey,
      );
      const todayCompleted = allDuels.filter(
        (d) =>
          d.status === "completed" &&
          d.completedAt != null &&
          detroitDayKey(d.completedAt) === todayKey,
      );
      const claimedKeys = new Set(claims.map((c) => c.questKey));
      const streak = await computeStreak(ctx, true);
      return {
        ok: true,
        date: todayKey,
        quests: board.map((q) => {
          const progress = questProgress(
            q.key,
            todayTrades,
            todayCreated,
            todayCompleted,
          );
          return {
            key: q.key,
            title: q.title,
            target: q.target,
            progress,
            reward: q.reward,
            complete: progress >= q.target,
            claimed: claimedKeys.has(q.key),
          };
        }),
        reroll_used: rerollUsed,
        weekly: {
          key: weeklyDef.key,
          title: weeklyDef.title,
          target: weeklyDef.target,
          progress: weeklyProgress,
          reward: weeklyDef.reward,
          complete: weeklyProgress >= weeklyDef.target,
          claimed: weeklyClaims.length > 0,
          week_start: weekStart,
          week_end: addDaysKey(weekStart, 6),
        },
        streak: {
          days: streak.days,
          played_today: streak.playedToday,
          at_risk: streak.atRisk,
          at_risk_days: streak.atRiskDays,
          freeze_used_this_week: streak.freezeUsedThisWeek,
          buyback_cost: streak.buybackCost,
          milestone: streak.milestone,
          perfect_streak: streak.perfectStreak,
        },
      };
    },
  }),

  // The streak calendar behind the Home flame: current Detroit
  // month cells, current vs best streak, and the 12-week activity
  // heat strip, all derived read-only from the real record. This
  // read writes nothing — no coins move and no freeze is consumed
  // or recorded by opening or tapping the calendar.
  getStreakCalendar: defineAction({
    description: "Load the streak calendar: the current Detroit month's played/frozen/missed/today cells, current and best streak, a 12-week activity heat strip, and each day's one-line detail — all derived read-only from the real trade, duel, freeze, ledger, quest, quiz, and Daily Pick record.",
    request: z.object({}),
    response: streakCalendarResponse,
    async handler(ctx): Promise<StreakCalendarResponse> {
      return buildStreakCalendar(ctx);
    },
  }),

  // Pay a completed quest's coin reward into the wallet. The server
  // re-derives everything: the quest must be on today's board, its
  // progress (recounted from today's real trades/duels) must meet
  // the target, and no claim row may exist for it today — the
  // quest_claims unique index backs that up at the storage layer,
  // so a reward can never be paid twice.
  claimQuestReward: defineAction({
    description: "Claim a completed daily quest's coin reward, paid into the wallet through the ledger (once per quest per day, server-verified).",
    request: z.object({ questKey: z.string().min(1).max(40) }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      const { board } = await effectiveQuestBoard(ctx, todayKey);
      const def = board.find((q) => q.key === args.questKey);
      if (!def) {
        return { ok: false, message: "That quest isn't on today's board." };
      }
      const existing = await db
        .select()
        .from(schema.questClaims)
        .where(eq(schema.questClaims.questDate, todayKey));
      if (existing.some((c) => c.questKey === def.key)) {
        return {
          ok: false,
          message: "Already claimed — quest rewards pay out once a day.",
        };
      }
      const [allTrades, allDuels] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duels),
      ]);
      const progress = questProgress(
        def.key,
        allTrades.filter((t) => detroitDayKey(t.createdAt) === todayKey),
        allDuels.filter((d) => detroitDayKey(d.createdAt) === todayKey),
        allDuels.filter(
          (d) =>
            d.status === "completed" &&
            d.completedAt != null &&
            detroitDayKey(d.completedAt) === todayKey,
        ),
      );
      if (progress < def.target) {
        return {
          ok: false,
          message: `Not there yet — ${Math.min(progress, def.target)} of ${def.target} on "${def.title}". Progress comes straight from your trades and duels.`,
        };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      await db
        .update(schema.wallet)
        .set({ balance: w.balance + def.reward })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "quest_reward",
        amount: def.reward,
        label: `Daily quest reward — ${def.title}`,
      });
      await db.insert(schema.questClaims).values({
        questDate: todayKey,
        questKey: def.key,
        reward: def.reward,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Quest complete — +${def.reward} coins for "${def.title}".`,
      };
    },
  }),

  // Swap one unstarted daily quest for a different quest of the same
  // reward tier — one free reroll per Detroit day. The server
  // re-derives everything: the quest must be on today's effective
  // board, unclaimed, and at zero progress (started, completed, and
  // claimed quests cannot swap), and no reroll row may exist for
  // today — the quest_rerolls unique index backs that up at the
  // storage layer. The replacement is a different quest worth the
  // same coins, never a duplicate of the other two board quests,
  // and itself at zero progress today, so the swap never hands out
  // a quest already done. A swap moves no coins and writes no
  // ledger row; refusals never consume the day's reroll.
  swapQuest: defineAction({
    description: "Swap one unstarted daily quest for a different quest of the same reward tier — one free reroll per Detroit day, server-enforced, no coins move.",
    request: z.object({ questKey: z.string().min(1).max(40) }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      const { board, rerollUsed } = await effectiveQuestBoard(ctx, todayKey);
      const def = board.find((q) => q.key === args.questKey);
      if (!def) {
        return { ok: false, message: "That quest isn't on today's board." };
      }
      const [allTrades, allDuels, claims] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duels),
        db
          .select()
          .from(schema.questClaims)
          .where(eq(schema.questClaims.questDate, todayKey)),
      ]);
      if (claims.some((c) => c.questKey === def.key)) {
        return {
          ok: false,
          message: `"${def.title}" is already claimed — claimed quests can't swap.`,
        };
      }
      const todayTrades = allTrades.filter(
        (t) => detroitDayKey(t.createdAt) === todayKey,
      );
      const todayCreated = allDuels.filter(
        (d) => detroitDayKey(d.createdAt) === todayKey,
      );
      const todayCompleted = allDuels.filter(
        (d) =>
          d.status === "completed" &&
          d.completedAt != null &&
          detroitDayKey(d.completedAt) === todayKey,
      );
      const progress = questProgress(
        def.key,
        todayTrades,
        todayCreated,
        todayCompleted,
      );
      if (progress > 0) {
        return {
          ok: false,
          message:
            progress >= def.target
              ? `"${def.title}" is already complete — completed quests can't swap. Claim the reward instead.`
              : `"${def.title}" is already started (${Math.min(progress, def.target)} of ${def.target}) — only unstarted quests can swap.`,
        };
      }
      if (rerollUsed) {
        return {
          ok: false,
          message:
            "Today's free swap is already used — one swap per day, and a fresh one lands at midnight, Detroit time.",
        };
      }
      const boardKeys = new Set(board.map((q) => q.key));
      const candidates = ALL_QUEST_DEFS.filter(
        (q) =>
          q.reward === def.reward &&
          !boardKeys.has(q.key) &&
          questProgress(q.key, todayTrades, todayCreated, todayCompleted) ===
            0,
      );
      if (candidates.length === 0) {
        return {
          ok: false,
          message: `No fresh ${def.reward}-coin quest to swap into today — your free swap is still yours for another quest.`,
        };
      }
      // Deterministic pick from the day + swapped quest, so the
      // replacement is stable and never client-chosen.
      const dayNum = Math.floor(
        Date.parse(`${todayKey}T00:00:00Z`) / 86400000,
      );
      let seed = (dayNum ^ 0x85ebca6b) >>> 0;
      for (const ch of def.key) {
        seed = ((seed * 31) ^ ch.charCodeAt(0)) >>> 0;
      }
      const replacement =
        candidates[seed % candidates.length] ?? candidates[0]!;
      await db.insert(schema.questRerolls).values({
        questDate: todayKey,
        fromKey: def.key,
        toKey: replacement.key,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Swapped — "${def.title}" is out, "${replacement.title}" is in, same ${def.reward} coins. No coins moved.`,
      };
    },
  }),

  // Claim this Mon–Sun weekly quest's coin reward. The server
  // re-derives the week's quest and recounts in-window progress
  // from the real record; the claim row is written first (its
  // unique index makes a second claim for the week impossible),
  // then the reward pays through the wallet ledger exactly once.
  // Past weeks are never claimable — an unclaimed week expires.
  claimWeeklyQuest: defineAction({
    description: "Claim this Mon–Sun weekly quest's coin reward, paid into the wallet through the ledger (once per week, server-verified from the in-window record).",
    request: z.object({}),
    response: okResponse,
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      const weekStart = weekStartKey(todayKey);
      const def = weeklyQuestForWeek(weekStart);
      const existing = await db
        .select()
        .from(schema.weeklyQuestClaims)
        .where(eq(schema.weeklyQuestClaims.weekStart, weekStart));
      if (existing.length > 0) {
        return {
          ok: false,
          message: "Already claimed — the weekly quest pays out once a week.",
        };
      }
      const [allTrades, allDuels, allClaims] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duels),
        db.select().from(schema.questClaims),
      ]);
      const progress = weeklyQuestProgress(
        def,
        weekStart,
        allTrades,
        allDuels,
        allClaims,
      );
      if (progress < def.target) {
        return {
          ok: false,
          message: `Not there yet — ${Math.min(progress, def.target)} of ${def.target} on "${def.title}". Only this week's record counts.`,
        };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      await db.insert(schema.weeklyQuestClaims).values({
        weekStart,
        questKey: def.key,
        reward: def.reward,
      });
      await db
        .update(schema.wallet)
        .set({ balance: w.balance + def.reward })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "weekly_quest_reward",
        amount: def.reward,
        label: `Weekly quest reward — ${def.title}`,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Weekly quest complete — +${def.reward} coins for "${def.title}".`,
      };
    },
  }),

  // Buy back a streak freeze for a missed day the week's free freeze
  // no longer covers. The server re-runs the streak computation: a
  // buyback exists only when exactly one day was missed at the head
  // of the streak and that week's free freeze is already spent. The
  // cost leaves the wallet through the ledger like any other spend.
  buyStreakFreeze: defineAction({
    description: "Buy back a streak freeze with coins for a missed day the week's free freeze no longer covers, saving the current streak.",
    request: z.object({}),
    response: okResponse,
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const streak = await computeStreak(ctx, false);
      if (!streak.atRisk || streak.gapDay == null || streak.buybackCost == null) {
        return {
          ok: false,
          message:
            "There's no streak to buy back right now — either the week's free freeze already covers the miss, or the streak has already reset.",
        };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      if (w.balance < streak.buybackCost) {
        return {
          ok: false,
          message: `A streak freeze costs ${streak.buybackCost} coins but only ${w.balance} free coins are in your wallet.`,
        };
      }
      await db
        .update(schema.wallet)
        .set({ balance: w.balance - streak.buybackCost })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "streak_freeze",
        amount: -streak.buybackCost,
        label: `Streak freeze bought back — saved your streak for the missed day (${streak.gapDay})`,
      });
      await db.insert(schema.streakSaves).values({
        dayKey: streak.gapDay,
        kind: "bought",
        cost: streak.buybackCost,
      });
      ctx.invalidateQueries();
      const after = await computeStreak(ctx, false);
      return {
        ok: true,
        message: `Streak freeze bought — your streak is saved at ${after.days} days.`,
      };
    },
  }),

  // ---------- Pattern Hunter — daily chart quiz (Home) ----------
  // A daily chart-reading quiz: three rounds, each a real historical
  // BTC/USD chart snippet built from real Coinbase hourly candles
  // with the right edge cut off. The player calls what happened next
  // (Up / Down / Sideways) or names the pattern. Everything about a
  // round — the cut point, the question, the correct answer, the
  // actual outcome, and the indicator line — is derived server-side
  // from the real candles at generation time and stored in
  // pattern_hunter_plays, so the answer can never be re-rolled and
  // the client never decides correctness or money. Rewards pay only
  // through the wallet ledger (type "pattern_hunter"): 5 coins per
  // correct read, and a perfect day pays 25 total (3 × 5 + a 10-coin
  // perfect-day bonus on the final round). Wrong answers cost
  // nothing. One play per Detroit day: once all three rounds are
  // answered the day is locked, and a stored round can be answered
  // at most once.

  getPatternState: defineAction({
    description: "Load today's Pattern Hunter quiz: three rounds built from real historical Coinbase BTC candles (generating and storing today's rounds on first load), with answers locked in and the day's score once played.",
    request: z.object({
      // The sheet asks for the reveal candles of answered rounds;
      // the Home row's status read doesn't need them.
      includeReveal: z.boolean().optional(),
    }),
    response: patternStateResponse,
    async handler(ctx, args): Promise<PatternStateResponse> {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      let rows = await loadPatternRows(ctx, todayKey);
      if (rows.length === 0) {
        const profileRows = await db.select().from(schema.playerProfile);
        const settings = profileRows[0]
          ? parseIndicatorSettings(profileRows[0].indicatorSettings)
          : DEFAULT_INDICATOR_SETTINGS;
        const gens = await generatePatternRounds(todayKey, settings);
        if (!gens) {
          return {
            ok: false,
            message:
              "Couldn't reach Coinbase for today's charts — Pattern Hunter will be back when the candle feed is.",
            date: todayKey,
            locked: false,
            correct_count: 0,
            coins_earned: 0,
            rounds: [],
          };
        }
        try {
          for (const [i, g] of gens.entries()) {
            await db.insert(schema.patternHunterPlays).values({
              dayKey: todayKey,
              roundIndex: i,
              cutTs: g.cutTs,
              kind: g.kind,
              question: g.question,
              choices: JSON.stringify(g.choices),
              correctChoice: g.correctChoice,
              indicatorLine: g.indicatorLine,
              outcomePct: g.outcomePct,
            });
          }
        } catch {
          // A parallel first load already stored today's rounds —
          // the (day, round) unique index kept the day singular.
        }
        rows = await loadPatternRows(ctx, todayKey);
      }
      const rounds: PatternStateResponse["rounds"] = [];
      for (const row of rows) {
        const candles = await fetchPatternWindow(row.cutTs);
        const answered = row.chosen != null;
        rounds.push({
          round_index: row.roundIndex,
          kind: row.kind,
          question: row.question,
          choices: parsePatternChoices(row.choices),
          snippet: candles ? snippetOf(candles, row.cutTs) : [],
          answered,
          chosen: row.chosen,
          correct: row.correct == null ? null : row.correct === 1,
          reward: row.reward,
          reveal: answered
            ? {
                next:
                  args.includeReveal === true && candles
                    ? nextOf(candles, row.cutTs)
                    : [],
                correct_choice: row.correctChoice,
                outcome_pct: row.outcomePct,
                indicator_line: row.indicatorLine,
              }
            : null,
        });
      }
      return {
        ok: true,
        message: "Today's Pattern Hunter quiz.",
        date: todayKey,
        locked: rows.length === 3 && rows.every((r) => r.chosen != null),
        correct_count: rows.filter((r) => r.correct === 1).length,
        coins_earned: rows.reduce((s, r) => s + r.reward, 0),
        rounds,
      };
    },
  }),

  // Answer one round of today's quiz. The server owns the truth:
  // the stored round's correct choice decides, the reward is
  // computed here and paid through the ledger, and an answered round
  // can never be answered again — so replaying the day farms
  // nothing. The reveal (the real candles after the cut, the actual
  // outcome, and the indicator line computed at generation from the
  // player's own indicator settings) comes back with the answer.
  answerPatternRound: defineAction({
    description: "Answer one round of today's Pattern Hunter quiz. Correct reads pay 5 coins through the wallet ledger (25 total for a perfect day); wrong reads cost nothing; each round answers once.",
    request: z.object({
      roundIndex: z.number().int().min(0).max(2),
      choice: z.string().min(1).max(60),
    }),
    response: patternAnswerResponse,
    async handler(ctx, args): Promise<PatternAnswerResponse> {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      const rows = await loadPatternRows(ctx, todayKey);
      const row = rows.find((r) => r.roundIndex === args.roundIndex);
      const base: PatternAnswerResponse = {
        ok: false,
        message: "",
        correct: null,
        reward: 0,
        correct_choice: null,
        outcome_pct: null,
        indicator_line: null,
        next: [],
        day_complete: rows.length === 3 && rows.every((r) => r.chosen != null),
        correct_count: rows.filter((r) => r.correct === 1).length,
        coins_earned: rows.reduce((s, r) => s + r.reward, 0),
        perfect_bonus: 0,
      };
      if (!row) {
        return {
          ...base,
          message:
            "That round isn't on today's board — open Pattern Hunter to load today's quiz first.",
        };
      }
      const candles = await fetchPatternWindow(row.cutTs);
      const revealFields = {
        correct_choice: row.correctChoice,
        outcome_pct: row.outcomePct,
        indicator_line: row.indicatorLine,
        next: candles ? nextOf(candles, row.cutTs) : [],
      };
      if (row.chosen != null) {
        return {
          ...base,
          ...revealFields,
          correct: row.correct === 1,
          reward: row.reward,
          message:
            "Already answered — each round pays once, and today's quiz can't be replayed.",
        };
      }
      if (!parsePatternChoices(row.choices).includes(args.choice)) {
        return {
          ...base,
          message: "That isn't one of this round's choices.",
        };
      }
      const correct = args.choice === row.correctChoice;
      const others = rows.filter((r) => r.roundIndex !== args.roundIndex);
      const isLastAnswer = others.every((r) => r.chosen != null);
      const perfectBonus =
        isLastAnswer && correct && others.every((r) => r.correct === 1)
          ? PATTERN_PERFECT_BONUS
          : 0;
      const reward =
        (correct ? PATTERN_CORRECT_COINS : 0) + perfectBonus;
      await db
        .update(schema.patternHunterPlays)
        .set({
          chosen: args.choice,
          correct: correct ? 1 : 0,
          reward,
          answeredAt: new Date(),
        })
        .where(eq(schema.patternHunterPlays.id, row.id));
      if (reward > 0) {
        const walletRows = await db.select().from(schema.wallet);
        const w = walletRows[0];
        if (w) {
          await db
            .update(schema.wallet)
            .set({ balance: w.balance + reward })
            .where(eq(schema.wallet.id, w.id));
          await db.insert(schema.walletTxns).values({
            type: "pattern_hunter",
            amount: reward,
            label:
              perfectBonus > 0
                ? `Pattern Hunter — round ${args.roundIndex + 1} correct, plus the perfect-day bonus`
                : `Pattern Hunter — round ${args.roundIndex + 1} correct`,
          });
        }
      }
      ctx.invalidateQueries();
      return {
        ...base,
        ...revealFields,
        ok: true,
        correct,
        reward,
        perfect_bonus: perfectBonus,
        day_complete: isLastAnswer,
        correct_count:
          others.filter((r) => r.correct === 1).length + (correct ? 1 : 0),
        coins_earned: others.reduce((s, r) => s + r.reward, 0) + reward,
        message: correct
          ? perfectBonus > 0
            ? `Perfect day — 3 for 3. This round pays ${reward} coins with the perfect-day bonus.`
            : `Correct read — +${reward} coins.`
          : "Not this time — wrong answers cost nothing.",
      };
    },
  }),

  // Pattern Hunter Archive: the last 14 past Detroit days, each
  // with its real stored result or an honest not-played label.
  // Read-only — listing the archive deals nothing and stores
  // nothing.
  getPatternArchive: defineAction({
    description: "List the Pattern Hunter archive: the last 14 past Detroit days with each day's stored result (answered/correct/coins) or an honest not-played label. Read-only practice — nothing is dealt, stored, or paid.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      days: z.array(
        z.object({
          day_key: z.string(),
          dealt: z.boolean(),
          answered_count: z.number(),
          correct_count: z.number(),
          coins_earned: z.number(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      const rows = await db.select().from(schema.patternHunterPlays);
      const days = Array.from({ length: PATTERN_ARCHIVE_DAYS }, (_, i) => {
        const dayKey = addDaysKey(todayKey, -(i + 1));
        const dayRows = rows.filter((r) => r.dayKey === dayKey);
        return {
          day_key: dayKey,
          dealt: dayRows.length === 3,
          answered_count: dayRows.filter((r) => r.chosen != null).length,
          correct_count: dayRows.filter((r) => r.correct === 1).length,
          coins_earned: dayRows.reduce((sum, r) => sum + r.reward, 0),
        };
      });
      return {
        ok: true,
        message: "Pattern Hunter archive — practice only, no coins or XP.",
        days,
      };
    },
  }),

  // One archive day's three rounds, snippets only: the future
  // candles and the correct choices stay server-side until the
  // practice answer, exactly like the live quiz.
  getPatternArchiveDay: defineAction({
    description: "Load one past Detroit day's Pattern Hunter rounds for practice replay (snippets and choices only — future candles and answers are withheld until you answer). Practice only: no coins, XP, or record changes.",
    request: z.object({ dayKey: z.string().min(10).max(10) }),
    response: patternArchiveDayResponse,
    async handler(ctx, args): Promise<PatternArchiveDayResponse> {
      const invalid = archiveDayValid(args.dayKey);
      if (invalid) {
        return { ok: false, message: invalid, day_key: args.dayKey, dealt: false, played: false, rounds: [] };
      }
      const day = await loadArchiveDay(ctx, args.dayKey);
      if (!day) {
        return {
          ok: false,
          message: "Couldn't reach Coinbase for that day's charts — nothing was guessed. Try again in a moment.",
          day_key: args.dayKey,
          dealt: false,
          played: false,
          rounds: [],
        };
      }
      const rounds: PatternArchiveDayResponse["rounds"] = [];
      for (const [i, r] of day.rounds.entries()) {
        const candles = await fetchPatternWindow(r.cutTs);
        rounds.push({
          round_index: i,
          kind: r.kind,
          question: r.question,
          choices: r.choices,
          snippet: candles ? snippetOf(candles, r.cutTs) : [],
        });
      }
      return {
        ok: true,
        message: day.dealt
          ? "Archive day loaded from your stored record — practice only."
          : "You didn't play this day — dealt now from that day's seed for practice only.",
        day_key: args.dayKey,
        dealt: day.dealt,
        played: day.rounds.some((r) => r.originalChosen != null),
        rounds,
      };
    },
  }),

  // Answer one archive round. Pure practice: this writes NOTHING
  // — no wallet, ledger, XP, streak, quest, or season path reads
  // it — and returns the real following candles plus the player's
  // original answer that day when one is on record.
  answerPatternArchiveRound: defineAction({
    description: "Answer one Pattern Hunter archive round for practice: returns the real following Coinbase candles, the correct choice, and your original answer that day if you played it. Pays no coins and no XP and writes nothing to your record.",
    request: z.object({
      dayKey: z.string().min(10).max(10),
      roundIndex: z.number().int().min(0).max(2),
      choice: z.string().min(1).max(60),
    }),
    response: patternArchiveAnswerResponse,
    async handler(ctx, args): Promise<PatternArchiveAnswerResponse> {
      const base: PatternArchiveAnswerResponse = {
        ok: false,
        message: "",
        correct: null,
        correct_choice: null,
        outcome_pct: null,
        indicator_line: null,
        next: [],
        original_chosen: null,
        original_correct: null,
        dealt: false,
      };
      const invalid = archiveDayValid(args.dayKey);
      if (invalid) return { ...base, message: invalid };
      const day = await loadArchiveDay(ctx, args.dayKey);
      if (!day) {
        return {
          ...base,
          message: "Couldn't reach Coinbase for that day's charts — nothing was guessed. Try again in a moment.",
        };
      }
      const round = day.rounds[args.roundIndex];
      if (!round) return { ...base, dealt: day.dealt, message: "That round isn't in this archive day." };
      if (!round.choices.includes(args.choice)) {
        return { ...base, dealt: day.dealt, message: "That isn't one of this round's choices." };
      }
      const candles = await fetchPatternWindow(round.cutTs);
      const correct = args.choice === round.correctChoice;
      return {
        ok: true,
        message: correct
          ? "Correct read — practice only, no coins or XP."
          : "Not this time — practice only, nothing lost.",
        correct,
        correct_choice: round.correctChoice,
        outcome_pct: round.outcomePct,
        indicator_line: round.indicatorLine,
        next: candles ? nextOf(candles, round.cutTs) : [],
        original_chosen: round.originalChosen,
        original_correct: round.originalCorrect,
        dealt: day.dealt,
      };
    },
  }),

  // Pattern Library: all eleven Radar patterns with a real recent
  // example, the forward-4h up/down/sideways split over the last
  // 720 closed Coinbase hourly candles, and the player's Pattern
  // Hunter hit rate per pattern. Read-only — nothing stored, no
  // coins move, no round is generated or settled by opening it.
  getPatternLibrary: defineAction({
    description: "Load the Pattern Library: every pattern Pattern Radar detects, each with a plain-words definition, a real recent Coinbase hourly example, its forward-4-hour up/down/sideways counts over the last 720 closed hourly candles, and the player's Pattern Hunter hit rate for that pattern. Read-only — nothing stored, no coins move.",
    request: z.object({}),
    response: patternLibraryResponse,
    async handler(ctx): Promise<PatternLibraryResponse> {
      const empty: PatternLibraryResponse = {
        ok: false,
        message:
          "Couldn't reach Coinbase for the hourly candles behind the library — no counts are shown rather than invented ones. Try again in a moment.",
        sample_hours: LIB_SAMPLE_HOURS,
        sample_start_t: null,
        sample_end_t: null,
        search_hours: 0,
        forward_hours: LIB_FORWARD_HOURS,
        threshold_pct: LIB_THRESHOLD_PCT,
        hunter_answered: 0,
        hunter_checked: 0,
        hunter_unread: 0,
        patterns: [],
      };
      const search = await fetchClosedHourly(LIB_SEARCH_HOURS);
      if (!search) return empty;
      const sample = search.slice(-LIB_SAMPLE_HOURS);
      const sampleHits = scanRadarPatterns(sample);
      const searchHits = scanRadarPatterns(search);

      // The player's answered Hunter rounds, attributed by the
      // pattern(s) sitting at each snippet's cut. Fetched in
      // small parallel batches; a snippet that can't be re-read
      // counts as unread, never as a hit or a miss.
      const db = ctx.db<typeof schema>();
      const hunterRows = await db.select().from(schema.patternHunterPlays);
      const answered = hunterRows.filter((r) => r.chosen != null);
      const hunterTally = new Map<string, { answered: number; correct: number }>();
      let hunterChecked = 0;
      let hunterUnread = 0;
      for (let i = 0; i < answered.length; i += 6) {
        const batch = answered.slice(i, i + 6);
        const windows = await Promise.all(
          batch.map((r) => fetchPatternWindow(r.cutTs)),
        );
        batch.forEach((row, j) => {
          const candles = windows[j];
          const snippet = candles ? snippetOf(candles, row.cutTs) : [];
          if (snippet.length < PATTERN_SNIPPET_HOURS) {
            hunterUnread++;
            return;
          }
          hunterChecked++;
          const atCut = scanRadarPatterns(snippet).filter(
            (h) => h.end === snippet.length - 1,
          );
          for (const hit of atCut) {
            const tally = hunterTally.get(hit.kind) ?? {
              answered: 0,
              correct: 0,
            };
            tally.answered++;
            if (row.correct === 1) tally.correct++;
            hunterTally.set(hit.kind, tally);
          }
        });
      }

      const patterns = LIBRARY_PATTERNS.map((def) => {
        const counted = sampleHits.filter(
          (h) =>
            h.kind === def.kind &&
            h.end + LIB_FORWARD_HOURS < sample.length,
        );
        let up = 0;
        let down = 0;
        let sideways = 0;
        for (const hit of counted) {
          const from = sample[hit.end]!.close;
          const to = sample[hit.end + LIB_FORWARD_HOURS]!.close;
          const movePct = from > 0 ? ((to - from) / from) * 100 : 0;
          if (movePct > LIB_THRESHOLD_PCT) up++;
          else if (movePct < -LIB_THRESHOLD_PCT) down++;
          else sideways++;
        }
        // Example: most recent counted occurrence in the sample,
        // else the most recent in the wider search window.
        let example: PatternLibraryResponse["patterns"][number]["example"] =
          null;
        const latestCounted = counted[counted.length - 1];
        if (latestCounted) {
          example = {
            candles: sample.slice(latestCounted.start, latestCounted.end + 1),
            in_sample: true,
          };
        } else {
          const inSearch = searchHits.filter((h) => h.kind === def.kind);
          const latest = inSearch[inSearch.length - 1];
          if (latest) {
            example = {
              candles: search.slice(latest.start, latest.end + 1),
              // A hit inside the sample's span but too close to
              // its end to count still sits in the sample.
              in_sample:
                search[latest.end]!.t >= sample[0]!.t,
            };
          }
        }
        const tally = hunterTally.get(def.kind) ?? { answered: 0, correct: 0 };
        return {
          kind: def.kind,
          name: def.name,
          bias: def.bias,
          tier: def.tier,
          looks_like: def.looksLike,
          watch_next: def.watchNext,
          rule: def.rule,
          occurrences: counted.length,
          up,
          down,
          sideways,
          example,
          hunter_answered: tally.answered,
          hunter_correct: tally.correct,
        };
      });

      return {
        ok: true,
        message: "Pattern Library loaded from real Coinbase hourly candles.",
        sample_hours: LIB_SAMPLE_HOURS,
        sample_start_t: sample[0]!.t,
        sample_end_t: sample[sample.length - 1]!.t,
        search_hours: search.length,
        forward_hours: LIB_FORWARD_HOURS,
        threshold_pct: LIB_THRESHOLD_PCT,
        hunter_answered: answered.length,
        hunter_checked: hunterChecked,
        hunter_unread: hunterUnread,
        patterns,
      };
    },
  }),

  // ---------- BTC/USD price alerts (Trade chart) ----------
  // One-shot alerts set from the chart. A row in price_alerts IS an
  // active alert: firing and deleting both remove the row, so an
  // alert can fire at most once and a deleted alert never fires.
  // Evaluation happens in the app against the live Coinbase spot
  // price (getBtcSpot) and nothing else — the server never invents
  // a price, it only stores levels and confirms fires.

  getBtcSpot: defineAction({
    description: "Fetch the live BTC/USD spot price from the free Coinbase public API (read-only — changes no game state). This is the one price price alerts are checked against.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      price: z.number().nullable(),
      message: z.string(),
      server_now: z.string(),
    }),
    async handler() {
      const server_now = new Date().toISOString();
      const spot = await fetchCoinbaseSpot();
      return { ok: spot.ok, price: spot.price, message: spot.message, server_now };
    },
  }),

  getPriceAlerts: defineAction({
    description: "List the player's active one-shot BTC/USD price alerts (level, direction, set time), oldest first. A drawing-cross alert also carries its drawing id, kind, and time+price anchors so its line price can be evaluated at any moment.",
    request: z.object({}),
    response: z.object({
      alerts: z.array(
        z.object({
          id: z.number(),
          level: z.number(),
          direction: z.enum(["up", "down"]),
          drawing_id: z.number().nullable(),
          drawing_kind: z.enum(["ray", "trendline"]).nullable(),
          drawing_t1: z.number().nullable(),
          drawing_p1: z.number().nullable(),
          drawing_t2: z.number().nullable(),
          drawing_p2: z.number().nullable(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const [rows, drawings] = await Promise.all([
        db.select().from(schema.priceAlerts).orderBy(asc(schema.priceAlerts.id)),
        db.select().from(schema.chartDrawings),
      ]);
      const byId = new Map(drawings.map((d) => [d.id, d]));
      return {
        alerts: rows.map((a) => {
          const d = a.drawingId != null ? byId.get(a.drawingId) : undefined;
          return {
            id: a.id,
            level: a.level,
            direction: a.direction,
            drawing_id: a.drawingId,
            drawing_kind: a.drawingKind,
            drawing_t1: d?.t1 ?? null,
            drawing_p1: d?.p1 ?? null,
            drawing_t2: d?.t2 ?? null,
            drawing_p2: d?.p2 ?? null,
            created_at: a.createdAt.toISOString(),
          };
        }),
      };
    },
  }),

  createPriceAlert: defineAction({
    description: "Set a one-shot BTC/USD price alert at a chart level (crossing up or crossing down). At most 3 alerts can be active at once.",
    request: z.object({
      level: z.number().positive().max(10_000_000),
      direction: z.enum(["up", "down"]),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const level = Math.round(args.level * 100) / 100;
      const rows = await db.select().from(schema.priceAlerts);
      const comboRows = await db.select().from(schema.comboAlerts);
      if (rows.length + comboRows.length >= 3) {
        return {
          ok: false,
          message:
            "You already have 3 active price alerts — that's the max (drawing-cross and combo alerts count in the same 3), so the chart stays readable. Delete one from the bell list first.",
        };
      }
      if (rows.some((a) => a.level === level && a.direction === args.direction)) {
        return {
          ok: false,
          message: `You already have a crossing-${args.direction} alert at $${level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`,
        };
      }
      await db.insert(schema.priceAlerts).values({
        level,
        direction: args.direction,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Alert set — BTC crossing ${args.direction} through $${level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. It fires once, then clears.`,
      };
    },
  }),

  deletePriceAlert: defineAction({
    description: "Delete an active price alert by id. A deleted alert never fires.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.priceAlerts)
        .where(eq(schema.priceAlerts.id, args.id));
      const alert = rows[0];
      if (!alert) {
        return { ok: false, message: "That alert is already gone." };
      }
      await db
        .delete(schema.priceAlerts)
        .where(eq(schema.priceAlerts.id, args.id));
      ctx.invalidateQueries();
      if (alert.drawingKind != null) {
        return {
          ok: true,
          message: `Drawing alert off — your ${alert.drawingKind === "ray" ? "horizontal ray" : "trendline"} cross alert won't fire. The drawing itself stays on the chart.`,
        };
      }
      return {
        ok: true,
        message: `Alert deleted — BTC crossing ${alert.direction} through $${alert.level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} won't fire.`,
      };
    },
  }),

  // The fire claim: the app calls this the moment the live Coinbase
  // spot price crosses an alert's level. Deleting the row IS the
  // claim — if the row is already gone (fired, deleted, or claimed
  // by another open copy of the game), fired comes back false and
  // the caller stays silent, so an alert can never fire twice.
  firePriceAlert: defineAction({
    description: "Claim a price alert as fired: removes it and reports whether it was still active. Only the first claim returns fired=true, so an alert fires exactly once.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      fired: z.boolean(),
      level: z.number().nullable(),
      direction: z.enum(["up", "down"]).nullable(),
      drawing_kind: z.enum(["ray", "trendline"]).nullable(),
      line_price: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.priceAlerts)
        .where(eq(schema.priceAlerts.id, args.id));
      const alert = rows[0];
      if (!alert) {
        return { fired: false, level: null, direction: null, drawing_kind: null, line_price: null };
      }
      let linePrice: number | null = null;
      if (alert.drawingId != null) {
        const dRows = await db
          .select()
          .from(schema.chartDrawings)
          .where(eq(schema.chartDrawings.id, alert.drawingId));
        const d = dRows[0];
        if (d) linePrice = drawingLinePriceAt(d, Math.floor(Date.now() / 1000));
      }
      await db
        .delete(schema.priceAlerts)
        .where(eq(schema.priceAlerts.id, args.id));
      ctx.invalidateQueries();
      return {
        fired: true,
        level: alert.level,
        direction: alert.direction,
        drawing_kind: alert.drawingKind,
        line_price: linePrice,
      };
    },
  }),

  // Drawing-cross alerts: the "Alert me" toggle on a chart drawing
  // (horizontal ray or trendline). The alert IS a price_alerts row
  // linked to the drawing, so it counts toward the same max of 3,
  // fires through the same firePriceAlert claim, and is listed and
  // deleted in the same alerts sheet. Direction is auto-set here
  // from the live Coinbase spot: spot below the line watches for a
  // cross up, spot above watches for a cross down. Toggling a
  // drawing that already has an alert deletes that alert (the
  // drawing itself stays). No order is placed, no coins move.
  toggleDrawingAlert: defineAction({
    description: "Toggle the one-shot cross alert on a chart drawing (horizontal ray or trendline): sets it with direction auto-set from the live Coinbase spot versus the line's current price, or removes it if already set. Counts toward the max of 3 price alerts. Places no order and moves no coins.",
    request: z.object({ drawingId: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      alert_on: z.boolean(),
      direction: z.enum(["up", "down"]).nullable(),
      line_price: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const dRows = await db
        .select()
        .from(schema.chartDrawings)
        .where(eq(schema.chartDrawings.id, args.drawingId));
      const d = dRows[0];
      if (!d) {
        return { ok: false, message: "That drawing is already gone — nothing to alert on.", alert_on: false, direction: null, line_price: null };
      }
      const name = d.kind === "ray" ? "horizontal ray" : "trendline";
      const alerts = await db.select().from(schema.priceAlerts);
      const existing = alerts.find((a) => a.drawingId === d.id);
      if (existing) {
        await db
          .delete(schema.priceAlerts)
          .where(eq(schema.priceAlerts.id, existing.id));
        ctx.invalidateQueries();
        return {
          ok: true,
          message: `Alert off — your ${name} won't ping you. The drawing stays on the chart.`,
          alert_on: false,
          direction: null,
          line_price: null,
        };
      }
      const comboCount = (await db.select().from(schema.comboAlerts)).length;
      if (alerts.length + comboCount >= 3) {
        return {
          ok: false,
          message: `You already have 3 active price alerts — that's the max, and drawing-cross and combo alerts count in the same 3. Delete one from the bell list first, then turn this one on. Nothing was set.`,
          alert_on: false,
          direction: null,
          line_price: null,
        };
      }
      const spot = await fetchCoinbaseSpot();
      if (!spot.ok || spot.price == null) {
        return {
          ok: false,
          message: "Couldn't get the live Coinbase spot price, so the crossing direction can't be set honestly — try again in a moment. Nothing was set.",
          alert_on: false,
          direction: null,
          line_price: null,
        };
      }
      const lineNow = drawingLinePriceAt(d, Math.floor(Date.now() / 1000));
      if (Math.abs(spot.price - lineNow) < 0.01) {
        return {
          ok: false,
          message: `Live spot ${setupUsd(spot.price)} is sitting right on your ${name} line (${setupUsd(lineNow)} now) — there's no side to cross from yet. Wait for price to move off the line, then turn the alert on. Nothing was set.`,
          alert_on: false,
          direction: null,
          line_price: lineNow,
        };
      }
      const direction: "up" | "down" = spot.price < lineNow ? "up" : "down";
      const level = Math.round(lineNow * 100) / 100;
      await db.insert(schema.priceAlerts).values({
        level,
        direction,
        drawingId: d.id,
        drawingKind: d.kind,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Alert on — your ${name} is at ${setupUsd(lineNow)} now and live spot ${setupUsd(spot.price)} is ${direction === "up" ? "below" : "above"} it, so this fires once when BTC crosses ${direction} through the line, then clears. It counts toward your 3 price alerts. No order placed, no coins moved.`,
        alert_on: true,
        direction,
        line_price: lineNow,
      };
    },
  }),

  // ---------- BTC/USD indicator alerts (Trade chart) ----------
  // One-shot alerts on indicator events, the sequel to price
  // alerts: RSI crossing 30 or 70, the MACD line crossing its
  // signal line, EMA(9) crossing EMA(21). A row in indicator_alerts
  // IS an active alert: firing and deleting both remove the row, so
  // an alert can fire at most once and a deleted alert never fires.
  // The row stores the indicator settings BOUND at set time, and
  // evaluation (in the app, against the real Coinbase hourly
  // candles via getBtcCandles, with the game's own rsiSeries /
  // macdSeries / emaSeries math) always uses those stored settings —
  // never the player's current chart settings — so an alert set on
  // RSI(2) keeps watching RSI(2) after the chart moves to RSI(14).
  // The server never computes an indicator and never invents a
  // reading: it stores bound settings and confirms fires. Max 3
  // active indicator alerts — their OWN cap; price alerts keep
  // their separate max of 3 (both caps are stated in the alerts
  // sheet).

  getIndicatorAlerts: defineAction({
    description: "List the player's active one-shot BTC/USD indicator alerts (event kind, the indicator settings bound at set time, set time), oldest first.",
    request: z.object({}),
    response: z.object({
      alerts: z.array(
        z.object({
          id: z.number(),
          kind: z.enum(["rsi_cross_30", "rsi_cross_70", "macd_cross", "ema_cross"]),
          rsi_period: z.number().nullable(),
          macd_fast: z.number().nullable(),
          macd_slow: z.number().nullable(),
          macd_signal: z.number().nullable(),
          ema_fast: z.number().nullable(),
          ema_slow: z.number().nullable(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.indicatorAlerts)
        .orderBy(asc(schema.indicatorAlerts.id));
      return {
        alerts: rows.map((a) => ({
          id: a.id,
          kind: a.kind,
          rsi_period: a.rsiPeriod,
          macd_fast: a.macdFast,
          macd_slow: a.macdSlow,
          macd_signal: a.macdSignal,
          ema_fast: a.emaFast,
          ema_slow: a.emaSlow,
          created_at: a.createdAt.toISOString(),
        })),
      };
    },
  }),

  createIndicatorAlert: defineAction({
    description: "Set a one-shot BTC/USD indicator alert from an indicator's settings sheet, bound to the indicator settings shown there (RSI period for the RSI crosses, MACD fast/slow/signal for the MACD cross; the EMA cross is the fixed EMA(9) × EMA(21) pair). At most 3 indicator alerts can be active at once (their own cap, separate from price alerts).",
    request: z.object({
      kind: z.enum(["rsi_cross_30", "rsi_cross_70", "macd_cross", "ema_cross"]),
      // The settings to bind, exactly as shown in the sheet the
      // alert is set from. Ranges mirror indicatorSettingsSchema.
      rsiPeriod: z.number().int().min(2).max(100).optional(),
      macdFast: z.number().int().min(2).max(50).optional(),
      macdSlow: z.number().int().min(3).max(100).optional(),
      macdSignal: z.number().int().min(2).max(50).optional(),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // The bound snapshot for this kind — only the fields the
      // event actually evaluates are stored, the rest stay null.
      const bound: {
        rsiPeriod: number | null;
        macdFast: number | null;
        macdSlow: number | null;
        macdSignal: number | null;
        emaFast: number | null;
        emaSlow: number | null;
      } = {
        rsiPeriod: null,
        macdFast: null,
        macdSlow: null,
        macdSignal: null,
        emaFast: null,
        emaSlow: null,
      };
      if (args.kind === "rsi_cross_30" || args.kind === "rsi_cross_70") {
        if (args.rsiPeriod == null) {
          return {
            ok: false,
            message:
              "That alert needs the RSI period from the RSI settings sheet — open the RSI settings and set it from there.",
          };
        }
        bound.rsiPeriod = args.rsiPeriod;
      } else if (args.kind === "macd_cross") {
        if (args.macdFast == null || args.macdSlow == null || args.macdSignal == null) {
          return {
            ok: false,
            message:
              "That alert needs the MACD settings from the MACD settings sheet — open the MACD settings and set it from there.",
          };
        }
        bound.macdFast = args.macdFast;
        bound.macdSlow = args.macdSlow;
        bound.macdSignal = args.macdSignal;
      } else {
        bound.emaFast = 9;
        bound.emaSlow = 21;
      }
      const label = indicatorAlertName({ kind: args.kind, ...bound });
      const rows = await db.select().from(schema.indicatorAlerts);
      if (
        rows.some(
          (a) =>
            a.kind === args.kind &&
            a.rsiPeriod === bound.rsiPeriod &&
            a.macdFast === bound.macdFast &&
            a.macdSlow === bound.macdSlow &&
            a.macdSignal === bound.macdSignal &&
            a.emaFast === bound.emaFast &&
            a.emaSlow === bound.emaSlow,
        )
      ) {
        return {
          ok: false,
          message: `You already have that alert — ${label}. It's in the bell list on the chart.`,
        };
      }
      const comboCount = (await db.select().from(schema.comboAlerts)).length;
      if (rows.length + comboCount >= 3) {
        return {
          ok: false,
          message:
            "You already have 3 active indicator alerts — that's their max (combo alerts count in this 3 too; price alerts have their own 3). Delete one from the bell list first.",
        };
      }
      await db.insert(schema.indicatorAlerts).values({
        kind: args.kind,
        ...bound,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Indicator alert set — ${label}. It's checked against the real Coinbase hourly candles with exactly those settings, fires once, then clears.`,
      };
    },
  }),

  deleteIndicatorAlert: defineAction({
    description: "Delete an active indicator alert by id. A deleted alert never fires.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.indicatorAlerts)
        .where(eq(schema.indicatorAlerts.id, args.id));
      const alert = rows[0];
      if (!alert) {
        return { ok: false, message: "That alert is already gone." };
      }
      await db
        .delete(schema.indicatorAlerts)
        .where(eq(schema.indicatorAlerts.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Indicator alert deleted — ${indicatorAlertName(alert)} won't fire.`,
      };
    },
  }),

  // The fire claim, mirroring firePriceAlert: the app calls this
  // the moment the indicator — computed from the real Coinbase
  // hourly candles with the alert's BOUND settings — crosses.
  // Deleting the row IS the claim: if the row is already gone
  // (fired, deleted, or claimed by another open copy of the game),
  // fired comes back false and the caller stays silent, so an
  // alert can never fire twice. The message is composed here from
  // the stored row plus the crossing the watcher observed (the
  // direction, and for RSI the live reading), so the toast always
  // names the exact bound settings that fired.
  fireIndicatorAlert: defineAction({
    description: "Claim an indicator alert as fired: removes it and reports whether it was still active, with the fire message composed from the stored bound settings. Only the first claim returns fired=true, so an alert fires exactly once.",
    request: z.object({
      id: z.number().int().positive(),
      direction: z.enum(["up", "down"]),
      value: z.number().nullable(),
    }),
    response: z.object({
      fired: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.indicatorAlerts)
        .where(eq(schema.indicatorAlerts.id, args.id));
      const alert = rows[0];
      if (!alert) {
        return { fired: false, message: "" };
      }
      await db
        .delete(schema.indicatorAlerts)
        .where(eq(schema.indicatorAlerts.id, args.id));
      ctx.invalidateQueries();
      const name = indicatorAlertShort(alert);
      let message: string;
      if (alert.kind === "rsi_cross_30" || alert.kind === "rsi_cross_70") {
        const level = alert.kind === "rsi_cross_30" ? 30 : 70;
        const reading =
          args.value != null && Number.isFinite(args.value)
            ? ` (now ${args.value.toFixed(1)})`
            : "";
        message = `Indicator alert — ${name} crossed ${args.direction} through ${level}${reading}. Alert cleared.`;
      } else if (alert.kind === "macd_cross") {
        message = `Indicator alert — ${name} crossed ${args.direction === "up" ? "above" : "below"} its signal line. Alert cleared.`;
      } else {
        message = `Indicator alert — EMA(${alert.emaFast ?? 9}) crossed ${args.direction === "up" ? "above" : "below"} EMA(${alert.emaSlow ?? 21}). Alert cleared.`;
      }
      return { fired: true, message };
    },
  }),

  // ---------- BTC/USD combo alerts: price AND RSI (Trade chart) ----------
  // One-shot alerts with TWO conditions that must both be true at
  // the same evaluation: live Coinbase spot at-or-past a price
  // level in the chosen direction, AND RSI — computed from CLOSED
  // hourly candles at the period BOUND at set time — at-or-past
  // 30/70 in the chosen direction. A row in combo_alerts IS an
  // active alert; firing and deleting both remove it. A combo
  // counts inside BOTH existing caps (price max 3, indicator max
  // 3 — no cap raised), enforced here and in the price/indicator/
  // drawing creates. The fire claim re-verifies both conditions
  // server-side from fresh Coinbase reads before deleting the row,
  // so a combo can never fire on one condition alone, never fires
  // twice, and a deleted combo never fires. No order, no coins.

  getComboAlerts: defineAction({
    description: "List the player's active one-shot BTC/USD combo alerts (price level + direction AND RSI threshold + direction at the RSI period bound at set time), oldest first.",
    request: z.object({}),
    response: z.object({
      alerts: z.array(
        z.object({
          id: z.number(),
          level: z.number(),
          direction: z.enum(["up", "down"]),
          rsi_threshold: z.number(),
          rsi_direction: z.enum(["up", "down"]),
          rsi_period: z.number(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.comboAlerts)
        .orderBy(asc(schema.comboAlerts.id));
      return {
        alerts: rows.map((a) => ({
          id: a.id,
          level: a.level,
          direction: a.direction,
          rsi_threshold: a.rsiThreshold,
          rsi_direction: a.rsiDirection,
          rsi_period: a.rsiPeriod,
          created_at: a.createdAt.toISOString(),
        })),
      };
    },
  }),

  createComboAlert: defineAction({
    description: "Set a one-shot BTC/USD combo alert: a price level + direction AND an RSI cross of 30 or 70, bound to the RSI period shown at set time. Fires once only when both conditions are true at the same evaluation. Counts inside both existing alert caps (price max 3 and indicator max 3). Places no order and moves no coins.",
    request: z.object({
      level: z.number().positive().max(10_000_000),
      direction: z.enum(["up", "down"]),
      rsiThreshold: z.union([z.literal(30), z.literal(70)]),
      rsiDirection: z.enum(["up", "down"]),
      rsiPeriod: z.number().int().min(2).max(100),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const level = Math.round(args.level * 100) / 100;
      const [priceRows, indRows, comboRows] = await Promise.all([
        db.select().from(schema.priceAlerts),
        db.select().from(schema.indicatorAlerts),
        db.select().from(schema.comboAlerts),
      ]);
      if (
        comboRows.some(
          (a) =>
            a.level === level &&
            a.direction === args.direction &&
            a.rsiThreshold === args.rsiThreshold &&
            a.rsiDirection === args.rsiDirection &&
            a.rsiPeriod === args.rsiPeriod,
        )
      ) {
        return {
          ok: false,
          message: `You already have that exact combo alert — it's in the bell list on the chart. Nothing was set.`,
        };
      }
      if (priceRows.length + comboRows.length >= 3) {
        return {
          ok: false,
          message: `Combo alert refused — you already have 3 active price alerts, and a combo counts inside that same 3 (no cap raise). Delete one from the bell list first. Nothing was set.`,
        };
      }
      if (indRows.length + comboRows.length >= 3) {
        return {
          ok: false,
          message: `Combo alert refused — you already have 3 active indicator alerts, and a combo counts inside that same 3 (no cap raise). Delete one from the bell list first. Nothing was set.`,
        };
      }
      await db.insert(schema.comboAlerts).values({
        level,
        direction: args.direction,
        rsiThreshold: args.rsiThreshold,
        rsiDirection: args.rsiDirection,
        rsiPeriod: args.rsiPeriod,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Combo alert set — BTC ${args.direction === "up" ? "at or above" : "at or below"} $${level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} AND RSI(${args.rsiPeriod}) ${args.rsiDirection === "up" ? "at or above" : "at or below"} ${args.rsiThreshold}. It fires once, only when both are true at the same check, then clears. RSI(${args.rsiPeriod}) is bound — changing your chart RSI period later won't change it. No order placed, no coins moved.`,
      };
    },
  }),

  deleteComboAlert: defineAction({
    description: "Delete an active combo alert by id. A deleted combo alert never fires.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.comboAlerts)
        .where(eq(schema.comboAlerts.id, args.id));
      const alert = rows[0];
      if (!alert) return { ok: false, message: "That combo alert is already gone." };
      await db
        .delete(schema.comboAlerts)
        .where(eq(schema.comboAlerts.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Combo alert deleted — BTC ${alert.direction === "up" ? "at or above" : "at or below"} $${alert.level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} AND RSI(${alert.rsiPeriod}) ${alert.rsiDirection === "up" ? "at or above" : "at or below"} ${alert.rsiThreshold} won't fire.`,
      };
    },
  }),

  // The fire claim, with server-side re-verification: fresh live
  // Coinbase spot + RSI from closed hourly candles at the bound
  // period must BOTH satisfy their condition in this same read
  // before the row is deleted. Not both true (or Coinbase
  // unreachable) = fired:false and the row stays armed. Deleting
  // the row IS the exactly-once claim.
  fireComboAlert: defineAction({
    description: "Claim a combo alert as fired: the server re-checks both conditions against fresh Coinbase reads (live spot and RSI from closed hourly candles at the bound period) and only removes the alert when both are true at the same evaluation. Only the first successful claim returns fired=true.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      fired: z.boolean(),
      message: z.string(),
      price_met: z.boolean().nullable(),
      rsi_met: z.boolean().nullable(),
      spot: z.number().nullable(),
      rsi: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.comboAlerts)
        .where(eq(schema.comboAlerts.id, args.id));
      const alert = rows[0];
      if (!alert) {
        return { fired: false, message: "", price_met: null, rsi_met: null, spot: null, rsi: null };
      }
      const endSec = Math.floor(Date.now() / 3600000) * 3600;
      const [spot, page] = await Promise.all([
        fetchCoinbaseSpot(),
        fetchBtcCandlesPage(3600, endSec - 300 * 3600, endSec),
      ]);
      const closed = (page.candles ?? [])
        .filter((c) => c.t < endSec)
        .sort((a, b) => a.t - b.t);
      const newestClosed = closed[closed.length - 1];
      const rsi =
        newestClosed && newestClosed.t === endSec - 3600
          ? rsiAtPoint(closed.map((c) => c.close), alert.rsiPeriod)
          : null;
      if (!spot.ok || spot.price == null || rsi == null) {
        return {
          fired: false,
          message: "Combo check waiting — Coinbase spot or closed hourly candles unavailable, so neither condition was judged. The alert stays armed.",
          price_met: null,
          rsi_met: null,
          spot: spot.price,
          rsi,
        };
      }
      const priceMet =
        alert.direction === "up" ? spot.price >= alert.level : spot.price <= alert.level;
      const rsiMet =
        alert.rsiDirection === "up"
          ? rsi >= alert.rsiThreshold
          : rsi <= alert.rsiThreshold;
      if (!priceMet || !rsiMet) {
        return {
          fired: false,
          message: `Combo not fired — price ${priceMet ? "met" : "not met"} (live $${spot.price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} vs $${alert.level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}), RSI(${alert.rsiPeriod}) ${rsiMet ? "met" : "not met"} (now ${rsi.toFixed(1)} vs ${alert.rsiThreshold}). Both must be true at the same check; the alert stays armed.`,
          price_met: priceMet,
          rsi_met: rsiMet,
          spot: spot.price,
          rsi,
        };
      }
      await db
        .delete(schema.comboAlerts)
        .where(eq(schema.comboAlerts.id, args.id));
      ctx.invalidateQueries();
      return {
        fired: true,
        message: `Combo alert — BTC $${spot.price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} is ${alert.direction === "up" ? "at or above" : "at or below"} $${alert.level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} AND RSI(${alert.rsiPeriod}) is ${rsi.toFixed(1)}, ${alert.rsiDirection === "up" ? "at or above" : "at or below"} ${alert.rsiThreshold}. Both true at the same check — alert cleared. No order placed, no coins moved.`,
        price_met: true,
        rsi_met: true,
        spot: spot.price,
        rsi,
      };
    },
  }),

  // ---------- BTC/USD limit orders (Trade chart) ----------
  // One-shot limit orders set from the chart. A row in limit_orders
  // IS an active order: filling and deleting both remove the row, so
  // an order can fill at most once and a deleted order never fills.
  // A buy spends whole coins from the wallet; a sell closes coins'
  // worth of the open BTC position. Evaluation happens in the app
  // against the live Coinbase spot price (getBtcSpot) and nothing
  // else; the fill itself (fillLimitOrder) re-fetches the live spot
  // server-side, re-checks the touch against its own read, and fills
  // at THAT price with the exact market-trade math (whole coins, no
  // trade fee — market trades charge none either).

  getLimitOrders: defineAction({
    description: "List the player's active one-shot BTC/USD limit orders (side, level, whole coins, set time), oldest first.",
    request: z.object({}),
    response: z.object({
      orders: z.array(
        z.object({
          id: z.number(),
          side: z.enum(["buy", "sell"]),
          level: z.number(),
          coins: z.number(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.limitOrders)
        .orderBy(asc(schema.limitOrders.id));
      return {
        orders: rows.map((o) => ({
          id: o.id,
          side: o.side,
          level: o.level,
          coins: o.coins,
          created_at: o.createdAt.toISOString(),
        })),
      };
    },
  }),

  createLimitOrder: defineAction({
    description: "Set a one-shot BTC/USD limit order from the Trade chart (buy spends whole coins at the level; sell closes coins' worth of BTC). At most 3 orders can be active at once; a buy the wallet can't cover is refused at set time.",
    request: z.object({
      side: z.enum(["buy", "sell"]),
      level: z.number().positive().max(10_000_000),
      coins: z.number().int().positive().max(1000000),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const level = Math.round(args.level * 100) / 100;
      const levelLabel = `$${level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const rows = await db.select().from(schema.limitOrders);
      if (rows.length >= 3) {
        return {
          ok: false,
          message:
            "You already have 3 active limit orders — that's the max, so the chart stays readable. Delete one from the orders list first.",
        };
      }
      if (args.side === "buy") {
        // Refused honestly at set time: a buy spends wallet coins
        // when it fills, so the wallet has to be able to cover it.
        const walletRows = await db.select().from(schema.wallet);
        const w = walletRows[0];
        if (!w) return { ok: false, message: "Wallet not initialized." };
        if (args.coins > w.balance) {
          return {
            ok: false,
            message: `That limit buy spends ${args.coins} coins when it fills, but only ${w.balance} free coins are in your wallet. Lower the amount or free up coins first — nothing was set.`,
          };
        }
      } else {
        // A sell closes open BTC: refuse at set time when there is
        // nothing to close, or less than the order asks for, valued
        // at the live Coinbase spot (the stored position price is
        // the fallback when Coinbase can't be reached).
        const posRows = await db
          .select()
          .from(schema.positions)
          .where(eq(schema.positions.symbol, "BTC"));
        const pos = posRows[0];
        if (!pos || pos.qty <= 0) {
          return {
            ok: false,
            message:
              "No open BTC position to close — a limit sell needs BTC you're holding. Nothing was set.",
          };
        }
        const price = (await fetchBtcSpotPrice()) ?? pos.currentPrice;
        const valueCoins = Math.floor(pos.qty * price);
        if (args.coins > valueCoins) {
          return {
            ok: false,
            message: `Your BTC position is worth about ${valueCoins} coins right now — a limit sell for ${args.coins} coins can't fill. Lower the amount. Nothing was set.`,
          };
        }
      }
      await db.insert(schema.limitOrders).values({
        side: args.side,
        level,
        coins: args.coins,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message:
          args.side === "buy"
            ? `Limit buy set — ${args.coins} coins buy BTC if the live price touches ${levelLabel}. It fills once at the live price, then clears.`
            : `Limit sell set — sells ${args.coins} coins' worth of BTC if the live price touches ${levelLabel}. It fills once at the live price, then clears.`,
      };
    },
  }),

  deleteLimitOrder: defineAction({
    description: "Delete an active limit order by id. A deleted order never fills.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.limitOrders)
        .where(eq(schema.limitOrders.id, args.id));
      const order = rows[0];
      if (!order) {
        return { ok: false, message: "That limit order is already gone." };
      }
      await db
        .delete(schema.limitOrders)
        .where(eq(schema.limitOrders.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Limit order deleted — ${order.side} at $${order.level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} won't fill.`,
      };
    },
  }),

  // The fill claim: the app calls this the moment the live Coinbase
  // spot price touches an order's level. The server trusts nothing
  // the client sends about price: it re-fetches the live spot
  // itself, and only fills when its own read has actually touched
  // the level (buy: spot at or below it; sell: spot at or above
  // it). Deleting the row IS the claim — the trade executes in the
  // same call, so an order fills exactly once, and a claim on a
  // deleted or already-filled order reports filled=false. If the
  // wallet or position can no longer cover the order when the level
  // is touched, the order is cancelled (row deleted) and the reason
  // comes back in the message — it never fills short or silently.
  fillLimitOrder: defineAction({
    description: "Fill a limit order once against the live Coinbase spot: re-fetches the price server-side, verifies the touch, executes the trade in whole coins with the market-trade math, and removes the order. Reports filled / cancelled / not-yet-touched.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      filled: z.boolean(),
      cancelled: z.boolean(),
      message: z.string(),
      side: z.enum(["buy", "sell"]).nullable(),
      level: z.number().nullable(),
      price: z.number().nullable(),
      coins: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.limitOrders)
        .where(eq(schema.limitOrders.id, args.id));
      const order = rows[0];
      if (!order) {
        return {
          filled: false,
          cancelled: false,
          message: "",
          side: null,
          level: null,
          price: null,
          coins: null,
        };
      }
      const base = {
        side: order.side,
        level: order.level,
        coins: order.coins,
      };
      // The one price a fill may use: a fresh live Coinbase spot
      // read, taken here. No read, no fill — the order stays active
      // and the caller retries on the next live read.
      const price = await fetchBtcSpotPrice();
      if (price == null) {
        return { filled: false, cancelled: false, message: "", price: null, ...base };
      }
      // The server's own read must have touched the level — a stale
      // or replayed client read can never force a fill.
      const touched =
        order.side === "buy" ? price <= order.level : price >= order.level;
      if (!touched) {
        return { filled: false, cancelled: false, message: "", price, ...base };
      }
      // Same anti-abuse cap as the market ticket: while it applies
      // the order stays active and the fill retries on a later read.
      const [recentTrades, recentDuelTrades] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duelTrades),
      ]);
      const tradesLastHour =
        recentTrades.filter((t) => Date.now() - t.createdAt.getTime() < 3600_000).length +
        recentDuelTrades.filter(
          (t) => t.side === "you" && Date.now() - t.createdAt.getTime() < 3600_000,
        ).length;
      if (tradesLastHour >= 60) {
        return { filled: false, cancelled: false, message: "", price, ...base };
      }
      const levelLabel = `$${order.level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const priceLabel = `$${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
      const claim = () =>
        db
          .delete(schema.limitOrders)
          .where(eq(schema.limitOrders.id, order.id));
      if (order.side === "buy") {
        const walletRows = await db.select().from(schema.wallet);
        const w = walletRows[0];
        if (!w) {
          return { filled: false, cancelled: false, message: "", price, ...base };
        }
        if (order.coins > w.balance) {
          await claim();
          ctx.invalidateQueries();
          return {
            filled: false,
            cancelled: true,
            message: `Limit buy cancelled — the price touched ${levelLabel} but only ${w.balance} free coins were left (the order needed ${order.coins}), so nothing was bought.`,
            price,
            ...base,
          };
        }
        const qty = round8(order.coins / price);
        if (!(qty > 0)) {
          return { filled: false, cancelled: false, message: "", price, ...base };
        }
        // Claim first: the row is gone before the trade writes, so
        // no second claim can ever execute this order again.
        await claim();
        const posRows = await db
          .select()
          .from(schema.positions)
          .where(eq(schema.positions.symbol, "BTC"));
        const pos = posRows[0];
        if (!pos) {
          await db.insert(schema.positions).values({
            symbol: "BTC",
            qty,
            avgCost: price,
            currentPrice: price,
            source: "user",
          });
        } else {
          const newQty = round8(pos.qty + qty);
          const newAvg =
            newQty > 0
              ? round8((pos.qty * pos.avgCost + qty * price) / newQty)
              : price;
          await db
            .update(schema.positions)
            .set({ qty: newQty, avgCost: newAvg, currentPrice: price, updatedAt: new Date() })
            .where(eq(schema.positions.id, pos.id));
        }
        await db
          .update(schema.wallet)
          .set({ balance: w.balance - order.coins })
          .where(eq(schema.wallet.id, w.id));
        await db.insert(schema.walletTxns).values({
          type: "trade_buy",
          amount: -order.coins,
          label: `Limit buy filled — bought BTC with ${order.coins} coins @ ${priceLabel} (level ${levelLabel})`,
        });
        await db.insert(schema.trades).values({
          symbol: "BTC",
          side: "buy",
          qty,
          price,
          note: `${order.coins} coins in`,
        });
        const guardNote = await clearPositionGuards(ctx);
        ctx.invalidateQueries();
        return {
          filled: true,
          cancelled: false,
          message: `Limit buy filled — bought ${qty} BTC with ${order.coins} coins @ ${priceLabel} (your ${levelLabel} level was touched). ${w.balance - order.coins} free coins left.${guardNote}`,
          price,
          ...base,
        };
      }
      // Sell: close `coins` coins' worth of the open BTC position at
      // the live price, crediting exactly `coins` — the market sell.
      const posRows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.symbol, "BTC"));
      const pos = posRows[0];
      if (!pos || pos.qty <= 0) {
        await claim();
        ctx.invalidateQueries();
        return {
          filled: false,
          cancelled: true,
          message: `Limit sell cancelled — the price touched ${levelLabel} but there's no open BTC position left to close, so nothing was sold.`,
          price,
          ...base,
        };
      }
      const currentValue = pos.qty * price;
      if (order.coins > currentValue + 1e-9) {
        await claim();
        ctx.invalidateQueries();
        return {
          filled: false,
          cancelled: true,
          message: `Limit sell cancelled — the price touched ${levelLabel} but your BTC position is only worth ${Math.floor(currentValue)} coins now (the order was for ${order.coins}), so nothing was sold.`,
          price,
          ...base,
        };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) {
        return { filled: false, cancelled: false, message: "", price, ...base };
      }
      const qtyToSell = round8(order.coins / price);
      await claim();
      const newQty = round8(pos.qty - qtyToSell);
      if (newQty <= 1e-9) {
        await db.delete(schema.positions).where(eq(schema.positions.id, pos.id));
      } else {
        await db
          .update(schema.positions)
          .set({ qty: newQty, currentPrice: price, updatedAt: new Date() })
          .where(eq(schema.positions.id, pos.id));
      }
      await db
        .update(schema.wallet)
        .set({ balance: w.balance + order.coins })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "trade_sell",
        amount: order.coins,
        label: `Limit sell filled — sold BTC for ${order.coins} coins @ ${priceLabel} (level ${levelLabel})`,
      });
      await db.insert(schema.trades).values({
        symbol: "BTC",
        side: "sell",
        qty: qtyToSell,
        price,
        note: `${order.coins} coins out`,
      });
      const guardNote = await clearPositionGuards(ctx);
      const crownNote = await runCrownCheck(ctx, "sale_close");
      ctx.invalidateQueries();
      return {
        filled: true,
        cancelled: false,
        message: `Limit sell filled — sold ${qtyToSell} BTC for ${order.coins} coins @ ${priceLabel} (your ${levelLabel} level was touched). ${w.balance + order.coins} free coins now.${guardNote}${crownNote ? ` ${crownNote}` : ""}`,
        price,
        ...base,
      };
    },
  }),

  // ---------- BTC/USD OCO bracket orders (Trade tab) ----------
  // A bracket attaches to the open BTC position: a take-profit
  // level above the entry and a stop-loss level below it. A row in
  // bracket_orders IS the active bracket (at most one — one bracket
  // per open position). Evaluation happens in the app against the
  // live Coinbase spot price (getBtcSpot) and nothing else; the fill
  // (fillBracketLeg) re-fetches the live spot server-side, re-checks
  // the named leg's touch against its own read, and closes the
  // WHOLE position at that price with the market close-all math
  // (whole coins via Math.round of qty × live price, no fee).
  // Deleting the row IS the claim and the OCO cancel in one: the
  // row is deleted in the same call that executes the close, so the
  // other leg can never fill afterwards and the position can never
  // be closed twice by a bracket. The bracket also dissolves in the
  // same server step as ANY other position-changing trade (see
  // clearBracket), so it can never be orphaned onto a changed or
  // closed position.

  getBracket: defineAction({
    description: "Get the player's active OCO bracket on the open BTC position (take-profit / stop-loss levels, entry and qty snapshots, set time), or null when no bracket is set.",
    request: z.object({}),
    response: z.object({
      bracket: z
        .object({
          id: z.number(),
          take_profit: z.number(),
          stop_loss: z.number(),
          entry_price: z.number(),
          qty: z.number(),
          created_at: z.string(),
        })
        .nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.bracketOrders)
        .orderBy(asc(schema.bracketOrders.id));
      const b = rows[0];
      if (!b) return { bracket: null };
      return {
        bracket: {
          id: b.id,
          take_profit: b.takeProfit,
          stop_loss: b.stopLoss,
          entry_price: b.entryPrice,
          qty: b.qty,
          created_at: b.createdAt.toISOString(),
        },
      };
    },
  }),

  createBracket: defineAction({
    description: "Attach an OCO bracket to the open BTC position: take-profit must sit above the position's entry and above the live spot, stop-loss below the entry and below the live spot. One bracket per open position; a bracket on a closed position is refused, never stored.",
    request: z.object({
      takeProfit: z.number().positive().max(10_000_000),
      stopLoss: z.number().positive().max(10_000_000),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const tp = Math.round(args.takeProfit * 100) / 100;
      const sl = Math.round(args.stopLoss * 100) / 100;
      const tpLabel = `$${tp.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const slLabel = `$${sl.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      // A bracket attaches to an OPEN position only — a bracket on
      // a position that is already closed is refused, not stored.
      const posRows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.symbol, "BTC"));
      const pos = posRows[0];
      if (!pos || pos.qty <= 0) {
        return {
          ok: false,
          message:
            "No open BTC position — a bracket protects a position you're holding. Buy BTC first, then set the bracket. Nothing was set.",
        };
      }
      // One bracket per open position.
      const existing = await db.select().from(schema.bracketOrders);
      if (existing.length > 0) {
        return {
          ok: false,
          message:
            "This position already has a bracket — one bracket per position. Cancel it from the orders list first if you want different levels. Nothing changed.",
        };
      }
      // Never two exit systems racing: a trailing stop already
      // guards this position, so a bracket is refused until the
      // trailing stop is cancelled.
      const trailing = await db.select().from(schema.trailingStops);
      if (trailing.length > 0) {
        return {
          ok: false,
          message:
            "A trailing stop already guards this position — a bracket and a trailing stop can't run at the same time. Cancel the trailing stop from the orders list first if you want a bracket instead. Nothing was set.",
        };
      }
      const entry = pos.avgCost;
      const entryLabel = `$${entry.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      // Long-position geometry, checked against the entry: the
      // take-profit must sit above it, the stop-loss below it.
      if (!(tp > entry)) {
        return {
          ok: false,
          message: `Take-profit ${tpLabel} has to sit above your entry ${entryLabel} on a long position — a take-profit at or below entry would lock in no gain. Nothing was set.`,
        };
      }
      if (!(sl < entry)) {
        return {
          ok: false,
          message: `Stop-loss ${slLabel} has to sit below your entry ${entryLabel} on a long position — a stop-loss at or above entry isn't a floor. Nothing was set.`,
        };
      }
      // And against the live Coinbase spot: a leg the price has
      // already passed would be touched on the very first read, so
      // it is refused at set time instead of firing instantly.
      const spot = await fetchBtcSpotPrice();
      if (spot == null) {
        return {
          ok: false,
          message:
            "Couldn't reach Coinbase for the live BTC price — a bracket is checked against the live price, so nothing was set. Try again in a moment.",
        };
      }
      const spotLabel = `$${spot.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      if (!(tp > spot)) {
        return {
          ok: false,
          message: `Take-profit ${tpLabel} is not above the live price ${spotLabel} — it would trigger right away. Pick a level above the live price. Nothing was set.`,
        };
      }
      if (!(sl < spot)) {
        return {
          ok: false,
          message: `Stop-loss ${slLabel} is not below the live price ${spotLabel} — it would trigger right away. Pick a level below the live price. Nothing was set.`,
        };
      }
      await db.insert(schema.bracketOrders).values({
        takeProfit: tp,
        stopLoss: sl,
        entryPrice: entry,
        qty: pos.qty,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Bracket set — take-profit ${tpLabel} and stop-loss ${slLabel} now guard your BTC position (entry ${entryLabel}). Whichever the live price touches first closes the whole position at the live price; the other leg cancels itself.`,
      };
    },
  }),

  deleteBracket: defineAction({
    description: "Cancel the active OCO bracket by id. Both legs clear at once and neither can ever fill.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.bracketOrders)
        .where(eq(schema.bracketOrders.id, args.id));
      const bracket = rows[0];
      if (!bracket) {
        return { ok: false, message: "That bracket is already gone." };
      }
      await db
        .delete(schema.bracketOrders)
        .where(eq(schema.bracketOrders.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Bracket cancelled — take-profit $${bracket.takeProfit.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} and stop-loss $${bracket.stopLoss.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} both cleared. Neither leg will fill.`,
      };
    },
  }),

  // The fill claim: the app calls this the moment the live Coinbase
  // spot price touches a leg's level, naming the leg it saw touched.
  // The server trusts nothing the client sends about price: it
  // re-fetches the live spot itself and fills only when its own
  // read has actually touched the NAMED leg (take-profit: spot at
  // or above it; stop-loss: spot at or below it). Deleting the
  // bracket row IS the claim and the OCO cancel — it happens before
  // the close writes, in the same call, so the other leg can never
  // fill afterwards and no second claim can close the position
  // again. If the position is already gone (closed another way),
  // the stale bracket is cancelled with the reason — never a
  // second close, never silent.
  fillBracketLeg: defineAction({
    description: "Fill one leg of the OCO bracket once against the live Coinbase spot: re-fetches the price server-side, verifies the named leg's touch, closes the whole BTC position at that price with the market close-all math, and removes the bracket so the other leg is cancelled in the same step. Reports filled / cancelled / not-yet-touched.",
    request: z.object({
      id: z.number().int().positive(),
      leg: z.enum(["take_profit", "stop_loss"]),
    }),
    response: z.object({
      filled: z.boolean(),
      cancelled: z.boolean(),
      message: z.string(),
      leg: z.enum(["take_profit", "stop_loss"]).nullable(),
      level: z.number().nullable(),
      price: z.number().nullable(),
      coins: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.bracketOrders)
        .where(eq(schema.bracketOrders.id, args.id));
      const bracket = rows[0];
      if (!bracket) {
        return {
          filled: false,
          cancelled: false,
          message: "",
          leg: null,
          level: null,
          price: null,
          coins: null,
        };
      }
      const level =
        args.leg === "take_profit" ? bracket.takeProfit : bracket.stopLoss;
      const base = { leg: args.leg, level };
      // The one price a fill may use: a fresh live Coinbase spot
      // read, taken here. No read, no fill — the bracket stays
      // active and the caller retries on the next live read.
      const price = await fetchBtcSpotPrice();
      if (price == null) {
        return { filled: false, cancelled: false, message: "", price: null, coins: null, ...base };
      }
      // The server's own read must have touched the named leg — a
      // stale or replayed client read can never force a fill.
      const touched =
        args.leg === "take_profit" ? price >= level : price <= level;
      if (!touched) {
        return { filled: false, cancelled: false, message: "", price, coins: null, ...base };
      }
      // Same anti-abuse cap as the market ticket: while it applies
      // the bracket stays active and the fill retries on a later read.
      const [recentTrades, recentDuelTrades] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duelTrades),
      ]);
      const tradesLastHour =
        recentTrades.filter((t) => Date.now() - t.createdAt.getTime() < 3600_000).length +
        recentDuelTrades.filter(
          (t) => t.side === "you" && Date.now() - t.createdAt.getTime() < 3600_000,
        ).length;
      if (tradesLastHour >= 60) {
        return { filled: false, cancelled: false, message: "", price, coins: null, ...base };
      }
      const legName = args.leg === "take_profit" ? "Take-profit" : "Stop-loss";
      const otherName = args.leg === "take_profit" ? "stop-loss" : "take-profit";
      const levelLabel = `$${level.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const priceLabel = `$${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) {
        return { filled: false, cancelled: false, message: "", price, coins: null, ...base };
      }
      // Claim first: the bracket row is gone before the close
      // writes, so the other leg is cancelled in this same step and
      // no second claim can ever execute this bracket again.
      await db
        .delete(schema.bracketOrders)
        .where(eq(schema.bracketOrders.id, bracket.id));
      const posRows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.symbol, "BTC"));
      const pos = posRows[0];
      if (!pos || pos.qty <= 0) {
        ctx.invalidateQueries();
        return {
          filled: false,
          cancelled: true,
          message: `Bracket cancelled — the live price touched your ${legName.toLowerCase()} ${levelLabel}, but there's no open BTC position left to close (it was closed another way), so nothing was sold and the other leg is cleared too.`,
          price,
          coins: null,
          ...base,
        };
      }
      // Second line of defense: the bracket only ever closes the
      // exact position it was set against. Every position-changing
      // trade already dissolves the bracket in its own step, so a
      // snapshot mismatch here means the position changed some
      // other way — cancel, never fill against a different position.
      if (
        Math.abs(pos.avgCost - bracket.entryPrice) > 0.005 ||
        Math.abs(pos.qty - bracket.qty) > 1e-8
      ) {
        ctx.invalidateQueries();
        return {
          filled: false,
          cancelled: true,
          message: `Bracket cancelled — your BTC position changed since this bracket was set (its entry or size no longer matches the position the bracket guarded), so nothing was sold and both legs are cleared. Set a fresh bracket on the position you hold now.`,
          price,
          coins: null,
          ...base,
        };
      }
      // Close the WHOLE position at the live price — the market
      // close-all math: credit = round(qty × live price) whole
      // coins, no fee.
      const credit = Math.round(pos.qty * price);
      if (credit <= 0) {
        ctx.invalidateQueries();
        return {
          filled: false,
          cancelled: true,
          message: `Bracket cancelled — your BTC position is worth less than 1 coin at the live price, so nothing was sold and both legs are cleared.`,
          price,
          coins: null,
          ...base,
        };
      }
      await db.delete(schema.positions).where(eq(schema.positions.id, pos.id));
      await db
        .update(schema.wallet)
        .set({ balance: w.balance + credit })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "trade_sell",
        amount: credit,
        label: `Bracket ${legName.toLowerCase()} filled — closed BTC for ${credit} coins @ ${priceLabel} (level ${levelLabel}); ${otherName} leg cancelled`,
      });
      await db.insert(schema.trades).values({
        symbol: "BTC",
        side: "sell",
        qty: pos.qty,
        price,
        note: `Bracket ${legName.toLowerCase()} · ${credit} coins out`,
      });
      const crownNote = await runCrownCheck(ctx, "sale_close");
      ctx.invalidateQueries();
      return {
        filled: true,
        cancelled: false,
        message: `${legName} filled — BTC touched ${levelLabel} and your whole position closed at the live price ${priceLabel} for ${credit} coins. The ${otherName} leg cancelled itself. ${w.balance + credit} free coins now.${crownNote ? ` ${crownNote}` : ""}`,
        price,
        coins: credit,
        ...base,
      };
    },
  }),

  // ---------- BTC/USD trailing stop (Trade tab) ----------
  // A sell-side trailing stop on the open BTC position: the stop
  // starts at live spot × (1 − trail), ratchets up only when the
  // live spot makes a new high since set, and never moves down.
  // High-water mark and stop persist server-side, so a reload
  // shows the ratcheted stop, never a reset one. Touch (live spot
  // at or below the stop) closes the WHOLE position at the real
  // live price exactly once — deleting the row IS the claim, same
  // market close-all math as the OCO bracket. One trailing stop
  // per position, and never alongside a bracket: the two create
  // actions refuse each other, so two exit systems never race.
  // Any other position-changing trade dissolves the stop in the
  // same step (clearPositionGuards); a cancelled stop never fires.

  getTrailingStop: defineAction({
    description: "Get the player's active trailing stop on the open BTC position (trail percent, high-water mark, current stop price, entry and qty snapshots, set time), or null when no trailing stop is set.",
    request: z.object({}),
    response: z.object({
      trailing_stop: z
        .object({
          id: z.number(),
          trail_pct: z.number(),
          high_water: z.number(),
          stop_price: z.number(),
          entry_price: z.number(),
          qty: z.number(),
          created_at: z.string(),
          updated_at: z.string(),
        })
        .nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trailingStops)
        .orderBy(asc(schema.trailingStops.id));
      const t = rows[0];
      if (!t) return { trailing_stop: null };
      return {
        trailing_stop: {
          id: t.id,
          trail_pct: t.trailPct,
          high_water: t.highWater,
          stop_price: t.stopPrice,
          entry_price: t.entryPrice,
          qty: t.qty,
          created_at: t.createdAt.toISOString(),
          updated_at: t.updatedAt.toISOString(),
        },
      };
    },
  }),

  createTrailingStop: defineAction({
    description: "Attach a sell-side trailing stop to the open BTC position: the initial stop is the live Coinbase spot times (1 minus the trail percent), then it ratchets up behind new highs and never moves down; a touch closes the whole position at the live price. One trailing stop per position, refused while an OCO bracket is active or with no open position.",
    request: z.object({
      trailPct: z.number().min(0.1).max(10),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const trailPct = Math.round(args.trailPct * 100) / 100;
      const posRows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.symbol, "BTC"));
      const pos = posRows[0];
      if (!pos || pos.qty <= 0) {
        return {
          ok: false,
          message:
            "No open BTC position — a trailing stop protects a position you're holding. Buy BTC first, then set the trailing stop. Nothing was set.",
        };
      }
      const existing = await db.select().from(schema.trailingStops);
      if (existing.length > 0) {
        return {
          ok: false,
          message:
            "This position already has a trailing stop — one trailing stop per position. Cancel it from the orders list first if you want a different trail. Nothing changed.",
        };
      }
      const bracket = await db.select().from(schema.bracketOrders);
      if (bracket.length > 0) {
        return {
          ok: false,
          message:
            "An OCO bracket already guards this position — a trailing stop and a bracket can't run at the same time. Cancel the bracket from the orders list first if you want a trailing stop instead. Nothing was set.",
        };
      }
      // The initial stop is set from the server's own live Coinbase
      // spot read — never a client-supplied price.
      const spot = await fetchBtcSpotPrice();
      if (spot == null) {
        return {
          ok: false,
          message:
            "Couldn't reach Coinbase for the live BTC price — a trailing stop is set from the live price, so nothing was set. Try again in a moment.",
        };
      }
      const stopPrice = Math.round(spot * (1 - trailPct / 100) * 100) / 100;
      const spotLabel = `$${spot.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const stopLabel = `$${stopPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      await db.insert(schema.trailingStops).values({
        trailPct,
        highWater: spot,
        stopPrice,
        entryPrice: pos.avgCost,
        qty: pos.qty,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Trailing stop set — ${trailPct}% trail from the live price ${spotLabel}, so your stop starts at ${stopLabel}. It follows price up and never moves down; if BTC falls ${trailPct}% from its high since now, the whole position sells at the live price.`,
      };
    },
  }),

  deleteTrailingStop: defineAction({
    description: "Cancel the active trailing stop by id. The stop clears at once and can never fire.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trailingStops)
        .where(eq(schema.trailingStops.id, args.id));
      const t = rows[0];
      if (!t) {
        return { ok: false, message: "That trailing stop is already gone." };
      }
      await db
        .delete(schema.trailingStops)
        .where(eq(schema.trailingStops.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Trailing stop cancelled — the ${t.trailPct}% trail (stop $${t.stopPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}) is cleared and will never fire.`,
      };
    },
  }),

  // The ratchet claim: the app calls this when its live spot read
  // passes the stored high-water mark. The server trusts nothing
  // the client sends about price — it re-fetches the live spot and
  // ratchets only when its own read is a new high, moving the stop
  // to high × (1 − trail) and persisting both. A read at or below
  // the high changes nothing; the stop never moves down.
  ratchetTrailingStop: defineAction({
    description: "Ratchet the trailing stop up behind a new live high: re-fetches the Coinbase spot server-side and, only when it beats the stored high-water mark, raises the high-water mark and the stop (high times 1 minus trail percent) and persists both. Never moves the stop down.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      ratcheted: z.boolean(),
      high_water: z.number().nullable(),
      stop_price: z.number().nullable(),
      price: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trailingStops)
        .where(eq(schema.trailingStops.id, args.id));
      const t = rows[0];
      if (!t) {
        return { ratcheted: false, high_water: null, stop_price: null, price: null };
      }
      const price = await fetchBtcSpotPrice();
      if (price == null) {
        return { ratcheted: false, high_water: t.highWater, stop_price: t.stopPrice, price: null };
      }
      if (price <= t.highWater) {
        return { ratcheted: false, high_water: t.highWater, stop_price: t.stopPrice, price };
      }
      const stopPrice = Math.round(price * (1 - t.trailPct / 100) * 100) / 100;
      await db
        .update(schema.trailingStops)
        .set({ highWater: price, stopPrice, updatedAt: new Date() })
        .where(eq(schema.trailingStops.id, t.id));
      ctx.invalidateQueries();
      return { ratcheted: true, high_water: price, stop_price: stopPrice, price };
    },
  }),

  // The touch claim, mirroring fillBracketLeg: the app calls this
  // when its live spot read is at or below the stop. The server
  // re-fetches the live spot itself: a read above the high-water
  // mark ratchets instead of filling; a read above the stop is
  // not-yet-touched; a read at or below the stop deletes the row
  // (the claim — exactly once, a second claim finds nothing) and
  // closes the whole position at that live price with the market
  // close-all math. A position already gone or changed since set
  // cancels the stop with the reason — never a second close.
  fillTrailingStop: defineAction({
    description: "Fill the trailing stop once against the live Coinbase spot: re-fetches the price server-side, ratchets instead if it made a new high, and when the price is at or below the stop closes the whole BTC position at that price with the market close-all math and removes the stop. Reports filled / cancelled / not-yet-touched.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      filled: z.boolean(),
      cancelled: z.boolean(),
      message: z.string(),
      stop_price: z.number().nullable(),
      price: z.number().nullable(),
      coins: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trailingStops)
        .where(eq(schema.trailingStops.id, args.id));
      const t = rows[0];
      if (!t) {
        return {
          filled: false,
          cancelled: false,
          message: "",
          stop_price: null,
          price: null,
          coins: null,
        };
      }
      const base = { stop_price: t.stopPrice };
      const price = await fetchBtcSpotPrice();
      if (price == null) {
        return { filled: false, cancelled: false, message: "", price: null, coins: null, ...base };
      }
      // A new high ratchets the stop up — it can never also be a
      // touch, because the stop sits a full trail below the high.
      if (price > t.highWater) {
        const stopPrice = Math.round(price * (1 - t.trailPct / 100) * 100) / 100;
        await db
          .update(schema.trailingStops)
          .set({ highWater: price, stopPrice, updatedAt: new Date() })
          .where(eq(schema.trailingStops.id, t.id));
        ctx.invalidateQueries();
        return { filled: false, cancelled: false, message: "", price, coins: null, stop_price: stopPrice };
      }
      if (price > t.stopPrice) {
        return { filled: false, cancelled: false, message: "", price, coins: null, ...base };
      }
      // Same anti-abuse cap as the market ticket and bracket fill.
      const [recentTrades, recentDuelTrades] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duelTrades),
      ]);
      const tradesLastHour =
        recentTrades.filter((x) => Date.now() - x.createdAt.getTime() < 3600_000).length +
        recentDuelTrades.filter(
          (x) => x.side === "you" && Date.now() - x.createdAt.getTime() < 3600_000,
        ).length;
      if (tradesLastHour >= 60) {
        return { filled: false, cancelled: false, message: "", price, coins: null, ...base };
      }
      const stopLabel = `$${t.stopPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const priceLabel = `$${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) {
        return { filled: false, cancelled: false, message: "", price, coins: null, ...base };
      }
      // Claim first: the row is gone before the close writes, so
      // no second claim can ever execute this stop again.
      await db
        .delete(schema.trailingStops)
        .where(eq(schema.trailingStops.id, t.id));
      const posRows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.symbol, "BTC"));
      const pos = posRows[0];
      if (!pos || pos.qty <= 0) {
        ctx.invalidateQueries();
        return {
          filled: false,
          cancelled: true,
          message: `Trailing stop cancelled — BTC fell to your stop ${stopLabel}, but there's no open BTC position left to close (it was closed another way), so nothing was sold.`,
          price,
          coins: null,
          ...base,
        };
      }
      if (
        Math.abs(pos.avgCost - t.entryPrice) > 0.005 ||
        Math.abs(pos.qty - t.qty) > 1e-8
      ) {
        ctx.invalidateQueries();
        return {
          filled: false,
          cancelled: true,
          message: `Trailing stop cancelled — your BTC position changed since this stop was set (its entry or size no longer matches the position the stop guarded), so nothing was sold. Set a fresh trailing stop on the position you hold now.`,
          price,
          coins: null,
          ...base,
        };
      }
      const credit = Math.round(pos.qty * price);
      if (credit <= 0) {
        ctx.invalidateQueries();
        return {
          filled: false,
          cancelled: true,
          message: `Trailing stop cancelled — your BTC position is worth less than 1 coin at the live price, so nothing was sold.`,
          price,
          coins: null,
          ...base,
        };
      }
      await db.delete(schema.positions).where(eq(schema.positions.id, pos.id));
      await db
        .update(schema.wallet)
        .set({ balance: w.balance + credit })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "trade_sell",
        amount: credit,
        label: `Trailing stop filled — closed BTC for ${credit} coins @ ${priceLabel} (${t.trailPct}% trail, stop ${stopLabel})`,
      });
      await db.insert(schema.trades).values({
        symbol: "BTC",
        side: "sell",
        qty: pos.qty,
        price,
        note: `Trailing stop · ${credit} coins out`,
      });
      const crownNote = await runCrownCheck(ctx, "sale_close");
      ctx.invalidateQueries();
      return {
        filled: true,
        cancelled: false,
        message: `Trailing stop filled — BTC fell ${t.trailPct}% from its high to your stop ${stopLabel} and your whole position closed at the live price ${priceLabel} for ${credit} coins. ${w.balance + credit} free coins now.${crownNote ? ` ${crownNote}` : ""}`,
        price,
        coins: credit,
        ...base,
      };
    },
  }),

  // ---------- Chart drawings (Trade tab) ----------
  // Horizontal rays and trendlines anchored to real candle closes
  // (time + price), persisted server-side, max 5. A local chart
  // job only: drawings place no orders and move no coins, and no
  // trade, duel, or coin code path ever reads them.

  getChartDrawings: defineAction({
    description: "Get the player's saved chart drawings (horizontal rays and trendlines with time and price anchors), oldest first. Drawings are chart annotations only — they place no orders and move no coins.",
    request: z.object({}),
    response: z.object({
      drawings: z.array(
        z.object({
          id: z.number(),
          kind: z.enum(["ray", "trendline"]),
          t1: z.number(),
          p1: z.number(),
          t2: z.number().nullable(),
          p2: z.number().nullable(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.chartDrawings)
        .orderBy(asc(schema.chartDrawings.id));
      return {
        drawings: rows.map((d) => ({
          id: d.id,
          kind: d.kind,
          t1: d.t1,
          p1: d.p1,
          t2: d.t2,
          p2: d.p2,
          created_at: d.createdAt.toISOString(),
        })),
      };
    },
  }),

  createChartDrawing: defineAction({
    description: "Save one chart drawing anchored to real candle closes: a horizontal ray (one time and price anchor, runs right) or a trendline (two anchors, extended right). Max 5 drawings; a sixth is refused. Drawings place no orders and move no coins.",
    request: z.object({
      kind: z.enum(["ray", "trendline"]),
      t1: z.number().int().positive(),
      p1: z.number().positive().max(10_000_000),
      t2: z.number().int().positive().optional(),
      p2: z.number().positive().max(10_000_000).optional(),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.chartDrawings);
      if (rows.length >= 5) {
        return {
          ok: false,
          message:
            "You already have 5 drawings — that's the max. Delete one from the Draw list (or tap its tag on the chart) before drawing another. Nothing was added.",
        };
      }
      const p1 = Math.round(args.p1 * 100) / 100;
      const p1Label = `$${p1.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      if (args.kind === "trendline") {
        if (args.t2 == null || args.p2 == null) {
          return {
            ok: false,
            message: "A trendline needs two candle anchors — tap a second candle to finish it. Nothing was added.",
          };
        }
        if (args.t2 === args.t1) {
          return {
            ok: false,
            message: "Those are the same candle — a trendline needs two different candles. Tap another candle. Nothing was added.",
          };
        }
        const p2 = Math.round(args.p2 * 100) / 100;
        const p2Label = `$${p2.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        await db.insert(schema.chartDrawings).values({
          kind: "trendline",
          t1: args.t1,
          p1,
          t2: args.t2,
          p2,
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          message: `Trendline drawn through ${p1Label} and ${p2Label}, extended right. Drawing only — no order placed, no coins moved.`,
        };
      }
      await db.insert(schema.chartDrawings).values({
        kind: "ray",
        t1: args.t1,
        p1,
        t2: null,
        p2: null,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Horizontal ray drawn at ${p1Label}, running right from that candle. Drawing only — no order placed, no coins moved.`,
      };
    },
  }),

  deleteChartDrawing: defineAction({
    description: "Delete one saved chart drawing by id. The line clears from the chart at once, and its cross alert (if set) is deleted with it.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.chartDrawings)
        .where(eq(schema.chartDrawings.id, args.id));
      const d = rows[0];
      if (!d) {
        return { ok: false, message: "That drawing is already gone." };
      }
      const linked = await db
        .select()
        .from(schema.priceAlerts)
        .where(eq(schema.priceAlerts.drawingId, d.id));
      await db
        .delete(schema.priceAlerts)
        .where(eq(schema.priceAlerts.drawingId, d.id));
      await db
        .delete(schema.chartDrawings)
        .where(eq(schema.chartDrawings.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `${d.kind === "ray" ? "Horizontal ray" : "Trendline"} at $${d.p1.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} deleted.${linked.length > 0 ? " Its cross alert was deleted too — it won't fire." : ""}`,
      };
    },
  }),

  clearChartDrawings: defineAction({
    description: "Delete every saved chart drawing at once, with any drawing cross alerts on them. The chart lines all clear; no orders or coins are affected.",
    request: z.object({}),
    response: okResponse,
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.chartDrawings);
      if (rows.length === 0) {
        return { ok: false, message: "No drawings to clear." };
      }
      const linkedAlerts = await db
        .select()
        .from(schema.priceAlerts)
        .where(sql`${schema.priceAlerts.drawingId} IS NOT NULL`);
      await db
        .delete(schema.priceAlerts)
        .where(sql`${schema.priceAlerts.drawingId} IS NOT NULL`);
      await db.delete(schema.chartDrawings);
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `All ${rows.length} drawing${rows.length === 1 ? "" : "s"} cleared from the chart.${linkedAlerts.length > 0 ? ` ${linkedAlerts.length} drawing cross alert${linkedAlerts.length === 1 ? " was" : "s were"} deleted too — ${linkedAlerts.length === 1 ? "it" : "they"} won't fire.` : ""}`,
      };
    },
  }),


  // ---------- Chart note pins (Trade tab) ----------
  // The player's own words pinned to one candle (time + the close
  // the scrub readout showed), persisted server-side, max 10 notes
  // of 80 characters each. Annotations only: notes place no
  // orders, move no coins, and no trade, duel, or scoring code
  // path ever reads them. The 80-char cap is enforced in the
  // handlers (not the request schema) so a refusal can name the
  // exact character count the player sent.

  getChartNotes: defineAction({
    description: "Get the player's saved chart note pins (note text with its candle time and price anchor), oldest first. Notes are chart annotations only — they place no orders and move no coins.",
    request: z.object({}),
    response: z.object({
      notes: z.array(
        z.object({
          id: z.number(),
          anchor_t: z.number(),
          anchor_price: z.number(),
          text: z.string(),
          created_at: z.string(),
          updated_at: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.chartNotes)
        .orderBy(asc(schema.chartNotes.id));
      return {
        notes: rows.map((n) => ({
          id: n.id,
          anchor_t: n.anchorT,
          anchor_price: n.anchorPrice,
          text: n.text,
          created_at: n.createdAt.toISOString(),
          updated_at: n.updatedAt.toISOString(),
        })),
      };
    },
  }),

  createChartNote: defineAction({
    description: "Pin one chart note (the player's own words, up to 80 characters) to a candle's time and close price. Max 10 notes; an eleventh is refused, and a note over 80 characters is refused naming its count. Notes place no orders and move no coins.",
    request: z.object({
      anchorT: z.number().int().positive(),
      anchorPrice: z.number().positive().max(10_000_000),
      text: z.string().max(500),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      id: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const text = args.text.trim();
      if (text.length === 0) {
        return {
          ok: false,
          message: "Write the note first — an empty note can't be pinned. Nothing was saved.",
          id: null,
        };
      }
      if (text.length > 80) {
        return {
          ok: false,
          message: `That note is ${text.length} characters — chart notes cap at 80. Trim ${text.length - 80} character${text.length - 80 === 1 ? "" : "s"} and save again. Nothing was saved.`,
          id: null,
        };
      }
      const rows = await db.select().from(schema.chartNotes);
      if (rows.length >= 10) {
        return {
          ok: false,
          message:
            "You already have 10 chart notes — that's the max, so the chart stays readable. Delete one from My Levels (or tap its gold pin) before pinning another. Nothing was saved.",
          id: null,
        };
      }
      const anchorPrice = Math.round(args.anchorPrice * 100) / 100;
      const inserted = await db
        .insert(schema.chartNotes)
        .values({ anchorT: args.anchorT, anchorPrice, text })
        .returning({ id: schema.chartNotes.id });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Note pinned at $${anchorPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} — ${rows.length + 1} of 10 notes used. Notes move no coins and place no orders.`,
        id: inserted[0]?.id ?? null,
      };
    },
  }),

  updateChartNote: defineAction({
    description: "Edit the text of one saved chart note pin (up to 80 characters; over the cap is refused naming the count). The candle time and price anchor never move. Notes place no orders and move no coins.",
    request: z.object({
      id: z.number().int().positive(),
      text: z.string().max(500),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const text = args.text.trim();
      if (text.length === 0) {
        return {
          ok: false,
          message: "Write the note first — an empty note can't be saved. Delete the pin instead if you want it gone. Nothing changed.",
        };
      }
      if (text.length > 80) {
        return {
          ok: false,
          message: `That note is ${text.length} characters — chart notes cap at 80. Trim ${text.length - 80} character${text.length - 80 === 1 ? "" : "s"} and save again. Nothing changed.`,
        };
      }
      const rows = await db
        .select()
        .from(schema.chartNotes)
        .where(eq(schema.chartNotes.id, args.id));
      const note = rows[0];
      if (!note) {
        return { ok: false, message: "That note is already gone — nothing to edit." };
      }
      await db
        .update(schema.chartNotes)
        .set({ text, updatedAt: new Date() })
        .where(eq(schema.chartNotes.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Note updated — still pinned at $${note.anchorPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. Notes move no coins and place no orders.`,
      };
    },
  }),

  deleteChartNote: defineAction({
    description: "Delete one saved chart note pin by id. Its gold marker and My Levels row clear together; no orders or coins are affected.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.chartNotes)
        .where(eq(schema.chartNotes.id, args.id));
      const note = rows[0];
      if (!note) {
        return { ok: false, message: "That note is already gone." };
      }
      await db
        .delete(schema.chartNotes)
        .where(eq(schema.chartNotes.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Note deleted — the gold pin at $${note.anchorPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} is off the chart.`,
      };
    },
  }),

  // ---------- League activity feed (League tab) ----------
  // Read-only derivation: duel results, standings rank changes,
  // badge/trophy unlocks, and streak milestones, newest first. No
  // row is written and no game state changes — the feed is the
  // record, re-read. See the derivation notes above BOT_LEAGUE_CARDS.
  getLeagueActivity: defineAction({
    description: "Derive the League activity feed from the real record: completed-duel results, standings rank changes, badge and trophy unlocks, and streak milestones for the player and the bot rivals, newest first. Read-only; every entry traces to a stored duel, ledger row, trade, or streak record.",
    request: z.object({}),
    response: leagueActivityResponse,
    async handler(ctx): Promise<LeagueActivityResponse> {
      const db = ctx.db<typeof schema>();
      const [walletRows, duelRows, tradeRows, txnRows, saveRows, pickRows] =
        await Promise.all([
          db.select().from(schema.wallet),
          db.select().from(schema.duels).orderBy(asc(schema.duels.id)),
          db.select().from(schema.trades).orderBy(asc(schema.trades.id)),
          db
            .select()
            .from(schema.walletTxns)
            .orderBy(asc(schema.walletTxns.id)),
          db
            .select()
            .from(schema.streakSaves)
            .orderBy(asc(schema.streakSaves.id)),
          db
            .select()
            .from(schema.dailyPicks)
            .orderBy(asc(schema.dailyPicks.id)),
        ]);
      const now = Date.now();
      const entries: LeagueEntry[] = [];
      const push = (e: LeagueEntry) => {
        // The feed never shows a future event: every timestamp comes
        // from a stored row, and anything past "now" is dropped.
        if (new Date(e.at).getTime() <= now) entries.push(e);
      };

      const completed = duelRows.filter(
        (d) => d.status === "completed" && d.completedAt != null && d.winner != null,
      );
      const deltaOf = (d: (typeof completed)[number]) =>
        d.kind === "comeback" ? 0 : d.winner === "you" ? 25 : -15;

      // --- Duel results + the rank replay ---------------------------
      // Anchor: the replay starts at the MMR the recorded settle
      // deltas imply and ends exactly on the wallet's stored MMR,
      // so every replayed rank is a rank the standings table held.
      const startMmr =
        (walletRows[0]?.mmr ?? 1000) -
        completed.reduce((s, d) => s + deltaOf(d), 0);
      let mmr = startMmr;
      let ranks = leagueRanks(mmr);
      for (const d of completed) {
        const completedAt = d.completedAt;
        if (!completedAt) continue;
        const at = completedAt.toISOString();
        const pot = d.wager + d.opponentEscrow;
        const fmtFeedPts = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(1)}`;
        const score =
          d.yourPoints != null && d.oppPoints != null
            ? `Final points ${fmtFeedPts(d.yourPoints)} – ${fmtFeedPts(d.oppPoints)} · `
            : d.yourScore != null && d.oppScore != null
              ? `Final ${d.yourScore} – ${d.oppScore} · `
              : "";
        push({
          id: `duel-${d.id}`,
          kind: "duel",
          at,
          headline:
            d.winner === "you" ? `You beat ${d.opponent}` : `${d.opponent} beat you`,
          detail:
            d.kind === "comeback"
              ? d.winner === "you"
                ? d.payoutCoins === 0
                  ? `${score}Comeback room win · paid-win cap already banked, no coins · no MMR change`
                  : `${score}Comeback room win · +${d.payoutCoins ?? COMEBACK_WIN_COINS} coins · no MMR change`
                : `${score}Comeback room · free entry · no MMR change`
              : d.winner === "you"
                ? `${score}you took the ${pot}-coin pot · MMR +25`
                : `${score}${d.opponent} took the ${pot}-coin pot · MMR −15`,
          direction: null,
          duel_id: d.id,
          subject: d.opponent,
          badge_name: null,
          trophy_label: null,
        });
        mmr = Math.max(0, mmr + deltaOf(d));
        const next = leagueRanks(mmr);
        for (const [key, newRank] of next) {
          const oldRank = ranks.get(key);
          if (oldRank == null || oldRank === newRank) continue;
          const up = newRank < oldRank;
          if (key === "You") {
            push({
              id: `rank-${d.id}-you`,
              kind: "rank",
              at,
              headline: `You ${up ? "climbed" : "dropped"} to #${newRank}`,
              detail: `MMR ${mmr} after ${d.winner === "you" ? "beating" : "losing to"} ${d.opponent} · was #${oldRank} of ${next.size}`,
              direction: up ? "up" : "down",
              duel_id: d.id,
              subject: "you",
              badge_name: null,
              trophy_label: null,
            });
          } else {
            push({
              id: `rank-${d.id}-${key}`,
              kind: "rank",
              at,
              headline: `${key} ${up ? "climbed" : "dropped"} to #${newRank}`,
              detail: up
                ? `Moved ahead of you as your MMR fell to ${mmr} · was #${oldRank} of ${next.size}`
                : `You passed ${key} as your MMR hit ${mmr} · was #${oldRank} of ${next.size}`,
              direction: up ? "up" : "down",
              duel_id: d.id,
              subject: key,
              badge_name: null,
              trophy_label: null,
            });
          }
        }
        ranks = next;
      }

      // --- Badge + trophy unlocks -----------------------------------
      // Replay duel completions, BTC trades, and the ledger in time
      // order; a badge unlocks at the first event whose running
      // record satisfies it, a trophy at the duel that reaches its
      // win count. The ledger replays from zero — every balance
      // change in this game writes a ledger row, starter grant
      // included, so the running balance is the real balance.
      type ReplayEvent = {
        at: Date;
        order: number;
        id: number;
        kind: "duel" | "trade" | "txn";
        duel?: (typeof completed)[number];
        amount?: number;
      };
      const events: ReplayEvent[] = [];
      for (const d of completed) {
        if (d.completedAt) {
          events.push({ at: d.completedAt, order: 0, id: d.id, kind: "duel", duel: d });
        }
      }
      for (const t of tradeRows) {
        if (t.symbol.toUpperCase() === "BTC") {
          events.push({ at: t.createdAt, order: 1, id: t.id, kind: "trade" });
        }
      }
      for (const t of txnRows) {
        events.push({ at: t.createdAt, order: 2, id: t.id, kind: "txn", amount: t.amount });
      }
      events.sort(
        (a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order || a.id - b.id,
      );
      const stats: LeagueBadgeStats = {
        wins: 0,
        completed: 0,
        winRate: 0,
        btcTrades: 0,
        balance: 0,
        mmr: startMmr,
      };
      const unlockedBadges = new Set<string>();
      const unlockedTrophies = new Set<string>();
      for (const ev of events) {
        if (ev.kind === "duel" && ev.duel) {
          stats.completed++;
          if (ev.duel.winner === "you") stats.wins++;
          stats.winRate =
            stats.completed > 0 ? (stats.wins / stats.completed) * 100 : 0;
          stats.mmr = Math.max(0, stats.mmr + deltaOf(ev.duel));
        } else if (ev.kind === "trade") {
          stats.btcTrades++;
        } else if (ev.kind === "txn") {
          stats.balance += ev.amount ?? 0;
        }
        const atIso = ev.at.toISOString();
        for (const b of LEAGUE_BADGES) {
          if (unlockedBadges.has(b.name) || !b.test(stats)) continue;
          unlockedBadges.add(b.name);
          push({
            id: `badge-${b.name}`,
            kind: "badge",
            at: atIso,
            headline: `Badge unlocked — ${b.name}`,
            detail: b.req,
            direction: null,
            duel_id: ev.kind === "duel" ? (ev.duel?.id ?? null) : null,
            subject: "you",
            badge_name: b.name,
            trophy_label: null,
          });
        }
        if (ev.kind === "duel" && ev.duel) {
          for (const t of LEAGUE_TROPHIES) {
            if (unlockedTrophies.has(t.label) || stats.wins < t.need) continue;
            unlockedTrophies.add(t.label);
            push({
              id: `trophy-${t.label}`,
              kind: "trophy",
              at: atIso,
              headline: `Trophy earned — ${t.label}`,
              detail: `${t.need} duel win${t.need > 1 ? "s" : ""} on your record`,
              direction: null,
              duel_id: ev.duel.id,
              subject: "you",
              badge_name: null,
              trophy_label: t.label,
            });
          }
        }
      }

      // --- Streak milestones ----------------------------------------
      // Counted days = activity days (a trade or a duel that Detroit
      // day) + recorded freeze-save days + the current streak's one
      // bridgeable head gap, mirroring computeStreak's walk. A
      // milestone lands on the day one unbroken chain of counted
      // days first reached 7 / 30 / 100.
      const activityLatest = new Map<string, Date>();
      const noteActivity = (d: Date) => {
        const key = detroitDayKey(d);
        const prev = activityLatest.get(key);
        if (!prev || d.getTime() > prev.getTime()) activityLatest.set(key, d);
      };
      for (const t of tradeRows) noteActivity(t.createdAt);
      for (const d of duelRows) noteActivity(d.createdAt);
      const savedAt = new Map(saveRows.map((s) => [s.dayKey, s.createdAt]));
      const counted = new Set<string>([
        ...activityLatest.keys(),
        ...savedAt.keys(),
      ]);
      if (activityLatest.size > 0) {
        const todayKey = detroitDayKey(new Date());
        let cursor = todayKey;
        let gapHandled = false;
        for (let i = 0; i < 3660; i++) {
          if (counted.has(cursor) || cursor === todayKey) {
            cursor = addDaysKey(cursor, -1);
            continue;
          }
          if (gapHandled) break;
          const below = addDaysKey(cursor, -1);
          if (!activityLatest.has(below)) break;
          const gapWeek = weekStartKey(cursor);
          const weekSaveUsed = saveRows.some(
            (s) => weekStartKey(s.dayKey) === gapWeek,
          );
          if (weekSaveUsed) break; // at-risk gap: the missed day never counts
          counted.add(cursor); // the week's free freeze covers this miss
          gapHandled = true;
          cursor = below;
        }
      }
      const countedAsc = [...counted].sort();
      const chains: string[][] = [];
      let chain: string[] = [];
      for (const key of countedAsc) {
        const last = chain[chain.length - 1];
        if (last && addDaysKey(last, 1) === key) {
          chain.push(key);
        } else {
          if (chain.length > 0) chains.push(chain);
          chain = [key];
        }
      }
      if (chain.length > 0) chains.push(chain);
      for (const c of chains) {
        for (const m of STREAK_MILESTONES) {
          if (c.length < m) continue;
          const dayKey = c[m - 1];
          if (!dayKey) continue;
          // Timestamp from a real record: the milestone day's latest
          // activity, else the freeze save recorded for that day,
          // else the next counted day's activity.
          let at: Date | undefined =
            activityLatest.get(dayKey) ?? savedAt.get(dayKey);
          if (!at) {
            const nextKey = c[m];
            if (nextKey) at = activityLatest.get(nextKey);
          }
          if (!at) continue;
          push({
            id: `streak-${m}-${dayKey}`,
            kind: "streak",
            at: at.toISOString(),
            headline: `${m}-day streak`,
            detail: `Streak milestone — ${m} straight counted days with a trade or a duel`,
            direction: null,
            duel_id: null,
            subject: "you",
            badge_name: null,
            trophy_label: null,
          });
        }
      }

      // --- Daily Direction Pick results ----------------------------
      // A settled pick is a real stored event: the call the player
      // made, the two real Coinbase midnight prices it settled
      // against, and the coins it paid (or didn't). It lands in the
      // feed at its settlement instant — the morning after, when the
      // lazy settlement ran — exactly as the pick spec promises.
      for (const p of pickRows) {
        if (p.settledAt == null || p.outcome == null) continue;
        const won = p.correct === 1;
        const pct =
          p.referencePrice != null &&
          p.settlementPrice != null &&
          p.referencePrice > 0
            ? ((p.settlementPrice - p.referencePrice) / p.referencePrice) * 100
            : null;
        push({
          id: `pick-${p.dayKey}`,
          kind: "pick",
          at: p.settledAt.toISOString(),
          headline: won
            ? `Daily pick won — you called ${p.pick.toUpperCase()} · +${p.reward} coins`
            : `Daily pick missed — you called ${p.pick.toUpperCase()}, BTC went ${p.outcome}`,
          detail:
            p.referencePrice != null && p.settlementPrice != null
              ? `BTC $${p.referencePrice.toLocaleString("en-US", { maximumFractionDigits: 2 })} → $${p.settlementPrice.toLocaleString("en-US", { maximumFractionDigits: 2 })}${pct != null ? ` (${pct >= 0 ? "+" : "−"}${Math.abs(pct).toFixed(2)}%)` : ""} across ${p.dayKey} (midnight to midnight, Detroit)${won ? " · 10 coins paid by the house" : " · nothing lost — the pick is free"}`
              : `Settled for ${p.dayKey}${won ? " · 10 coins paid by the house" : " · nothing lost — the pick is free"}`,
          direction: null,
          duel_id: null,
          subject: "you",
          badge_name: null,
          trophy_label: null,
        });
      }

      // Newest first; at one instant the duel result leads, then its
      // rank moves, its unlocks, and streak news.
      const priority: Record<LeagueEntry["kind"], number> = {
        duel: 0,
        rank: 1,
        badge: 2,
        trophy: 3,
        streak: 4,
        pick: 5,
      };
      entries.sort(
        (a, b) =>
          new Date(b.at).getTime() - new Date(a.at).getTime() ||
          priority[a.kind] - priority[b.kind],
      );
      return { ok: true, entries: entries.slice(0, 60) };
    },
  }),

  // ---------- League Power Rankings (League tab) ----------
  // Read-only derivation over the full duel record: every league
  // player ranked by current strength (see the formula notes above
  // POWER_MIN_GAMES). No row is written, no coins move, and no duel
  // starts — opening the sheet only re-reads the record.
  getPowerRankings: defineAction({
    description: "Derive the League Power Rankings from finished duels only: each league player (you plus the six bot rivals, bots labeled) with games played, win %, average duel score, last-5 form, net coins per duel, and rank-based power points across those three categories; under 3 finished duels is provisional, void and live duels are excluded and counted as excluded. Read-only; moves no coins and starts no duel.",
    request: z.object({}),
    response: powerRankingsResponse,
    async handler(ctx): Promise<PowerRankingsResponse> {
      const db = ctx.db<typeof schema>();
      const { wallets } = await ensureTitleFoundation(ctx);
      const [walletRows, duelRows, player] = await Promise.all([
        db.select().from(schema.wallet),
        db.select().from(schema.duels).orderBy(asc(schema.duels.id)),
        playerCrownStack(ctx),
      ]);
      return powerRankings(duelRows, walletRows[0]?.mmr ?? 1000, {
        you: player.stack,
        bots: new Map(wallets.map((w) => [w.name, w.stack])),
      });
    },
  }),

  // ---------- League Record Book (League tab) ----------
  // The one read behind the League Record Book row and its sheet:
  // all-time category leaders (biggest pot won, best duel score,
  // longest win streak, closest duel, biggest blowout, most duel
  // wins) derived read-only from finished duels against the player
  // only. Writes nothing, moves no coins, starts no duel.
  getLeagueRecordBook: defineAction({
    description: "Derive the League Record Book from finished duels against the player only: all-time category leaders for biggest pot won, best duel score, longest win streak, closest duel and biggest blowout (final-score margins), and most duel wins — holder (bots labeled), value, date, and source duel per entry, ties listed per holder, unqualified categories omitted, void and live duels excluded and counted. Read-only; moves no coins and starts no duel.",
    request: z.object({}),
    response: leagueRecordBookResponse,
    async handler(ctx): Promise<LeagueRecordBookResponse> {
      const db = ctx.db<typeof schema>();
      const [profileRows, duelRows] = await Promise.all([
        db.select().from(schema.playerProfile),
        db.select().from(schema.duels).orderBy(asc(schema.duels.id)),
      ]);
      const handle = profileRows[0]?.handle?.trim() || "You";
      return leagueRecordBook(duelRows, handle);
    },
  }),

  // ---------- Weekly Division Ladder (League tab) ----------
  // The one read behind the League Division row, its sheet, and the
  // division badge on the standings row + Profile card. Judges any
  // elapsed league week exactly once first (see
  // settleDivisionWeeks), then derives the running week's table
  // from the finished-duel record. Moves no coins, starts no duel.
  getDivisionState: defineAction({
    description: "Load the Weekly Division Ladder (Mon–Sun Detroit league week, Bronze to Diamond): your current division, this week's table (you plus the six labeled BOT house rivals, weekly points = best 5 finished-duel scores, bot points only from real finished duels against you, green promotion zone top 2 / red demotion zone bottom 2), the projected week-end move (only your division moves, one step max, and only with 3+ finished duels — a quiet week holds), and the dated judged-week history. Reading it judges any elapsed week exactly once; it moves no coins.",
    request: z.object({}),
    response: divisionStateResponse,
    async handler(ctx): Promise<DivisionStateResponse> {
      return loadDivisionState(ctx);
    },
  }),

  // ---------- Weekend Tournament Gauntlet (Battle tab) ----------
  // The bracket read: window/countdown, seeds (projected from the
  // Power Rankings before entry, the locked snapshot after), your
  // three-round path with real duel states, the awaiting seeded
  // rivals, last weekend's result, and your Gauntlet Champion
  // trophies. Reconciles expiry/advancement and the exactly-once
  // champion bonus safety net; otherwise moves no coins.
  getGauntletState: defineAction({
    description: "Load the Weekend Tournament Gauntlet: Fri–Sun Detroit window or countdown to Friday, the 8-slot bracket seeded from Power Rankings (your quarterfinal/semifinal/final path vs labeled bot seeds, other rivals awaiting — no bot-vs-bot results), your entry and round states, last weekend's result, and Gauntlet Champion trophies.",
    request: z.object({}),
    response: gauntletStateResponse,
    async handler(ctx): Promise<GauntletStateResponse> {
      return loadGauntletState(ctx);
    },
  }),

  // ---------- Week in the League recap (League tab) ----------
  // The read behind the League recap row + sheet: a completed
  // Mon–Sun Detroit week (most recent by default, earlier weeks
  // via week_key) derived read-only from finished duels, the
  // wallet ledger, Daily Picks, the streak, gauntlet entries, and
  // judged division history — gauntlet result, division outcome,
  // qualifying weekly awards only, your week line, and the
  // next-week preview. Writes nothing, moves no coins; lazy
  // judging stays with the division/gauntlet/pick reads.
  getWeekRecap: defineAction({
    description: "Load the Week in the League recap for a completed Mon–Sun Detroit week (most recent completed by default; pass week_key, a Monday day key, for an earlier completed week): that weekend's gauntlet result (or plain no-entry), the judged division outcome (or plainly none), weekly awards only when the finished-duel record qualifies them (Biggest Blowout, Closest Duel, Top Coin Mover, Most Duel Wins — bots labeled BOT, ties named), your duels W–L, ledger coins in/out/net for the week, Daily Pick record, current streak, and a next-week preview (season end, title defense due if any, next gauntlet Fri–Sun). Read-only; moves no coins and mutates nothing.",
    request: z.object({
      week_key: z.string().max(10).optional(),
    }),
    response: weekRecapResponse,
    async handler(ctx, args): Promise<WeekRecapResponse> {
      return loadWeekRecap(ctx, args.week_key);
    },
  }),

  // Enter this weekend's gauntlet — one entry per weekend, seeds
  // locked at entry, no coins moved (the fixed 25 stake escrows when
  // each round's duel starts). Refused before Friday, on a second
  // entry, or when the 25 stake breaks the quarter rule / free
  // coins — a refusal takes no entry, so refilling and entering
  // later the same weekend still works.
  enterGauntlet: defineAction({
    description: "Enter this weekend's Weekend Tournament Gauntlet (Fri–Sun Detroit, one entry per weekend): locks the Power Rankings seeding snapshot, moves no coins — the fixed 25-coin stake escrows when each round starts. Refused before Friday, on a second entry, or when 25 breaks the quarter rule or your free coins.",
    request: z.object({}),
    response: okResponse,
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = gauntletNow();
      const win = gauntletWindow(now);
      if (!win.isWeekend) {
        return {
          ok: false,
          message: `The Weekend Gauntlet opens Friday at 12:00 AM Detroit (${gauntletWeekendLabel(win.fridayKey)}) — entry isn't open yet. No coins moved.`,
        };
      }
      const existing = await db
        .select()
        .from(schema.gauntletEntries)
        .where(eq(schema.gauntletEntries.weekendKey, win.fridayKey));
      if (existing.length > 0) {
        const e = await reconcileGauntletEntry(ctx, existing[0]!, now.getTime());
        return {
          ok: false,
          message:
            e.status === "champion"
              ? `You're already this weekend's Gauntlet Champion (${gauntletWeekendLabel(win.fridayKey)}) — one entry per weekend, and yours took the title. The next gauntlet opens Friday.`
              : e.status === "eliminated"
                ? `Your gauntlet run already ended this weekend in the ${(GAUNTLET_ROUND_LABELS[e.eliminatedRound ?? 0] ?? "quarterfinal").toLowerCase()} — one entry per weekend. The next gauntlet opens Friday. No coins moved.`
                : e.status === "expired"
                  ? `This weekend's gauntlet entry already expired — one entry per weekend. The next gauntlet opens Friday. No coins moved.`
                  : `You're already entered in this weekend's gauntlet — one entry per weekend. Your ${(GAUNTLET_ROUND_LABELS[Math.min(e.currentRound, 2)] ?? "next round").toLowerCase()} is waiting in the bracket. No coins moved.`,
        };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      if (w.balance < GAUNTLET_STAKE) {
        return {
          ok: false,
          message: `The gauntlet stake is ${GAUNTLET_STAKE} coins a round — you have ${w.balance.toLocaleString()} free. Win a duel or sell BTC to refill; no entry was taken, so you can still enter this weekend once you can stake.`,
        };
      }
      if (!quarterRuleOk(w.balance, GAUNTLET_STAKE)) {
        return {
          ok: false,
          message: `Quarter rule: a ${GAUNTLET_STAKE}-coin stake needs ${quarterRequirement(GAUNTLET_STAKE).toLocaleString()} coins in your wallet (stake at most 25% of your wallet) — you have ${w.balance.toLocaleString()} free. No entry was taken; clear ${quarterRequirement(GAUNTLET_STAKE).toLocaleString()} free and enter any time before Sunday midnight Detroit.`,
        };
      }
      const { wallets } = await ensureTitleFoundation(ctx);
      const [profileRows, allDuels, player] = await Promise.all([
        db.select().from(schema.playerProfile),
        db.select().from(schema.duels).orderBy(asc(schema.duels.id)),
        playerCrownStack(ctx),
      ]);
      const handle = profileRows[0]?.handle?.trim() || "You";
      const seeds = gauntletSeeds(allDuels, w.mmr, handle, {
        you: player.stack,
        bots: new Map(wallets.map((x) => [x.name, x.stack])),
      });
      try {
        await db.insert(schema.gauntletEntries).values({
          weekendKey: win.fridayKey,
          status: "active",
          currentRound: 0,
          seeds: JSON.stringify(seeds),
        });
      } catch {
        return {
          ok: false,
          message: "You're already entered in this weekend's gauntlet — one entry per weekend. No coins moved.",
        };
      }
      const { opponents } = gauntletPath(seeds);
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Entered — Weekend Gauntlet ${gauntletWeekendLabel(win.fridayKey)}, seeds locked from the Power Rankings. Quarterfinal vs ${opponents[0]?.name ?? "the weakest seed"} (BOT, seed #${opponents[0]?.seed ?? "?"}), then ${opponents[1]?.name ?? "?"} (BOT), then top seed ${opponents[2]?.name ?? "?"} (BOT). ${GAUNTLET_STAKE} coins a round, pot ${GAUNTLET_POT}, +${GAUNTLET_CHAMPION_BONUS} house bonus for the title. No coins moved yet — the stake escrows when the quarterfinal starts.`,
      };
    },
  }),

  // Start the current round's Sprint duel: escrows exactly the fixed
  // 25 stake once (quarter rule + free coins + the bot's bank/stack
  // re-checked), the bot matches from its real stack, and the secret
  // pick opens in the existing duel room. A round already live
  // returns its duel instead of escrowing twice.
  playGauntletRound: defineAction({
    description: "Start your current Weekend Gauntlet round (quarterfinal, semifinal, or final) as a 3-minute Sprint duel vs the seeded bot rival: escrows exactly 25 coins once under the quarter rule, win takes the 50 pot, and the secret pick opens in the duel room. Rounds are sequential and playable Fri 12:00 AM – Sun 11:59 PM Detroit.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      duelId: z.number().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = gauntletNow();
      const win = gauntletWindow(now);
      if (!win.isWeekend) {
        return {
          ok: false,
          message: `The Weekend Gauntlet runs Friday 12:00 AM – Sunday 11:59 PM Detroit — it opens ${gauntletWeekendLabel(win.fridayKey)}. No coins moved.`,
          duelId: null,
        };
      }
      const rows = await db
        .select()
        .from(schema.gauntletEntries)
        .where(eq(schema.gauntletEntries.weekendKey, win.fridayKey));
      const found = rows[0];
      if (!found) {
        return {
          ok: false,
          message: "You haven't entered this weekend's gauntlet yet — enter first, then the quarterfinal opens. No coins moved.",
          duelId: null,
        };
      }
      const entry = await reconcileGauntletEntry(ctx, found, now.getTime());
      if (entry.status === "champion") {
        return {
          ok: false,
          message: `You're this weekend's Gauntlet Champion — the bracket is complete and the +${GAUNTLET_CHAMPION_BONUS} bonus already paid once. The next gauntlet opens Friday.`,
          duelId: null,
        };
      }
      if (entry.status === "eliminated") {
        return {
          ok: false,
          message: `Your gauntlet run ended in the ${(GAUNTLET_ROUND_LABELS[entry.eliminatedRound ?? 0] ?? "quarterfinal").toLowerCase()} — one entry per weekend. The next gauntlet opens Friday. No coins moved.`,
          duelId: null,
        };
      }
      if (entry.status === "expired") {
        return {
          ok: false,
          message: "This weekend's gauntlet run expired — one entry per weekend. The next gauntlet opens Friday. No coins moved.",
          duelId: null,
        };
      }
      const round = Math.min(entry.currentRound, 2);
      const label = GAUNTLET_ROUND_LABELS[round] ?? "Gauntlet";
      const linkedId = gauntletDuelIds(entry)[round] ?? null;
      if (linkedId != null) {
        const linked = await loadDuel(ctx, linkedId);
        if (linked && (linked.status === "open" || linked.status === "active")) {
          return {
            ok: true,
            message: `Your gauntlet ${label.toLowerCase()} vs ${linked.opponent} (BOT) is already live — back into the room. The ${GAUNTLET_STAKE}-coin stake escrowed once, when it started.`,
            duelId: linked.id,
          };
        }
      }
      const seeds = parseGauntletSeeds(entry.seeds);
      const { opponents } = gauntletPath(seeds);
      const opponent = opponents[round]?.name ?? "Nova";
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized.", duelId: null };
      if (w.balance < GAUNTLET_STAKE) {
        return {
          ok: false,
          message: `The ${label.toLowerCase()} stake is ${GAUNTLET_STAKE} coins — you have ${w.balance.toLocaleString()} free. Refill before Sunday midnight Detroit and the round is still yours. No coins moved.`,
          duelId: null,
        };
      }
      if (!quarterRuleOk(w.balance, GAUNTLET_STAKE)) {
        return {
          ok: false,
          message: `Quarter rule: a ${GAUNTLET_STAKE}-coin stake needs ${quarterRequirement(GAUNTLET_STAKE).toLocaleString()} coins in your wallet (stake at most 25% of your wallet) — you have ${w.balance.toLocaleString()} free. Clear it before Sunday midnight Detroit and the ${label.toLowerCase()} is still yours. No coins moved.`,
          duelId: null,
        };
      }
      const allDuels = await db.select().from(schema.duels);
      const bank = botBank(allDuels, opponent, detroitDayKey(now));
      if (bank.resting || bank.remaining < GAUNTLET_STAKE) {
        return {
          ok: false,
          message: `${opponent} (BOT) ${bank.resting ? "has a broken bank and rests until tomorrow" : `has ${bank.remaining} coins left in today's bank, under the ${GAUNTLET_STAKE}-coin stake`} — the ${label.toLowerCase()} waits for its bank to reset at midnight Detroit. No coins moved.`,
          duelId: null,
        };
      }
      const botStack = await botStackOf(ctx, opponent);
      if (botStack != null && botStack < GAUNTLET_STAKE) {
        return {
          ok: false,
          message: `${opponent} (BOT) has ${botStack.toLocaleString()} coins in its stack — it cannot cover the ${GAUNTLET_STAKE}-coin stake, so the ${label.toLowerCase()} can't start. No coins moved.`,
          duelId: null,
        };
      }
      await db
        .update(schema.wallet)
        .set({ balance: w.balance - GAUNTLET_STAKE })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "duel_entry",
        amount: -GAUNTLET_STAKE,
        label: `Weekend Gauntlet ${label.toLowerCase()} vs ${opponent} (BOT) — ${GAUNTLET_STAKE}-coin stake, pot ${GAUNTLET_POT}`,
      });
      const inserted = await db
        .insert(schema.duels)
        .values({
          opponent,
          wager: GAUNTLET_STAKE,
          durationLabel: "3 min sprint",
          status: "open",
          phase: "open",
          seriesId: null,
          gameNumber: 1,
          buyingPower: DUEL_BUYING_POWER,
          yourCash: DUEL_BUYING_POWER,
          oppCash: DUEL_BUYING_POWER,
          kind: "gauntlet",
          bountyCoins: 0,
          bountyHolder: null,
          acceptDeadlineAt: new Date(now.getTime() + 30_000),
        })
        .returning({ id: schema.duels.id });
      const duelId = inserted[0]?.id ?? null;
      if (duelId == null) {
        return { ok: false, message: "The gauntlet round didn't open — try again.", duelId: null };
      }
      const linkPatch =
        round === 0
          ? { qfDuelId: duelId }
          : round === 1
            ? { sfDuelId: duelId }
            : { finalDuelId: duelId };
      await db
        .update(schema.gauntletEntries)
        .set({ ...linkPatch, updatedAt: new Date() })
        .where(eq(schema.gauntletEntries.id, entry.id));
      const fresh = await loadDuel(ctx, duelId);
      const begun = fresh ? await beginSealedOpening(ctx, fresh) : null;
      if (!begun) {
        // Bot stack came up short between the check and the accept:
        // void the round and refund the stake in full — the round
        // replays, the entry stands.
        const walletNow = await db.select().from(schema.wallet);
        const wn = walletNow[0];
        if (wn) {
          await db
            .update(schema.wallet)
            .set({ balance: wn.balance + GAUNTLET_STAKE })
            .where(eq(schema.wallet.id, wn.id));
          await db.insert(schema.walletTxns).values({
            type: "duel_refund",
            amount: GAUNTLET_STAKE,
            label: `Weekend Gauntlet ${label.toLowerCase()} vs ${opponent} (BOT) cancelled — its stack couldn't cover the escrow, your stake refunded`,
          });
        }
        await db
          .update(schema.duels)
          .set({
            status: "void",
            phase: "done",
            resultReason: "cancelled",
            payoutCoins: GAUNTLET_STAKE,
            completedAt: new Date(),
          })
          .where(eq(schema.duels.id, duelId));
        ctx.invalidateQueries();
        return {
          ok: false,
          message: `${opponent} (BOT) couldn't cover the ${GAUNTLET_STAKE}-coin escrow from its stack, so the ${label.toLowerCase()} can't start. Your stake was refunded in full and the round can replay.`,
          duelId: null,
        };
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Weekend Gauntlet ${label.toLowerCase()} vs ${opponent} (BOT, seed #${opponents[round]?.seed ?? "?"}) — ${GAUNTLET_STAKE} coins each, pot ${GAUNTLET_POT}${round === 2 ? `, plus the +${GAUNTLET_CHAMPION_BONUS} house champion bonus and the trophy if you take the final` : ""}. Secret pick is live.`,
        duelId,
      };
    },
  }),

  // ---------- Trader Levels + XP (Profile) ----------
  // The one read behind the level ring/badge, the levels sheet, and
  // the level-up moment. XP and level are derived from the stored
  // record on every call (see computeTraderLevel) — the request
  // takes no numbers, so nothing a client sends can move XP. The
  // call also records any ladder unlocks the derived level has
  // earned (grantLevelUnlocks): cosmetics only, at price 0, with no
  // wallet or ledger write. `granted` names what this call unlocked
  // so the client can celebrate the exact items.
  getTraderLevel: defineAction({
    description: "Derive the player's Trader Level and XP from the real record (trades, duel wins, quest claims, quiz rounds aced, streak days) against the fixed Rookie-to-Legend ladder, and record any level-unlock cosmetics the record has earned — cosmetics only, never coins or power.",
    request: z.object({}),
    response: traderLevelResponse,
    async handler(ctx): Promise<TraderLevelResponse> {
      const info = await computeTraderLevel(ctx);
      const granted = await grantLevelUnlocks(ctx, info);
      return {
        ok: true,
        xp: info.xp,
        level: info.level,
        level_name: info.levelName,
        next_level: info.next?.level ?? null,
        next_level_name: info.next?.name ?? null,
        next_threshold: info.next?.threshold ?? null,
        xp_into_level: info.xpIntoLevel,
        xp_span: info.xpSpan,
        progress: info.progress,
        sources: info.sources,
        ladder: LEVEL_LADDER.map((r) => {
          const item = r.unlockItemId ? cosmeticById(r.unlockItemId) : undefined;
          return {
            level: r.level,
            name: r.name,
            threshold: r.threshold,
            unlock_item_id: r.unlockItemId,
            unlock_item_name: item?.name ?? null,
            reached: info.xp >= r.threshold,
          };
        }),
        granted,
      };
    },
  }),

  // ---------- Daily BTC Direction Pick (Home) ----------
  // One free pick per Detroit day: UP or DOWN on whether BTC closes
  // the day (midnight-to-midnight Detroit) above where it opened it.
  // Picks are accepted only before noon Detroit and can never be
  // changed or doubled — the stored row is the pick. Settlement is
  // lazy and server-owned: reading the pick state settles any due
  // pick against the real Coinbase hourly candles at the two
  // midnights (see settleDueDailyPicks), paying exactly 10 coins
  // through the ledger on a correct call and never debiting on a
  // miss. No stake ever leaves the wallet for a pick.
  getDailyPick: defineAction({
    description: "Load today's Daily BTC Direction Pick state (whether the free pick window is open, today's pick if made, and the pick history), settling any past pick whose Detroit day has closed against the real Coinbase midnight prices first — a correct call pays exactly 10 coins through the ledger, a miss pays and costs nothing.",
    request: z.object({}),
    response: dailyPickResponse,
    async handler(ctx): Promise<DailyPickResponse> {
      await settleDueDailyPicks(ctx);
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const todayKey = detroitDayKey(now);
      const hour = detroitHourNow(now);
      const rows = await db
        .select()
        .from(schema.dailyPicks)
        .orderBy(desc(schema.dailyPicks.id));
      const todayRow = rows.find((r) => r.dayKey === todayKey) ?? null;
      const history = rows
        .filter((r) => r.dayKey !== todayKey)
        .slice(0, 14);
      return {
        ok: true,
        message: "Daily pick loaded.",
        today_key: todayKey,
        detroit_hour: hour,
        can_pick: hour < 12 && todayRow == null,
        today: todayRow ? dailyPickToApi(todayRow) : null,
        history: history.map(dailyPickToApi),
      };
    },
  }),

  makeDailyPick: defineAction({
    description: "Make today's free Daily BTC Direction Pick (up or down on BTC's midnight-to-midnight Detroit close). Accepted only before noon Detroit, once per day, never changeable; no coins are staked or debited.",
    request: z.object({ pick: z.enum(["up", "down"]) }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // A read of the pick state settles due picks; making a pick
      // runs the same settlement first so yesterday's result (and
      // its 10 coins, if won) lands before today's call is stored.
      await settleDueDailyPicks(ctx);
      const now = new Date();
      const todayKey = detroitDayKey(now);
      const hour = detroitHourNow(now);
      if (hour >= 12) {
        return {
          ok: false,
          message:
            "Today's pick window closed at noon Detroit — the call locks at noon so it can't be made with half the day already known. A fresh pick opens at midnight.",
        };
      }
      const existing = await db
        .select()
        .from(schema.dailyPicks)
        .where(eq(schema.dailyPicks.dayKey, todayKey));
      if (existing.length > 0) {
        return {
          ok: false,
          message: `You already picked ${existing[0]!.pick.toUpperCase()} for today — one pick a day, and a pick can't be changed. It settles at midnight Detroit.`,
        };
      }
      // Capture the day's opening-midnight price from real Coinbase
      // candles now (it is already final — the day started hours
      // ago). If Coinbase is unreachable the pick still stands and
      // settlement fetches the same boundary price later.
      const openMs = detroitWallToUtcMs(todayKey, 0, 0);
      const reference = await fetchBtcPriceAtHour(Math.floor(openMs / 1000));
      await db.insert(schema.dailyPicks).values({
        dayKey: todayKey,
        pick: args.pick,
        pickedAt: now,
        referencePrice: reference,
      });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Pick locked in: ${args.pick.toUpperCase()} for today. It settles against the real Coinbase close at midnight Detroit — call it right and the house pays 10 coins; miss and you lose nothing.`,
      };
    },
  }),

  // ---------- Setup of the Day (Home) ----------
  // Read-only by construction: the day's setup is DERIVED on each
  // read from the fixed candle set (the 240 hourly Coinbase candles
  // that closed before today's Detroit midnight) and the player's
  // stored indicator settings — nothing is stored, so there is no
  // yesterday to serve, and no wallet / position / order / ledger
  // write exists anywhere on this path. A settings change re-derives
  // the cited readings from the same candles on the next read.
  getDailySetup: defineAction({
    description: "Load today's Setup of the Day: one computed BTC/USD trade idea (bias, entry zone, stop, target, and the exact RSI/EMA readings behind it) derived server-side from the real Coinbase hourly candles that closed before midnight Detroit and the player's live indicator settings. Read-only — opening it moves no coins, positions, or orders.",
    request: z.object({}),
    response: dailySetupResponse,
    async handler(ctx): Promise<DailySetupResponse> {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      const profileRows = await db.select().from(schema.playerProfile);
      const settings = profileRows[0]
        ? parseIndicatorSettings(profileRows[0].indicatorSettings)
        : DEFAULT_INDICATOR_SETTINGS;
      const openSec = Math.floor(detroitWallToUtcMs(todayKey, 0, 0) / 1000);
      const fetched = await fetchBtcCandlesWindow(
        new Date((openSec - SETUP_CANDLE_COUNT * 3600) * 1000).toISOString(),
        new Date(openSec * 1000).toISOString(),
      );
      // Only candles that opened before today's midnight belong to
      // the day's fixed set — the day's own candles never leak in.
      const candles = (fetched ?? []).filter((c) => c.t < openSec);
      const setup =
        candles.length >= 60 ? computeDailySetup(candles, settings) : null;
      if (!setup) {
        return {
          ok: false,
          message:
            "Couldn't reach Coinbase for the candles behind today's setup — it will be back when the candle feed is.",
          day_key: todayKey,
          setup: null,
        };
      }
      return { ok: true, message: "Today's setup.", day_key: todayKey, setup };
    },
  }),

  // ---------- Run it back (best-of-3 series) ----------
  // The result screen's main button. Starts the next game of the
  // best-of-3 series against the same bot rival at the same stake:
  // each game escrows its own stake, counts toward the 5/hour and
  // 3-games-per-opponent-per-24h caps, and goes straight into the
  // sealed opening (bot rivals accept instantly; the 30s accept
  // window is recorded for the human multiplayer build). A void game
  // replays at the same game number; once a series is decided (2
  // wins), Run it back opens a fresh series at game 1. A legacy duel
  // with no series becomes game 1 of its series retroactively — only
  // its series fields are stamped, its settled result never changes.
  // Champion Belt title fight (Phase 1): free best-of-3 vs the
  // holder when the shot is earned (3 straight wagered wins vs 2+
  // rivals, or #1 Power Ranking), or the player's defense vs the
  // named challenger while they hold the belt. No wager escrow from
  // either side; run-it-back carries the series games. Settlement
  // transfers/defends the belt (settleTitleSeries).
  createTitleFight: defineAction({
    description: "Start a Champion Belt title fight: free best-of-3 vs the belt holder when your shot is earned (3 straight wagered-duel wins vs 2+ rivals, or #1 Power Ranking), or your defense vs the named challenger while you hold the belt. No coins escrowed either side.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      duelId: z.number().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await expireDefenseIfDue(ctx);
      const { title } = await ensureTitleFoundation(ctx);
      const allDuels = await db.select().from(schema.duels);
      const liveTitle = allDuels.find(
        (d) => d.kind === "title" && (d.status === "open" || d.status === "active"),
      );
      if (liveTitle) {
        return {
          ok: false,
          message: `A title game vs ${liveTitle.opponent} (BOT) is already live — finish it first. Nothing was started.`,
          duelId: liveTitle.id,
        };
      }
      // A title series between games is still the same fight: never
      // open a fresh game 1 over it. Send the player back to the
      // last game, where Run it back starts the next one (the gold
      // Decider at 1–1).
      const titleGames = allDuels
        .filter((d) => d.kind === "title" && d.seriesId != null)
        .sort((a, b) => b.id - a.id);
      const lastTitleGame = titleGames[0];
      if (lastTitleGame) {
        const seriesGames = titleGames.filter(
          (d) => d.seriesId === lastTitleGame.seriesId,
        );
        const st = seriesState(seriesGames);
        if (!st.decided && lastTitleGame.status !== "open" && lastTitleGame.status !== "active") {
          return {
            ok: false,
            message: `Your title series vs ${lastTitleGame.opponent} (BOT) is live at ${st.yourWins}–${st.oppWins} — run it back for game ${st.nextGameNumber}${st.isDecider ? ", the Decider" : ""}. No new fight was started.`,
            duelId: lastTitleGame.id,
          };
        }
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized.", duelId: null };
      let opponent: string;
      let titleKind: "shot" | "defense";
      if (title.beltHolderKind === "you") {
        opponent = title.challengerName ?? (await nextChallenger(ctx, allDuels, w.mmr));
        titleKind = "defense";
      } else {
        const shot = titleShotProgress(allDuels, title.shotResetAfterDuelId, w.mmr);
        if (!shot.qualified) {
          return {
            ok: false,
            message: shot.needsDifferentRival
              ? `Title shot: ${shot.streak} straight wins, but all against one rival — beat a different rival to qualify (3 straight vs 2+ rivals, or #1 Power Ranking). ${title.beltHolderName} (BOT) holds the belt.`
              : `Title shot not earned yet: ${shot.progress}/3 — win 3 straight wagered duels against 2+ different rivals, or reach #1 Power Ranking. ${title.beltHolderName} (BOT) holds the belt.`,
            duelId: null,
          };
        }
        opponent = title.beltHolderName;
        titleKind = "shot";
      }
      const now = Date.now();
      const inserted = await db
        .insert(schema.duels)
        .values({
          opponent,
          wager: 0,
          durationLabel: "3 min sprint",
          status: "open",
          phase: "open",
          gameNumber: 1,
          buyingPower: DUEL_BUYING_POWER,
          yourCash: DUEL_BUYING_POWER,
          oppCash: DUEL_BUYING_POWER,
          kind: "title",
          titleKind,
          acceptDeadlineAt: new Date(now + 30_000),
        })
        .returning({ id: schema.duels.id });
      const duelId = inserted[0]?.id ?? null;
      if (duelId == null) return { ok: false, message: "The title fight didn't open — try again.", duelId: null };
      await db.update(schema.duels).set({ seriesId: `series-${duelId}` }).where(eq(schema.duels.id, duelId));
      const fresh = await loadDuel(ctx, duelId);
      if (fresh) await beginSealedOpening(ctx, fresh);
      ctx.invalidateQueries();
      return {
        ok: true,
        message: titleKind === "defense"
          ? `Belt defense vs ${opponent} (BOT) — free best-of-3, game 1. Secret pick is live.`
          : `Title fight vs ${opponent} (BOT), the House Champion — free best-of-3 for the Champion Belt, game 1. Secret pick is live.`,
        duelId,
      };
    },
  }),

  rematchDuel: defineAction({
    description: "Run it back: start the next game of the best-of-3 series vs the same bot rival at the same stake (gold Decider at 1–1; a decided series restarts at game 1). Escrows only the new stake and opens the sealed pick.",
    request: z.object({ duelId: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      duelId: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const src = await loadDuel(ctx, args.duelId);
      if (!src) {
        return { ok: false, message: "That duel isn't on the record anymore — nothing was started and no coins moved.", duelId: null };
      }
      if (src.status !== "completed" && src.status !== "void") {
        return {
          ok: false,
          message: `Run it back is for finished games — this one is still ${src.status}, so nothing was started and no coins moved.`,
          duelId: null,
        };
      }
      const now = Date.now();
      const allDuels = await db.select().from(schema.duels);
      const comeback = src.kind === "comeback";
      const titleGame = src.kind === "title";
      if (src.kind === "gauntlet") {
        // Gauntlet rounds are single bracket duels — the next round
        // (or next weekend) is the run-it-back, never a rematch.
        return {
          ok: false,
          message: "Gauntlet rounds don't run it back — the bracket is the series. Win and the next round opens in the bracket; lose and the run ends until next Friday. Nothing was started and no coins moved.",
          duelId: null,
        };
      }
      if (titleGame) {
        // A decided title series is over — the belt already moved (or
        // stayed). The next title fight is earned, not run back.
        const games = allDuels.filter(
          (d) => d.seriesId != null && d.seriesId === src.seriesId,
        );
        if (seriesState(games).decided) {
          return {
            ok: false,
            message: "That title series is decided and the belt is settled — earn the next shot (3 straight wins vs 2+ rivals, or #1 Power Ranking) or defend when due. Nothing was started.",
            duelId: null,
          };
        }
      }
      // Title games are earned and free: the hourly/opponent caps
      // never block a belt series from finishing.
      const refusal = titleGame
        ? null
        : duelCreationRefusal(allDuels, src.opponent, now, { skipOpponentCap: comeback });
      if (refusal) return { ok: false, message: refusal, duelId: null };
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized.", duelId: null };
      if (comeback) {
        const dayKey = detroitDayKey(new Date());
        if (w.balance >= COMEBACK_WALLET_UNDER) {
          return { ok: false, message: `Your wallet is back over ${COMEBACK_WALLET_UNDER} coins (${w.balance.toLocaleString()} free) — the Comeback room closes and the standard rooms are yours. Nothing was started.`, duelId: null };
        }
        if (comebackPaidWinsToday(allDuels, dayKey) >= COMEBACK_MAX_PAID_WINS_PER_DAY) {
          return { ok: false, message: `Comeback room done for today — ${COMEBACK_MAX_PAID_WINS_PER_DAY} paid wins banked. It reopens tomorrow. Nothing was started.`, duelId: null };
        }
        const bank = botBank(allDuels, src.opponent, dayKey);
        if (bank.resting || bank.remaining < COMEBACK_WIN_COINS) {
          return { ok: false, message: `${src.opponent}'s bank is ${bank.resting ? "broken — it rests until tomorrow" : `down to ${bank.remaining} coins today`}. Pick another rival. Nothing was started.`, duelId: null };
        }
      }
      if (src.wager > w.balance) {
        return {
          ok: false,
          message: `Run it back needs ${src.wager} coins for the new stake but your balance is ${w.balance} — nothing was started and no coins moved. Sell BTC or win a duel to refill.`,
          duelId: null,
        };
      }
      // Series bookkeeping. A cancelled room (void before accept)
      // never became a series game — running it back just opens a
      // fresh series.
      let seriesId = src.seriesId;
      let gameNumber = 1;
      let seriesLabel = "Game 1 of a new best-of-3 series";
      if (src.resultReason !== "cancelled") {
        if (!seriesId) {
          seriesId = `series-${src.id}`;
          await db
            .update(schema.duels)
            .set({ seriesId, gameNumber: 1 })
            .where(eq(schema.duels.id, src.id));
        }
        const games = allDuels.filter((d) => d.seriesId === seriesId || d.id === src.id);
        const state = seriesState(games);
        if (state.decided) {
          seriesId = null; // fresh series, stamped from the new duel id below
          gameNumber = 1;
          seriesLabel = `New best-of-3 series — ${state.seriesWinner === "you" ? "you" : src.opponent} took the last one ${state.yourWins}–${state.oppWins}`;
        } else {
          gameNumber = state.nextGameNumber;
          seriesLabel = state.isDecider
            ? `The Decider — series tied ${state.yourWins}–${state.oppWins}`
            : `Series game ${gameNumber} — you ${state.yourWins}, ${src.opponent} ${state.oppWins}`;
        }
      }
      let bounty: ReturnType<typeof bountyForNewDuel> = null;
      if (!comeback && !titleGame) {
        const check = standardCreationCheck(allDuels, src.opponent, src.wager, w.balance, await botStackOf(ctx, src.opponent));
        if ("refusal" in check) return { ok: false, message: check.refusal, duelId: null };
        bounty = check.bounty;
      }
      const escrowTotal = src.wager + (bounty?.holder === "you" ? bounty.coins : 0);
      if (escrowTotal > 0) {
        await db
          .update(schema.wallet)
          .set({ balance: w.balance - escrowTotal })
          .where(eq(schema.wallet.id, w.id));
        await db.insert(schema.walletTxns).values({
          type: "duel_entry",
          amount: -escrowTotal,
          label: `Run it back vs ${src.opponent} — ${seriesLabel.toLowerCase()} (${src.wager} coins)${bounty?.holder === "you" ? ` · includes your ${bounty.coins}-coin streak bounty escrow` : ""}`,
        });
      }
      const inserted = await db
        .insert(schema.duels)
        .values({
          opponent: src.opponent,
          wager: src.wager,
          durationLabel: "3 min sprint",
          status: "open",
          phase: "open",
          seriesId,
          gameNumber,
          buyingPower: DUEL_BUYING_POWER,
          yourCash: DUEL_BUYING_POWER,
          oppCash: DUEL_BUYING_POWER,
          kind: titleGame ? "title" : comeback ? "comeback" : "standard",
          titleKind: titleGame ? src.titleKind : null,
          bountyCoins: bounty?.coins ?? 0,
          bountyHolder: bounty?.holder ?? null,
          acceptDeadlineAt: new Date(now + 30_000),
        })
        .returning({ id: schema.duels.id });
      const newId = inserted[0]?.id ?? null;
      if (newId == null) {
        return { ok: false, message: "The next game didn't open — try again.", duelId: null };
      }
      if (!seriesId) {
        await db
          .update(schema.duels)
          .set({ seriesId: `series-${newId}` })
          .where(eq(schema.duels.id, newId));
      }
      const fresh = await loadDuel(ctx, newId);
      const begun = fresh ? await beginSealedOpening(ctx, fresh) : null;
      if (!begun) {
        // Bot stack came up short between the check and the accept:
        // void the new game and refund your escrow in full.
        if (escrowTotal > 0) {
          const walletNow = await db.select().from(schema.wallet);
          const wn = walletNow[0];
          if (wn) {
            await db.update(schema.wallet).set({ balance: wn.balance + escrowTotal }).where(eq(schema.wallet.id, wn.id));
            await db.insert(schema.walletTxns).values({
              type: "duel_refund",
              amount: escrowTotal,
              label: `Run it back vs ${src.opponent} cancelled — its stack couldn't cover the escrow, your stake refunded`,
            });
          }
        }
        await db.update(schema.duels).set({ status: "void", phase: "done", resultReason: "cancelled", payoutCoins: escrowTotal, completedAt: new Date() }).where(eq(schema.duels.id, newId));
        ctx.invalidateQueries();
        const stack = await botStackOf(ctx, src.opponent);
        return {
          ok: false,
          message: `${src.opponent} (BOT) has ${(stack ?? 0).toLocaleString()} coins in its stack — it cannot cover the ${src.wager}-coin stake, so the next game can't start. Your escrow was refunded in full.`,
          duelId: null,
        };
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: titleGame
          ? `Run it back — ${seriesLabel}. Title fight vs ${src.opponent} (BOT), free best-of-3 for the belt. Secret pick is live.`
          : comeback
            ? `Run it back — Comeback room vs ${src.opponent}, free entry, win pays ${COMEBACK_WIN_COINS} coins, no MMR at stake. Secret pick is live.`
            : `Run it back — ${seriesLabel}. You vs ${src.opponent}, ${src.wager} coins each, pot ${src.wager * 2}${bounty ? bounty.holder === "opponent" ? `, plus ${src.opponent}'s ${bounty.coins}-coin bounty` : `, plus your ${bounty.coins}-coin bounty escrow` : ""}. Only the new stake was charged; secret pick is live.`,
        duelId: newId,
      };
    },
  }),

  // ---------- Trade Journal (Trade tab, trade-history header) ----------
  // The realized-P&L scorecard: a pure read over the full trade
  // record + wallet ledger (see computeTradeJournal). No write
  // path exists on this action — opening the journal, filtering
  // it, and tapping through to a Coach's Review move no coins.
  getTradeJournal: defineAction({
    description: "Load the Trade Journal realized-P&L scorecard: closed BTC trades FIFO-matched to their buys (the Coach's Review walk) with coin amounts from the wallet ledger — win rate, profit factor, average, best/worst closed trade, per-Detroit-day realized P&L, and the closed-trade list, each close carrying its saved setup tag / plan-followed / mood / note. Also returns By-setup and plan-followed-vs-not groups (count, win rate, net coins), locked with null aggregates until a group has 3 tagged closes. Scorecard aggregates stay null until 3 closed trades exist; open BTC is excluded. Read-only — moves no coins.",
    request: z.object({}),
    response: tradeJournalResponse,
    async handler(ctx): Promise<TradeJournalResponse> {
      const db = ctx.db<typeof schema>();
      const [tradeRows, txnRows, positionRows, tagRows] = await Promise.all([
        db.select().from(schema.trades).orderBy(asc(schema.trades.id)),
        db.select().from(schema.walletTxns).orderBy(asc(schema.walletTxns.id)),
        db.select().from(schema.positions),
        db.select().from(schema.journalTradeTags),
      ]);
      const hasOpenBtc = positionRows.some(
        (p) => p.symbol.toUpperCase() === "BTC" && p.qty > 0,
      );
      return computeTradeJournal(tradeRows, txnRows, hasOpenBtc, tagRows);
    },
  }),
  // Tag (or re-tag) one closed trade in the Journal: setup from the
  // fixed list, plan followed yes/no, mood from the fixed list, and
  // a note capped at 140 characters. The request schema refuses any
  // value outside the lists and any note over the cap — nothing is
  // stored on a refused save. The sell_id must be a real FIFO
  // closed trade on the record. Writes only journal_trade_tags:
  // wallet, ledger, trades, and P&L are never touched.
  saveJournalTag: defineAction({
    description: "Save the player's Journal tag on one closed BTC trade (by its sell trade id): setup tag (Trend Follow / Breakout / Dip Buy / Range / News Move / Gut Call), plan followed yes/no, mood (Calm / Confident / FOMO / Tilted / Bored), and a note up to 140 characters. Values outside the fixed lists and notes over the cap are refused and nothing is stored. Annotation only — moves no coins and never rewrites P&L, wallet, or ledger.",
    request: z.object({
      sell_id: z.number().int().positive(),
      setup_tag: z.enum(JOURNAL_SETUP_TAGS),
      plan_followed: z.boolean(),
      mood: z.enum(JOURNAL_MOODS),
      note: z.string().trim().max(JOURNAL_NOTE_MAX),
    }),
    response: z.object({
      ok: z.literal(true),
      sell_id: z.number(),
      setup_tag: z.enum(JOURNAL_SETUP_TAGS),
      plan_followed: z.boolean(),
      mood: z.enum(JOURNAL_MOODS),
      note: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [tradeRows, txnRows] = await Promise.all([
        db.select().from(schema.trades).orderBy(asc(schema.trades.id)),
        db.select().from(schema.walletTxns).orderBy(asc(schema.walletTxns.id)),
      ]);
      // Full slice list (uncapped): the sell must be a real FIFO
      // closed trade on the record — an unmatched sell or a buy
      // id cannot be tagged.
      const journal = computeTradeJournal(tradeRows, txnRows, false, [], true);
      const isClosed = journal.slices.some(
        (s) => s.sell_id === args.sell_id,
      );
      if (!isClosed) {
        throw new Error(
          "That closed trade isn't on the journal record — nothing was tagged.",
        );
      }
      const now = new Date();
      const values = {
        sellId: args.sell_id,
        setupTag: args.setup_tag,
        planFollowed: args.plan_followed ? 1 : 0,
        mood: args.mood,
        note: args.note,
        updatedAt: now,
      };
      const existing = await db
        .select()
        .from(schema.journalTradeTags)
        .where(eq(schema.journalTradeTags.sellId, args.sell_id));
      if (existing.length > 0) {
        await db
          .update(schema.journalTradeTags)
          .set(values)
          .where(eq(schema.journalTradeTags.sellId, args.sell_id));
      } else {
        await db
          .insert(schema.journalTradeTags)
          .values({ ...values, createdAt: now });
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        sell_id: args.sell_id,
        setup_tag: args.setup_tag,
        plan_followed: args.plan_followed,
        mood: args.mood,
        note: args.note,
      };
    },
  }),
  // ---------- Receipts Wall (Profile row → sheet) ----------
  // The pick-streak / Pattern Hunter / season-milestone receipts,
  // derived read-only from the stored record (see loadReceipts):
  // already-settled Daily Picks only — this read never settles a
  // pick — and season rows as stored, never created or closed.
  getReceipts: defineAction({
    description: "Load the Receipts Wall derivations that need the full record: longest correct Daily Pick streak from already-settled picks only (never settles a pick), best Pattern Hunter day, and highest season milestone reached. Read-only — nothing stored, no coins move; a category with no real event returns null.",
    request: z.object({}),
    response: receiptsResponse,
    async handler(ctx): Promise<ReceiptsResponse> {
      return loadReceipts(ctx);
    },
  }),
  // ---------- Personal Records + Tiered Medals (Profile row → sheet) ----------
  // Read-only derivation (see derivePersonalRecords): settled
  // picks only, stored season rows only, freeze walk records
  // nothing. pending_moments compares against the moment
  // snapshot; reading never claims or writes.
  getPersonalRecords: defineAction({
    description: "Load the eight Personal Records with gold/silver/bronze tiers and exact next-tier gaps, derived read-only from the real record (finished duels, FIFO closed trades, settled Daily Picks, Pattern Hunter days, season points, play streak), plus any unclaimed new-PR or tier-up moments. Nothing stored, no coins move.",
    request: z.object({}),
    response: personalRecordsResponse,
    async handler(ctx): Promise<PersonalRecordsResponse> {
      return loadPersonalRecords(ctx);
    },
  }),
  // ---------- Year in the League + Trader Skills ----------
  // Read-only (see loadRecordYear): Personal Records figures,
  // journal closes/tags, settled picks, Hunter/Rush bests, stored
  // Season 1 finish, title moments — the story cards and skill
  // bars derive from this one read. Nothing stored, no coins/XP.
  getRecordYear: defineAction({
    description: "Load the read-only record summary behind Your 2026 in the League (Home story cards) and Trader Skills (Profile bars): finished-duel W-L and title shot, play streak and Pattern Hunter perfect days, settled Daily Pick record, Pattern Hunter and Pattern Rush bests, BTC trades with closed/tagged/plan-followed counts from the Trade Journal walk, quests claimed, the stored Season 1 finish (points, milestones claimed/kept/expired), title moments involving the player, and the eight Personal Records verbatim. Settled picks and stored season rows only — never settles, creates, or closes anything; no coins or XP move.",
    request: z.object({}),
    response: recordYearResponse,
    async handler(ctx): Promise<RecordYearResponse> {
      return loadRecordYear(ctx);
    },
  }),
  // The one-time moment claim, fired when Profile opens with
  // moments pending. Advances only the moment snapshot row under
  // a version guard, so the moment shows exactly once; no coins
  // or record rows move.
  claimPersonalRecordMoments: defineAction({
    description: "Claim any pending Personal Records moments (new PR or medal tier-up) exactly once for the Profile-open celebration, advancing only the moment snapshot bookkeeping. No coins or game record rows move.",
    request: z.object({}),
    response: claimRecordMomentsResponse,
    async handler(ctx): Promise<ClaimRecordMomentsResponse> {
      return claimPersonalRecordMoments(ctx);
    },
  }),
  // ---------- Trophy Showcase Pins (Profile fighter card) ----------
  // Earned moments only, derived read-only (see
  // deriveShowcaseMoments); pins filtered to the earned set.
  getShowcase: defineAction({
    description: "Load the Trophy Showcase: the player's pinned moments (up to 3, in slot order) and every already-earned moment that can be pinned — title-history moments, Receipts Wall cards, bronze-or-better medals, claimed season flair. Unearned moments are never listed. Read-only; pins are cosmetic and no coins move.",
    request: z.object({}),
    response: showcaseResponse,
    async handler(ctx): Promise<ShowcaseResponse> {
      return loadShowcase(ctx);
    },
  }),
  // The one showcase write: replaces the pin list after checking
  // every id against the server-derived earned set. An unearned
  // or unknown id refuses the whole save and changes nothing.
  setShowcasePins: defineAction({
    description: "Save the Trophy Showcase pins on the fighter card: up to 3 earned-moment ids in slot order, each validated against the server-derived earned set — an unearned id refuses the save and nothing changes. Cosmetic only; no coins, XP, or record rows move.",
    request: z.object({
      pins: z
        .array(z.string().trim().min(1).max(60).nullable())
        .max(3),
    }),
    response: setShowcasePinsResponse,
    async handler(ctx, args): Promise<SetShowcasePinsResponse> {
      const moments = await deriveShowcaseMoments(ctx);
      const earned = new Map(moments.map((m) => [m.id, m]));
      const pins: Array<string | null> = [null, null, null];
      for (let i = 0; i < args.pins.length; i++) {
        const id = args.pins[i];
        if (id == null) continue;
        if (!earned.has(id)) {
          return {
            ok: false,
            message:
              "That moment isn't on your earned record, so it can't be pinned. Nothing changed.",
            pins: (await loadShowcase(ctx)).pins,
          };
        }
        if (!pins.includes(id)) pins[i] = id;
      }
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.playerProfile);
      if (existing.length === 0) {
        await db.insert(schema.playerProfile).values({
          id: 1,
          showcasePins: JSON.stringify(pins),
        });
      } else {
        await db
          .update(schema.playerProfile)
          .set({ showcasePins: JSON.stringify(pins), updatedAt: new Date() })
          .where(eq(schema.playerProfile.id, 1));
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message:
          pins.every((id) => id == null)
            ? "Showcase cleared — all three slots are open."
            : `Showcase saved — ${pins.filter((id) => id != null).length} moment${pins.filter((id) => id != null).length === 1 ? "" : "s"} pinned to your fighter card.`,
        pins,
      };
    },
  }),
  // ---------- Free Season Track (Home row → sheet; Profile flair) ----------
  getSeasonState: defineAction({
    description:
      "Load the Free Season Track: the current 14-Detroit-day season (points derived from finished duels, quest claims, settled Daily Picks, answered Pattern Hunter rounds, and BTC sales inside the window), its 10 free milestones with claim states, past seasons with final standings, and earned season flair. Free-only — no premium track, points cannot be bought.",
    request: z.object({}),
    response: seasonStateResponse,
    async handler(ctx): Promise<SeasonStateResponse> {
      return loadSeasonState(ctx);
    },
  }),

  claimSeasonMilestone: defineAction({
    description:
      "Claim one earned Free Season Track milestone by the player's own tap: coin prizes pay once through the wallet ledger (house-paid), the flair milestone grants the season flair for Profile and title history. Locked or already-claimed milestones refuse and pay nothing; nothing auto-pays.",
    request: z.object({
      season: z.number().int().min(1).max(999),
      milestoneId: z.string().trim().min(1).max(10),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const milestone = SEASON_MILESTONES.find(
        (m) => m.id === args.milestoneId,
      );
      if (!milestone) {
        return {
          ok: false,
          message: "That milestone isn't on the season track. Nothing was paid.",
        };
      }
      const db = ctx.db<typeof schema>();
      const rows = await ensureSeasons(ctx);
      const row = rows.find((r) => r.id === args.season);
      if (!row) {
        return {
          ok: false,
          message: `Season ${args.season} isn't on the record. Nothing was paid.`,
        };
      }
      // Unclaimed milestones expire at season end (midnight Detroit
      // after the end day); claimed coins/flair are kept forever.
      if (detroitDayKey(new Date()) > row.endDayKey) {
        return {
          ok: false,
          message: `Season ${row.id} ended ${row.endDayKey} — unclaimed milestones expired at season end. Claimed coins and flair are kept. Nothing was paid.`,
        };
      }
      const claims = await db.select().from(schema.seasonClaims);
      if (
        claims.some(
          (c) => c.seasonId === row.id && c.milestoneId === milestone.id,
        )
      ) {
        return {
          ok: false,
          message: `Season ${row.id} milestone "${milestone.name}" was already claimed — it pays once. Nothing was paid again.`,
        };
      }
      const pts = await computeSeasonPoints(
        ctx,
        row.startDayKey,
        row.endDayKey,
      );
      const points = row.finalPoints ?? pts.total;
      if (points < milestone.threshold) {
        return {
          ok: false,
          message: `Locked: "${milestone.name}" needs ${milestone.threshold} Season Points — you have ${points} in Season ${row.id}, ${milestone.threshold - points} to go. Nothing was paid.`,
        };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      const profileRows = await db.select().from(schema.playerProfile);
      const handle = profileRows[0]?.handle?.trim() || "You";
      const isFlair = milestone.id === SEASON_FLAIR_MILESTONE;
      const isFinal = milestone.id === SEASON_FINAL_MILESTONE;
      const label = isFlair
        ? `Season ${row.id} flair earned — ${seasonFlairLabel(row.id)}`
        : `Season ${row.id} milestone — ${milestone.name} (${milestone.threshold} pts)`;
      const batch: BatchItem<"sqlite">[] = [
        db.insert(schema.seasonClaims).values({
          seasonId: row.id,
          milestoneId: milestone.id,
          rewardCoins: milestone.coins,
        }),
        db
          .update(schema.wallet)
          .set({ balance: w.balance + milestone.coins })
          .where(eq(schema.wallet.id, w.id)),
        db.insert(schema.walletTxns).values({
          type: "season_reward",
          amount: milestone.coins,
          label,
        }),
      ];
      if (isFlair || isFinal) {
        batch.push(
          db.insert(schema.titleHistory).values({
            title: "season",
            event: isFlair ? "flair_earned" : "track_completed",
            fromKind: null,
            fromName: null,
            toKind: "you",
            toName: handle,
            opponent: null,
            score: null,
            amountFrom: null,
            amountTo: points,
            detail: isFlair
              ? `${seasonFlairLabel(row.id)} flair earned at ${milestone.threshold} Season Points — free track, earned by playing, never bought.`
              : `Season ${row.id} track completed at ${milestone.threshold} Season Points (${points} earned) — free track, earned by playing, never bought.`,
          }),
        );
      }
      const [firstStmt, ...restStmts] = batch;
      if (!firstStmt) return { ok: false, message: "Nothing to claim." };
      try {
        await db.batch([firstStmt, ...restStmts]);
      } catch {
        // Unique (season_id, milestone_id) refused a second claim
        // (a simultaneous tap won the race): the whole batch rolled
        // back, nothing paid.
        return {
          ok: false,
          message: `Season ${row.id} milestone "${milestone.name}" was already claimed — it pays once. Nothing was paid again.`,
        };
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: isFlair
          ? `${seasonFlairLabel(row.id)} flair is yours — it shows on your Profile and in title history. Earned, never bought.`
          : `Season ${row.id} "${milestone.name}" claimed — +${milestone.coins} coins paid once, through your ledger. Wallet: ${w.balance + milestone.coins} coins.`,
      };
    },
  }),

  claimSeasonCeremony: defineAction({
    description:
      "Mark a closed season's exactly-once season-end ceremony as shown. Bookkeeping only — no coins move, nothing is claimed or paid; the past-season archive card stays viewable forever. A second call refuses and changes nothing.",
    request: z.object({
      season: z.number().int().min(1).max(999),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.seasons)
        .where(eq(schema.seasons.id, args.season));
      const row = rows[0];
      if (!row || !row.closedAt) {
        return {
          ok: false,
          message: `Season ${args.season} hasn't closed — no ceremony to mark. Nothing changed.`,
        };
      }
      if (row.ceremonySeenAt) {
        return {
          ok: false,
          message: `The Season ${row.id} ceremony was already shown — it fires exactly once. The archive card stays in the season sheet.`,
        };
      }
      const updated = await db
        .update(schema.seasons)
        .set({ ceremonySeenAt: new Date() })
        .where(eq(schema.seasons.id, row.id))
        .returning({ id: schema.seasons.id });
      if (updated.length === 0) {
        return {
          ok: false,
          message: "The ceremony couldn't be marked — nothing changed.",
        };
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Season ${row.id} ceremony shown — the archive card stays in the season sheet, viewable forever. No coins moved.`,
      };
    },
  }),

  saveSeasonContract: defineAction({
    description:
      "Save the player's Season 2 Contract picks: exactly 3 goals from the fixed printed menu in the season sheet. Picks change freely until Season 2 day 1 and lock at its opening Detroit midnight — saving any other count, an unknown or repeated goal, or any change after the lock refuses with the reason and saves nothing. No coins move.",
    request: z.object({
      goalKeys: z.array(z.string().trim().min(1).max(40)).max(6),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await ensureSeasons(ctx);
      const { startDayKey } = contractWindow(rows);
      const lockLabel = contractLockLabel(startDayKey);
      const todayKey = detroitDayKey(new Date());
      if (todayKey >= startDayKey) {
        return {
          ok: false,
          message: `Your Season ${CONTRACT_SEASON} contract locked on ${lockLabel}, when Season ${CONTRACT_SEASON} started — picks can't change now. Nothing was saved.`,
        };
      }
      const unique = [...new Set(args.goalKeys)];
      const unknown = unique.filter(
        (k) => !CONTRACT_GOALS.some((g) => g.key === k),
      );
      if (unknown.length > 0) {
        return {
          ok: false,
          message: `"${unknown[0]}" isn't on the Season ${CONTRACT_SEASON} contract menu. Nothing was saved.`,
        };
      }
      if (unique.length !== args.goalKeys.length) {
        return {
          ok: false,
          message: `Each contract goal can be picked once — you sent ${args.goalKeys.length} picks with a repeat. Pick exactly 3 different goals. Nothing was saved.`,
        };
      }
      if (args.goalKeys.length !== 3) {
        return {
          ok: false,
          message: `Pick exactly 3 goals for your Season ${CONTRACT_SEASON} contract — you picked ${args.goalKeys.length}. Nothing was saved.`,
        };
      }
      const existing = await db
        .select()
        .from(schema.seasonContracts)
        .where(eq(schema.seasonContracts.seasonId, CONTRACT_SEASON));
      if (existing.length > 0) {
        await db
          .update(schema.seasonContracts)
          .set({ goalKeys: JSON.stringify(args.goalKeys), savedAt: new Date() })
          .where(eq(schema.seasonContracts.seasonId, CONTRACT_SEASON));
      } else {
        await db.insert(schema.seasonContracts).values({
          seasonId: CONTRACT_SEASON,
          goalKeys: JSON.stringify(args.goalKeys),
          savedAt: new Date(),
        });
      }
      ctx.invalidateQueries();
      const labels = CONTRACT_GOALS.filter((g) =>
        args.goalKeys.includes(g.key),
      )
        .map((g) => g.label)
        .join("; ");
      return {
        ok: true,
        message: `Season ${CONTRACT_SEASON} contract saved — ${labels}. Change your picks any time until they lock on ${lockLabel}. Progress starts when Season ${CONTRACT_SEASON} starts; no coins moved.`,
      };
    },
  }),

  getBuyHoldComparison: defineAction({
    description:
      "Beat Buy-and-Hold: compare the player's real total coins (free wallet + BTC position marked at the live Coinbase spot) with converting the same starting total at the current season's start into BTC at that day's real Coinbase price and simply holding. Starting coins derive from the real ledger and trades at the season's opening Detroit midnight; both lines chart at each Detroit midnight from real Coinbase prices. Read-only — nothing stored, no coins move.",
    request: z.object({}),
    response: buyHoldResponse,
    async handler(ctx): Promise<BuyHoldResponse> {
      return loadBuyHoldComparison(ctx);
    },
  }),

  // ---------- Chart Bar Replay Trainer (Trade tab) ----------
  getReplayStatus: defineAction({
    description:
      "Load the Bar Replay Trainer status: whether today's scored replay (one per Detroit day, small Trader Level XP, no coins) is still available or already earned, the practice-stack size and step count, and the last completed replay's practice result vs buy-and-hold.",
    request: z.object({}),
    response: replayStatusResponse,
    async handler(ctx): Promise<ReplayStatusResponse> {
      return loadReplayStatus(ctx);
    },
  }),

  startReplay: defineAction({
    description:
      "Start a Bar Replay Trainer session: the server picks a random past window of real Coinbase BTC/USD hourly candles (24 shown, 12 to step through), hides its dates, and deals a 1,000-coin PRACTICE stack that is separate from the wallet — no wallet coins are won, lost, or spent. The first completed replay of a Detroit day earns small XP; later ones are practice-only.",
    request: z.object({}),
    response: replaySessionResponse,
    async handler(ctx): Promise<ReplaySessionResponse> {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      const credits = await db.select().from(schema.replayCredits);
      const scoredEligible = !credits.some((c) => c.dayKey === todayKey);
      const window = await fetchReplayWindow();
      if (!window) {
        return replayEmptyView(
          "Couldn't reach Coinbase for historical candles — no replay started, nothing spent. Try again in a moment.",
        );
      }
      // One live trainer at a time: starting fresh abandons any
      // unfinished session (practice only — nothing is lost).
      const actives = await db
        .select()
        .from(schema.replaySessions)
        .where(eq(schema.replaySessions.status, "active"));
      for (const a of actives) {
        await db
          .update(schema.replaySessions)
          .set({ status: "abandoned" })
          .where(eq(schema.replaySessions.id, a.id));
      }
      const inserted = await db
        .insert(schema.replaySessions)
        .values({
          dayKey: todayKey,
          status: "active",
          stepIndex: 0,
          cash: REPLAY_PRACTICE_STACK,
          btcQty: 0,
          candles: JSON.stringify(window),
          calls: "[]",
          scoredEligible: scoredEligible ? 1 : 0,
          creditAwarded: 0,
        })
        .returning();
      const row = inserted[0];
      if (!row) {
        return replayEmptyView(
          "The replay couldn't start — nothing spent. Try again in a moment.",
        );
      }
      ctx.invalidateQueries();
      return replayView(
        row,
        scoredEligible
          ? `Scored replay — finish all ${REPLAY_STEPS} steps to earn +${XP_PER_REPLAY_DAY} XP (once today, no coins). Practice stack only: your wallet is untouched.`
          : "Practice-only replay — today's scored XP is already earned, so this one pays no credit. Practice stack only: your wallet is untouched.",
      );
    },
  }),

  stepReplay: defineAction({
    description:
      "Make one Bar Replay call (Buy all-in, Sell all-out, or Hold) at the last shown candle's real Coinbase close, reveal the next real hourly candle, and mark the practice stack at its close. Finishing the last step reveals the window's real dates and prices, compares the practice result with buy-and-hold over the identical window, and awards the once-per-Detroit-day XP credit if it is still unearned. Wallet coins never move.",
    request: z.object({
      sessionId: z.number().int().positive(),
      call: z.enum(["buy", "sell", "hold"]),
    }),
    response: replaySessionResponse,
    async handler(ctx, args): Promise<ReplaySessionResponse> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.replaySessions)
        .where(eq(schema.replaySessions.id, args.sessionId));
      const row = rows[0];
      if (!row) {
        return replayEmptyView(
          "That replay session isn't on the record — start a fresh replay. Nothing was spent.",
        );
      }
      if (row.status === "completed") {
        return replayView(
          row,
          "This replay is already finished — its result and credit stand exactly as recorded.",
        );
      }
      if (row.status !== "active") {
        return replayEmptyView(
          "That replay was abandoned when a new one started — start a fresh replay. Nothing was spent.",
        );
      }
      const candles = parseReplayCandles(row.candles);
      const current = candles[REPLAY_HISTORY - 1 + row.stepIndex];
      const next = candles[REPLAY_HISTORY + row.stepIndex];
      if (!current || !next || row.stepIndex >= REPLAY_STEPS) {
        return replayEmptyView(
          "This replay's candles are unreadable — start a fresh replay. Nothing was spent.",
        );
      }
      const execPrice = current.close;
      let cash = row.cash;
      let btcQty = row.btcQty;
      let note: string;
      if (args.call === "buy") {
        if (cash > 0.000001) {
          const bought = cash / execPrice;
          btcQty += bought;
          note = `Bought ${bought.toFixed(6)} BTC with ${cash.toFixed(2)} practice coins at $${execPrice.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
          cash = 0;
        } else {
          note = "Buy called while already all-in — position unchanged";
        }
      } else if (args.call === "sell") {
        if (btcQty > 0.00000001) {
          const proceeds = btcQty * execPrice;
          note = `Sold ${btcQty.toFixed(6)} BTC for ${proceeds.toFixed(2)} practice coins at $${execPrice.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
          cash += proceeds;
          btcQty = 0;
        } else {
          note = "Sell called while flat — still all practice cash";
        }
      } else {
        note =
          btcQty > 0
            ? "Held the BTC position through the next candle"
            : "Held practice cash through the next candle";
      }
      const stepIndex = row.stepIndex + 1;
      const equity = cash + btcQty * next.close;
      const calls = [
        ...parseReplayCalls(row.calls),
        {
          step: stepIndex,
          call: args.call,
          exec_price: execPrice,
          revealed_close: next.close,
          cash,
          btc_qty: btcQty,
          equity,
          note,
        } satisfies ReplayCall,
      ];
      const finished = stepIndex >= REPLAY_STEPS;
      if (!finished) {
        const updated = await db
          .update(schema.replaySessions)
          .set({ stepIndex, cash, btcQty, calls: JSON.stringify(calls) })
          .where(eq(schema.replaySessions.id, row.id))
          .returning();
        const nextRow = updated[0];
        if (!nextRow) {
          return replayEmptyView(
            "That step didn't save — try the call again. Nothing was spent.",
          );
        }
        ctx.invalidateQueries();
        return replayView(
          nextRow,
          `${note}. Next candle closed at $${next.close.toLocaleString("en-US", { maximumFractionDigits: 2 })} — practice stack marked at ${equity.toFixed(2)}.`,
        );
      }
      // Final candle: settle the practice result, compare with
      // buy-and-hold over the identical window, and claim today's
      // XP credit exactly once (unique day_key). The credit insert
      // and the session completion ride one batch; if the credit
      // was already earned today the batch refuses and the session
      // completes practice-only instead — no second credit, ever.
      const cut = candles[REPLAY_HISTORY - 1]!;
      const finalEquity = equity;
      const buyHoldEquity =
        (REPLAY_PRACTICE_STACK * next.close) / cut.close;
      const todayKey = detroitDayKey(new Date());
      const completion = {
        status: "completed" as const,
        stepIndex,
        cash,
        btcQty,
        calls: JSON.stringify(calls),
        finalEquity,
        buyHoldEquity,
        completedAt: new Date(),
      };
      let creditAwarded = false;
      try {
        await db.batch([
          db.insert(schema.replayCredits).values({
            dayKey: todayKey,
            sessionId: row.id,
            xp: XP_PER_REPLAY_DAY,
          }),
          db
            .update(schema.replaySessions)
            .set({ ...completion, creditAwarded: 1 })
            .where(eq(schema.replaySessions.id, row.id)),
        ]);
        creditAwarded = true;
      } catch {
        await db
          .update(schema.replaySessions)
          .set({ ...completion, creditAwarded: 0 })
          .where(eq(schema.replaySessions.id, row.id));
      }
      const finalRows = await db
        .select()
        .from(schema.replaySessions)
        .where(eq(schema.replaySessions.id, row.id));
      const finalRow = finalRows[0];
      if (!finalRow) {
        return replayEmptyView(
          "The replay finished but its result couldn't be read back — check the trainer status. No wallet coins moved.",
        );
      }
      ctx.invalidateQueries();
      return replayView(
        finalRow,
        creditAwarded
          ? `Replay complete — +${XP_PER_REPLAY_DAY} XP earned for today's scored replay. Practice stack only: no wallet coins won, lost, or spent.`
          : "Replay complete — practice-only, so no XP credit (today's scored replay was already earned). No wallet coins won, lost, or spent.",
      );
    },
  }),

  // ---------- Pattern Rush 60s (Home tab) ----------
  getRushStatus: defineAction({
    description:
      "Load the Pattern Rush status: whether today's scored rush XP (first completed 60-second run per Detroit day, no coins) is still available or already earned, plus the personal best and today's best score from completed runs.",
    request: z.object({}),
    response: rushStatusResponse,
    async handler(ctx): Promise<RushStatusResponse> {
      return loadRushStatus(ctx);
    },
  }),

  startRush: defineAction({
    description:
      "Start a Pattern Rush run: the server deals a shuffled pool of real Coinbase BTC/USD hourly windows (12 candles shown, answer decided by the close 3 hours later) and returns only the first window's shown candles with the 60-second server clock running. Practice only — no coins ever; the first completed rush of a Detroit day earns small XP, later ones are practice-only.",
    request: z.object({}),
    response: rushRunResponse,
    async handler(ctx): Promise<RushRunResponse> {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      const credits = await db.select().from(schema.rushCredits);
      const scoredEligible = !credits.some((c) => c.dayKey === todayKey);
      // Deal first, clock second: the 60 seconds start when the
      // first window is handed over, not while Coinbase answers.
      const pool = await fetchRushPool();
      if (!pool) {
        return rushEmptyView(
          "Couldn't reach Coinbase for historical candles — no rush started, nothing spent. Try again in a moment.",
        );
      }
      // One live run at a time: starting fresh quits any unfinished
      // run (it scores nothing and earns nothing, by the quit rule).
      const actives = await db
        .select()
        .from(schema.rushSessions)
        .where(eq(schema.rushSessions.status, "active"));
      for (const a of actives) {
        await db
          .update(schema.rushSessions)
          .set({ status: "quit" })
          .where(eq(schema.rushSessions.id, a.id));
      }
      const inserted = await db
        .insert(schema.rushSessions)
        .values({
          dayKey: todayKey,
          status: "active",
          windows: JSON.stringify(pool),
          currentIndex: 0,
          score: 0,
          attempted: 0,
          currentStreak: 0,
          bestStreak: 0,
          scoredEligible: scoredEligible ? 1 : 0,
          creditAwarded: 0,
          startedAt: new Date(),
        })
        .returning();
      const row = inserted[0];
      if (!row) {
        return rushEmptyView(
          "The rush couldn't start — nothing spent. Try again in a moment.",
        );
      }
      ctx.invalidateQueries();
      return rushView(
        ctx,
        row,
        scoredEligible
          ? `Scored rush — finish the 60 seconds to earn +${XP_PER_RUSH_DAY} XP (once today, no coins).`
          : "Practice-only rush — today's scored XP is already earned, so this run pays no credit. Beat your best.",
      );
    },
  }),

  answerRush: defineAction({
    description:
      "Tap one Pattern Rush read (Up, Down, or Sideways) for the window on screen: the server grades it against the real Coinbase close 3 hourly candles after the cut (Up over +0.15%, Down under −0.15%, else Sideways), returns that window's reveal candles and the next window's shown candles, and refuses taps arriving after the 60-second clock plus grace. No coins move.",
    request: z.object({
      sessionId: z.number().int().positive(),
      read: z.enum(["up", "down", "sideways"]),
    }),
    response: rushRunResponse,
    async handler(ctx, args): Promise<RushRunResponse> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.rushSessions)
        .where(eq(schema.rushSessions.id, args.sessionId));
      const row = rows[0];
      if (!row) {
        return rushEmptyView(
          "That rush isn't on the record — start a fresh run. Nothing was spent.",
        );
      }
      if (row.status === "completed") {
        return rushView(
          ctx,
          row,
          "This rush is already finished — its score and credit stand exactly as recorded.",
        );
      }
      if (row.status !== "active") {
        return rushView(
          ctx,
          row,
          "That rush was quit, so it scored nothing — start a fresh run.",
        );
      }
      const windows = parseRushWindows(row.windows);
      const window = windows[row.currentIndex];
      if (!window) {
        return rushEmptyView(
          "This rush's candles are unreadable — start a fresh run. Nothing was spent.",
        );
      }
      const endsMs = row.startedAt.getTime() + RUSH_SECONDS * 1000;
      const nowMs = Date.now();
      if (nowMs > endsMs + RUSH_GRACE_MS) {
        // The tap landed after the bell: it is refused (never
        // counted) and the run finishes exactly once on its
        // recorded score.
        const finished = await finishRushSession(ctx, row);
        ctx.invalidateQueries();
        return rushView(
          ctx,
          finished,
          finished.creditAwarded === 1
            ? `Time's up — that tap landed after the clock, so it doesn't count. +${XP_PER_RUSH_DAY} XP earned for today's scored rush.`
            : "Time's up — that tap landed after the clock, so it doesn't count. Practice-only run, no XP credit.",
        );
      }
      const graded = rushAnswerOf(window);
      const correct = args.read === graded.answer;
      const score = row.score + (correct ? 1 : 0);
      const attempted = row.attempted + 1;
      const currentStreak = correct ? row.currentStreak + 1 : 0;
      const bestStreak = Math.max(row.bestStreak, currentStreak);
      const lastRead: RushLastRead = {
        correct,
        your_read: args.read,
        answer: graded.answer,
        move_pct: graded.movePct,
        base_close: graded.baseClose,
        final_close: graded.finalClose,
        reveal: window.slice(RUSH_SHOWN),
      };
      const nextIndex = row.currentIndex + 1;
      // A tap inside the grace window still counts, then the run
      // ends on the spot — no next window is dealt past the bell.
      if (nowMs > endsMs) {
        const updated = await db
          .update(schema.rushSessions)
          .set({
            currentIndex: nextIndex,
            score,
            attempted,
            currentStreak,
            bestStreak,
          })
          .where(eq(schema.rushSessions.id, row.id))
          .returning();
        const finished = await finishRushSession(ctx, updated[0] ?? row);
        ctx.invalidateQueries();
        return rushView(
          ctx,
          finished,
          finished.creditAwarded === 1
            ? `Time's up — +${XP_PER_RUSH_DAY} XP earned for today's scored rush.`
            : "Time's up — practice-only run, no XP credit.",
          lastRead,
        );
      }
      // Keep the pool ahead of a fast reader: top up from a fresh
      // chunk before the dealt windows can run out mid-clock.
      let pool = windows;
      if (pool.length - nextIndex < 6) {
        const extra = await fetchRushChunk();
        const seen = new Set(pool.map((w) => w[0]!.t));
        const fresh = extra.filter((w) => !seen.has(w[0]!.t));
        if (fresh.length > 0) pool = [...pool, ...fresh];
      }
      const updated = await db
        .update(schema.rushSessions)
        .set({
          windows: JSON.stringify(pool),
          currentIndex: nextIndex,
          score,
          attempted,
          currentStreak,
          bestStreak,
        })
        .where(eq(schema.rushSessions.id, row.id))
        .returning();
      const nextRow = updated[0];
      if (!nextRow) {
        return rushEmptyView(
          "That read didn't save — tap again. Nothing was spent.",
        );
      }
      ctx.invalidateQueries();
      return rushView(
        ctx,
        nextRow,
        correct
          ? `Correct — BTC went ${graded.answer} (${graded.movePct >= 0 ? "+" : "−"}${Math.abs(graded.movePct).toFixed(2)}% in 3 hours).`
          : `It went ${graded.answer} (${graded.movePct >= 0 ? "+" : "−"}${Math.abs(graded.movePct).toFixed(2)}% in 3 hours).`,
        lastRead,
      );
    },
  }),

  finishRush: defineAction({
    description:
      "Finish a Pattern Rush run when its 60-second server clock expires: records the score for personal/today's best and awards the once-per-Detroit-day XP credit if still unearned. Finishing is exactly-once — a repeat call returns the recorded result — and a call before the clock runs out leaves the run live. No coins move.",
    request: z.object({
      sessionId: z.number().int().positive(),
    }),
    response: rushRunResponse,
    async handler(ctx, args): Promise<RushRunResponse> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.rushSessions)
        .where(eq(schema.rushSessions.id, args.sessionId));
      const row = rows[0];
      if (!row) {
        return rushEmptyView(
          "That rush isn't on the record — start a fresh run. Nothing was spent.",
        );
      }
      if (row.status === "completed") {
        return rushView(
          ctx,
          row,
          "This rush is already finished — its score and credit stand exactly as recorded.",
        );
      }
      if (row.status !== "active") {
        return rushView(
          ctx,
          row,
          "That rush was quit, so it scored nothing — start a fresh run.",
        );
      }
      const endsMs = row.startedAt.getTime() + RUSH_SECONDS * 1000;
      if (Date.now() < endsMs - 250) {
        return rushView(ctx, row, "The clock is still running.");
      }
      const finished = await finishRushSession(ctx, row);
      ctx.invalidateQueries();
      return rushView(
        ctx,
        finished,
        finished.creditAwarded === 1
          ? `Time's up — +${XP_PER_RUSH_DAY} XP earned for today's scored rush.`
          : "Time's up — practice-only run, no XP credit (today's scored rush was already earned).",
      );
    },
  }),

  quitRush: defineAction({
    description:
      "Quit a Pattern Rush run mid-clock: the run scores nothing, earns no XP, and updates no best. A finished run cannot be quit — its recorded result stands.",
    request: z.object({
      sessionId: z.number().int().positive(),
    }),
    response: rushRunResponse,
    async handler(ctx, args): Promise<RushRunResponse> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.rushSessions)
        .where(eq(schema.rushSessions.id, args.sessionId));
      const row = rows[0];
      if (!row) {
        return rushEmptyView(
          "That rush isn't on the record — nothing was spent.",
        );
      }
      if (row.status !== "active") {
        return rushView(
          ctx,
          row,
          row.status === "completed"
            ? "This rush is already finished — its score and credit stand exactly as recorded."
            : "That rush was already quit — it scored nothing.",
        );
      }
      const updated = await db
        .update(schema.rushSessions)
        .set({ status: "quit" })
        .where(
          and(
            eq(schema.rushSessions.id, row.id),
            eq(schema.rushSessions.status, "active"),
          ),
        )
        .returning();
      ctx.invalidateQueries();
      return rushView(
        ctx,
        updated[0] ?? row,
        "Rush quit — it scores nothing, earns no XP, and your bests stand.",
      );
    },
  }),

  // Order Book Depth — "Buyers vs Sellers" (Trade tab sheet).
  // Read-only snapshot of the real Coinbase BTC-USD level-2 book,
  // aggregated server-side into price buckets. Nothing is stored,
  // no coins or orders move, and a failed fetch returns ok:false
  // with empty buckets — levels are never invented or replayed.
  getOrderBook: defineAction({
    description:
      "Fetch a read-only snapshot of the real Coinbase BTC-USD level-2 order book, aggregated into price buckets (best bid/ask, spread, depth totals, biggest walls). Moves no coins or orders.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      snapshot_at: z.string().nullable(),
      sequence: z.number().nullable(),
      best_bid: z.number().nullable(),
      best_ask: z.number().nullable(),
      mid: z.number().nullable(),
      spread_usd: z.number().nullable(),
      spread_pct: z.number().nullable(),
      bucket_width: z.number().nullable(),
      buckets_per_side: z.number(),
      bid_total_btc: z.number(),
      ask_total_btc: z.number(),
      bid_levels: z.number(),
      ask_levels: z.number(),
      // "bids" | "asks" | "even" — which side stacks more BTC in the
      // shown buckets (within 10% counts as even). Null when no book.
      lean: z.enum(["bids", "asks", "even"]).nullable(),
      bids: z.array(
        z.object({
          price_low: z.number(),
          price_high: z.number(),
          btc: z.number(),
          usd: z.number(),
          orders: z.number(),
          levels: z.number(),
          is_wall: z.boolean(),
        }),
      ),
      asks: z.array(
        z.object({
          price_low: z.number(),
          price_high: z.number(),
          btc: z.number(),
          usd: z.number(),
          orders: z.number(),
          levels: z.number(),
          is_wall: z.boolean(),
        }),
      ),
    }),
    async handler() {
      const BUCKETS = 10;
      const empty = (message: string) => ({
        ok: false,
        message,
        snapshot_at: null,
        sequence: null,
        best_bid: null,
        best_ask: null,
        mid: null,
        spread_usd: null,
        spread_pct: null,
        bucket_width: null,
        buckets_per_side: BUCKETS,
        bid_total_btc: 0,
        ask_total_btc: 0,
        bid_levels: 0,
        ask_levels: 0,
        lean: null,
        bids: [],
        asks: [],
      });
      type Level = { price: number; size: number; orders: number };
      let rawBids: Level[] = [];
      let rawAsks: Level[] = [];
      let sequence: number | null = null;
      try {
        const res = await fetch(
          "https://api.exchange.coinbase.com/products/BTC-USD/book?level=2",
          { headers: { accept: "application/json", "user-agent": "paper-trading-league" } },
        );
        if (!res.ok) {
          return empty(
            `Coinbase order book returned ${res.status} — no snapshot to show. Nothing was invented to fill the gap.`,
          );
        }
        const json = (await res.json()) as {
          sequence?: number;
          bids?: unknown;
          asks?: unknown;
        };
        const parse = (v: unknown): Level[] => {
          if (!Array.isArray(v)) return [];
          const out: Level[] = [];
          for (const row of v) {
            if (!Array.isArray(row) || row.length < 2) continue;
            const price = Number(row[0]);
            const size = Number(row[1]);
            const orders = Number(row[2] ?? 0);
            if (Number.isFinite(price) && price > 0 && Number.isFinite(size) && size > 0) {
              out.push({ price, size, orders: Number.isFinite(orders) ? orders : 0 });
            }
          }
          return out;
        };
        rawBids = parse(json.bids).sort((a, b) => b.price - a.price);
        rawAsks = parse(json.asks).sort((a, b) => a.price - b.price);
        sequence = typeof json.sequence === "number" ? json.sequence : null;
      } catch {
        return empty(
          "Couldn't reach the Coinbase order book — no snapshot to show. Nothing was invented to fill the gap.",
        );
      }
      const bestBid = rawBids[0]?.price;
      const bestAsk = rawAsks[0]?.price;
      if (bestBid == null || bestAsk == null || bestAsk <= bestBid) {
        return empty("Coinbase sent no usable BTC-USD book — no snapshot to show.");
      }
      const snapshot_at = new Date().toISOString();
      const mid = (bestBid + bestAsk) / 2;
      const spread = bestAsk - bestBid;
      // Bucket width ≈ 0.05% of mid, snapped up to a clean step so
      // bucket edges land on round dollar lines.
      const steps = [1, 2, 5, 10, 25, 50, 100, 250, 500];
      const target = mid * 0.0005;
      const width = steps.find((s) => s >= target) ?? 500;
      const aggregate = (levels: Level[], anchorPrice: number, dir: 1 | -1) => {
        const anchorIdx = Math.floor(anchorPrice / width);
        const buckets = Array.from({ length: BUCKETS }, (_, i) => {
          const idx = anchorIdx + dir * i;
          return {
            price_low: idx * width,
            price_high: (idx + 1) * width,
            btc: 0,
            usd: 0,
            orders: 0,
            levels: 0,
            is_wall: false,
          };
        });
        for (const lv of levels) {
          const idx = Math.floor(lv.price / width);
          const slot = dir === 1 ? idx - anchorIdx : anchorIdx - idx;
          if (slot < 0 || slot >= BUCKETS) {
            if ((dir === 1 && idx > anchorIdx + BUCKETS) || (dir === -1 && idx < anchorIdx - BUCKETS)) break;
            continue;
          }
          const b = buckets[slot]!;
          b.btc += lv.size;
          b.usd += lv.price * lv.size;
          b.orders += lv.orders;
          b.levels += 1;
        }
        let wall = 0;
        for (let i = 1; i < buckets.length; i++) {
          if (buckets[i]!.btc > buckets[wall]!.btc) wall = i;
        }
        if (buckets[wall]!.btc > 0) buckets[wall]!.is_wall = true;
        return buckets;
      };
      const bids = aggregate(rawBids, bestBid, -1);
      const asks = aggregate(rawAsks, bestAsk, 1);
      const bidTotal = bids.reduce((s, b) => s + b.btc, 0);
      const askTotal = asks.reduce((s, b) => s + b.btc, 0);
      const ratio = askTotal > 0 ? bidTotal / askTotal : bidTotal > 0 ? Infinity : 1;
      const lean: "bids" | "asks" | "even" =
        ratio >= 1.1 ? "bids" : ratio <= 1 / 1.1 ? "asks" : "even";
      return {
        ok: true,
        message: "Coinbase BTC-USD level-2 snapshot loaded.",
        snapshot_at,
        sequence,
        best_bid: bestBid,
        best_ask: bestAsk,
        mid,
        spread_usd: spread,
        spread_pct: (spread / mid) * 100,
        bucket_width: width,
        buckets_per_side: BUCKETS,
        bid_total_btc: bidTotal,
        ask_total_btc: askTotal,
        bid_levels: bids.reduce((s, b) => s + b.levels, 0),
        ask_levels: asks.reduce((s, b) => s + b.levels, 0),
        lean,
        bids,
        asks,
      };
    },
  }),

} satisfies ActionsModule;
