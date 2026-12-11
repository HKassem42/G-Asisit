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
import { asc, desc, eq } from "drizzle-orm";
import * as schema from "./schema";

const okResponse = z.object({ ok: z.boolean(), message: z.string() });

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

// Trade-chart indicator settings (stored as JSON on the player card).
// Every period is bounded to the range the settings sheet offers, so
// a stored setting always names a computable indicator: RSI runs the
// full 2–100, EMA 2–200, MACD fast/slow/signal, Bollinger period +
// standard deviations, Stochastic %K/%D. `oscillator` picks the ONE
// sub-panel pane shown under the price chart (rsi | macd | stoch).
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
      indicator_settings: indicatorSettingsSchema,
      onboarded: z.boolean(),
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
});

type StateResponse = z.infer<typeof stateResponse>;

type DuelRow = typeof schema.duels.$inferSelect;

// Record the bot rival's matched escrow. Rivals in this single-user
// edition are bots (no human invite / deep link exists here), so the
// accept step is: the named bot rival accepts and escrows a matching
// wager on the game side. That escrow is written on the duel row AND
// as a zero-amount ledger entry — zero because it is not the user's
// money and must never move the user's balance; the row exists so
// both sides of the pot are visible in the coin ledger. Idempotent.
async function recordBotEscrow(ctx: Ctx, d: DuelRow): Promise<boolean> {
  if (d.opponentEscrow > 0) return false;
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.duels)
    .set({ opponentEscrow: d.wager, opponentEscrowAt: new Date() })
    .where(eq(schema.duels.id, d.id));
  await db.insert(schema.walletTxns).values({
    type: "opponent_escrow",
    amount: 0,
    label: `${d.opponent} (bot rival) accepted & matched escrow — ${d.wager} coins into the pot (bot side, not your wallet) · pot now ${d.wager * 2}`,
  });
  return true;
}

// Ledger note when a voided duel releases the bot's escrow back to the
// game side. Zero-amount for the same reason as recordBotEscrow.
async function releaseBotEscrow(ctx: Ctx, d: DuelRow): Promise<void> {
  if (d.opponentEscrow <= 0) return;
  const db = ctx.db<typeof schema>();
  await db.insert(schema.walletTxns).values({
    type: "opponent_escrow_release",
    amount: 0,
    label: `${d.opponent} (bot rival) escrow of ${d.opponentEscrow} coins released — duel voided (bot side, not your wallet)`,
  });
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

async function loadState(ctx: Ctx): Promise<StateResponse> {
  const db = ctx.db<typeof schema>();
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
          indicator_settings: parseIndicatorSettings(prof.indicatorSettings),
          onboarded: prof.onboardedAt != null,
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
// stamps the row, and on a correct call pays exactly
// DAILY_PICK_REWARD coins through the wallet ledger. A miss writes
// no ledger row and debits nothing. settled_at is the claim: a row
// with it set is skipped forever, so a pick can never pay twice.
// When Coinbase is unreachable the pick simply stays unsettled and
// a later read retries. Returns how many picks this call settled.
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
    if (reward > 0) {
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (w) {
        await db
          .update(schema.wallet)
          .set({ balance: w.balance + reward })
          .where(eq(schema.wallet.id, w.id));
        await db.insert(schema.walletTxns).values({
          type: "daily_pick",
          amount: reward,
          label: `Daily pick settled — you called ${row.pick.toUpperCase()} for ${row.dayKey} and BTC went ${outcome} ($${reference.toLocaleString("en-US", { maximumFractionDigits: 2 })} → $${settlementPrice.toLocaleString("en-US", { maximumFractionDigits: 2 })}) · +${reward} coins`,
        });
      }
    }
    await db
      .update(schema.dailyPicks)
      .set({
        referencePrice: reference,
        settlementPrice,
        outcome,
        correct,
        reward,
        settledAt: new Date(),
      })
      .where(eq(schema.dailyPicks.id, row.id));
    settled++;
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
      return todayCreated.length;
    case "trades_1":
    case "trades_3":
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

  if (activity.size > 0) {
    let cursor = todayKey;
    let gapHandled = false;
    for (let i = 0; i < 3660; i++) {
      if (activity.has(cursor) || savedDays.has(cursor)) {
        days++;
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
        }
        days++; // the frozen day counts, like Duolingo's freeze day
        gapHandled = true;
        cursor = below;
        continue;
      }
      // The week's freeze is spent: this miss is buyable, not free.
      let older = 0;
      let c = below;
      while (activity.has(c) || savedDays.has(c)) {
        older++;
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
  const freezeUsedThisWeek = saveList.some(
    (s) => weekStartKey(s.dayKey) === thisWeek,
  );
  const milestone =
    STREAK_MILESTONES.filter((m) => days >= m).sort((a, b) => b - a)[0] ??
    null;

  return {
    days,
    playedToday,
    atRisk,
    atRiskDays,
    gapDay,
    buybackCost,
    freezeUsedThisWeek,
    milestone,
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
  streak: z.object({
    days: z.number(),
    played_today: z.boolean(),
    at_risk: z.boolean(),
    at_risk_days: z.number(),
    freeze_used_this_week: z.boolean(),
    buyback_cost: z.number().nullable(),
    milestone: z.number().nullable(),
  }),
});

type QuestStateResponse = z.infer<typeof questStateResponse>;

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
// the free Coinbase Exchange public API (no key) — the same source
// and row shape as getBtcCandles, with start/end so history is
// reachable. Returns null on any failure; callers say so honestly.
async function fetchBtcCandlesWindow(
  startIso: string,
  endIso: string,
): Promise<PatternCandle[] | null> {
  const url = `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=3600&start=${encodeURIComponent(startIso)}&end=${encodeURIComponent(endIso)}`;
  try {
    const res = await fetch(url, {
      headers: {
        accept: "application/json",
        "user-agent": "paper-trading-league",
      },
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as unknown;
    if (!Array.isArray(raw)) return null;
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
      .sort((a, b) => a.t - b.t);
    return candles.length > 0 ? candles : null;
  } catch {
    return null;
  }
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
): Promise<PatternRoundGen[] | null> {
  const dayNum = Math.floor(Date.parse(`${dayKey}T00:00:00Z`) / 86400000);
  let s = (dayNum ^ 0x85ebca6b) >>> 0;
  const rng = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const firstCutHour = PATTERN_FIRST_CUT_HOUR + PATTERN_WINDOW_HOURS;
  const lastCutHour =
    Math.floor(Date.now() / 3600000) - 48 - PATTERN_NEXT_HOURS;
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
async function countedStreakDays(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const [tradeRows, duelRows, saveRows] = await Promise.all([
    db.select().from(schema.trades),
    db.select().from(schema.duels),
    db.select().from(schema.streakSaves),
  ]);
  const activity = new Set<string>();
  for (const t of tradeRows) activity.add(detroitDayKey(t.createdAt));
  for (const d of duelRows) activity.add(detroitDayKey(d.createdAt));
  const counted = new Set<string>([
    ...activity,
    ...saveRows.map((s) => s.dayKey),
  ]);
  if (activity.size > 0) {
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
      if (!activity.has(below)) break;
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
async function computeTraderLevel(ctx: Ctx): Promise<TraderLevelInfo> {
  const db = ctx.db<typeof schema>();
  const [tradeRows, duelRows, claimRows, playRows, streakDays] =
    await Promise.all([
      db.select().from(schema.trades),
      db.select().from(schema.duels),
      db.select().from(schema.questClaims),
      db.select().from(schema.patternHunterPlays),
      countedStreakDays(ctx),
    ]);
  const tradeCount = tradeRows.length;
  const duelWins = duelRows.filter(
    (d) => d.status === "completed" && d.winner === "you",
  ).length;
  const questCount = claimRows.length;
  const quizCorrect = playRows.filter((p) => p.correct === 1).length;
  const sources: XpSource[] = [
    { key: "trades", label: "Trades made", each: XP_PER_TRADE, count: tradeCount, xp: tradeCount * XP_PER_TRADE },
    { key: "duel_wins", label: "Duels won", each: XP_PER_DUEL_WIN, count: duelWins, xp: duelWins * XP_PER_DUEL_WIN },
    { key: "quests", label: "Quests completed", each: XP_PER_QUEST, count: questCount, xp: questCount * XP_PER_QUEST },
    { key: "quiz", label: "Quiz rounds aced", each: XP_PER_QUIZ_CORRECT, count: quizCorrect, xp: quizCorrect * XP_PER_QUIZ_CORRECT },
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

  // Indicator settings save (Trade chart sheet): stores the player's
  // chart setup — EMA / RSI / MACD / Bollinger / Stochastic periods,
  // the overlay toggles, and which oscillator pane is showing — on
  // the player card so it survives reloads. Touches nothing else:
  // handle, market, avatar, wallet, and history are left as they were.
  updateIndicatorSettings: defineAction({
    description: "Save the player's Trade-chart indicator settings (periods, overlay toggles, active oscillator pane) to the player card.",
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
        { week: 5, label: "Scoring + End", detail: "Duels auto-end · score calc runs · winner paid", status: "ready", statusNote: "Server-side auto-score and auto-end from your real record (blueprint §6: R·K·C·A·B), pot paid or refunded." },
        { week: 6, label: "Anti-Abuse + Polish", detail: "Cooldowns · device check · min-trades rule", status: "app-scope", statusNote: "Under-3-trades auto-void, 5 duels/hour and 60 trades/hour caps, 24h rematch cooldown — all enforced server-side. Limit: the shared-device check belongs to the shipped app." },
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
      const recentTrades = await db.select().from(schema.trades);
      const tradesLastHour = recentTrades.filter(
        (t) => Date.now() - t.createdAt.getTime() < 3600_000,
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
      ctx.invalidateQueries();
      return { ok: true, message: "Trade recorded." };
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
      const recentTrades = await db.select().from(schema.trades);
      const tradesLastHour = recentTrades.filter(
        (t) => Date.now() - t.createdAt.getTime() < 3600_000,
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
      const bracketCleared = await clearBracket(ctx);
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Bought ${qty} BTC with ${args.coins} coins @ $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}. ${w.balance - args.coins} free coins left.${bracketCleared ? BRACKET_CLEARED_NOTE : ""}`,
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
      const recentTrades = await db.select().from(schema.trades);
      const tradesLastHour = recentTrades.filter(
        (t) => Date.now() - t.createdAt.getTime() < 3600_000,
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
      const bracketCleared = await clearBracket(ctx);
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Sold ${qtyToSell} BTC for ${credit} coins @ $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })}. ${w.balance + credit} free coins now.${bracketCleared ? BRACKET_CLEARED_NOTE : ""}`,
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

  // Real BTC/USD candles from the free Coinbase Exchange public API
  // (no key). Candles come back as [time, low, high, open, close,
  // volume] arrays, newest first; we return them oldest-first.
  getBtcCandles: defineAction({
    description: "Fetch real BTC/USD candles from the free Coinbase public API for the market chart (24H, 7D, or 1M range).",
    request: z.object({
      range: z.enum(["24H", "7D", "1M"]),
      // Optional deeper history (up to Coinbase's 300-candle cap) so
      // long-period indicators — RSI(100), EMA(200) — have real
      // candles to warm up on. Omitted = the display window only.
      limit: z.number().int().min(24).max(300).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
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
      const url = `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=${granularity}`;
      try {
        const res = await fetch(url, {
          headers: { accept: "application/json", "user-agent": "paper-trading-league" },
        });
        if (!res.ok) {
          return {
            ok: false,
            message: `Coinbase candle source returned ${res.status} — chart shows your stored price instead.`,
            candles: [],
          };
        }
        const raw = (await res.json()) as unknown;
        if (!Array.isArray(raw)) {
          return { ok: false, message: "Coinbase sent no usable candles — chart shows your stored price instead.", candles: [] };
        }
        const candles = raw
          .filter((r): r is number[] => Array.isArray(r) && r.length >= 6 && r.every((n) => typeof n === "number" && Number.isFinite(n)))
          .map((r) => ({ t: r[0]!, low: r[1]!, high: r[2]!, open: r[3]!, close: r[4]!, volume: r[5]! }))
          .sort((a, b) => a.t - b.t)
          .slice(
            -(args.limit ??
              (args.range === "24H" ? 24 : args.range === "7D" ? 28 : 30)),
          );
        if (candles.length === 0) {
          return { ok: false, message: "Coinbase sent no usable candles — chart shows your stored price instead.", candles: [] };
        }
        return { ok: true, message: "Coinbase candles loaded.", candles };
      } catch {
        return {
          ok: false,
          message: "Couldn't reach Coinbase for candles — chart shows your stored price instead.",
          candles: [],
        };
      }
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
      // Removing the BTC position dissolves its bracket in the
      // same step — the legs guard a position that no longer exists.
      if (rows[0]?.symbol === "BTC") await clearBracket(ctx);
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
    description: "Create a duel against a bot rival, escrowing the wager from the wallet.",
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
      // Anti-abuse (blueprint §7): max 5 duels created per hour, and a
      // 24h rematch cooldown against the same opponent after a completed
      // duel. Bot-rival names compare case-insensitively.
      const now = Date.now();
      const allDuels = await db.select().from(schema.duels);
      const createdLastHour = allDuels.filter(
        (d) => now - d.createdAt.getTime() < 3600_000,
      ).length;
      if (createdLastHour >= 5) {
        return {
          ok: false,
          message:
            "Rate limit: 5 duels per hour max (blueprint anti-abuse). Your existing duels are untouched — try again in a bit.",
          duelId: null,
        };
      }
      const oppKey = args.opponent.trim().toLowerCase();
      const recentRematch = allDuels.find(
        (d) =>
          d.status === "completed" &&
          d.completedAt != null &&
          d.opponent.trim().toLowerCase() === oppKey &&
          now - d.completedAt.getTime() < 24 * 3600_000,
      );
      if (recentRematch) {
        return {
          ok: false,
          message: `Rematch cooldown: you finished a duel vs ${recentRematch.opponent} less than 24h ago (blueprint anti-abuse). Pick another rival, or wait out the cooldown.`,
          duelId: null,
        };
      }
      const rows = await db.select().from(schema.wallet);
      const w = rows[0];
      if (!w) return { ok: false, message: "Wallet not initialized.", duelId: null };
      if (args.wager > w.balance) {
        return {
          ok: false,
          message: `Wager is ${args.wager} coins but your balance is ${w.balance}.`,
          duelId: null,
        };
      }
      await db
        .update(schema.wallet)
        .set({ balance: w.balance - args.wager })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "duel_entry",
        amount: -args.wager,
        label: `Duel entry vs ${args.opponent} (${args.durationLabel})`,
      });
      const inserted = await db
        .insert(schema.duels)
        .values({
          opponent: args.opponent.trim(),
          wager: args.wager,
          durationLabel: args.durationLabel,
          status: "open",
        })
        .returning({ id: schema.duels.id });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: "Duel created — wager escrowed.",
        duelId: inserted[0]?.id ?? null,
      };
    },
  }),

  startDuel: defineAction({
    description: "Accept a duel: the bot rival's matched escrow is recorded and the battle goes live.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.duels)
        .where(eq(schema.duels.id, args.id));
      const d = rows[0];
      if (!d) return { ok: false, message: "Duel not found." };
      if (d.status !== "open") {
        return { ok: false, message: `Duel is already ${d.status}.` };
      }
      // The accept step in this single-user edition: the named bot
      // rival accepts and matches your escrow (recorded on the duel +
      // in the ledger). There is no human invite link here.
      await recordBotEscrow(ctx, d);
      await db
        .update(schema.duels)
        .set({ status: "active" })
        .where(eq(schema.duels.id, d.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `${d.opponent} (bot rival) accepted and matched your escrow — ${d.wager} + ${d.wager} coins. Pot is ${d.wager * 2}. Battle is live.`,
      };
    },
  }),

  completeDuel: defineAction({
    description: "Finish a duel with manually entered final scores and pay the pot to the winner.",
    request: z.object({
      id: z.number().int().positive(),
      winner: z.enum(["you", "opponent"]),
      yourScore: z.number().min(0).max(100),
      oppScore: z.number().min(0).max(100),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.duels)
        .where(eq(schema.duels.id, args.id));
      const d = rows[0];
      if (!d) return { ok: false, message: "Duel not found." };
      if (d.status !== "open" && d.status !== "active") {
        return { ok: false, message: `Duel is already ${d.status}.` };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      // A duel can only pay a 2× pot if both escrows are on record —
      // if it is being finished straight from "open", the bot rival's
      // accept + matched escrow is recorded first.
      await recordBotEscrow(ctx, d);

      let balance = w.balance;
      let mmr = w.mmr;
      if (args.winner === "you") {
        const pot = d.wager * 2;
        balance += pot;
        mmr += 25;
        await db.insert(schema.walletTxns).values({
          type: "duel_win",
          amount: pot,
          label: `Duel win vs ${d.opponent} — pot payout`,
        });
      } else {
        mmr = Math.max(0, mmr - 15);
      }
      await db
        .update(schema.wallet)
        .set({ balance, mmr })
        .where(eq(schema.wallet.id, w.id));
      await db
        .update(schema.duels)
        .set({
          status: "completed",
          winner: args.winner,
          yourScore: args.yourScore,
          oppScore: args.oppScore,
          completedAt: new Date(),
        })
        .where(eq(schema.duels.id, d.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message:
          args.winner === "you"
            ? `You won the pot of ${d.wager * 2} coins. MMR +25.`
            : "Duel lost. MMR −15.",
      };
    },
  }),

  // Auto-score & finish a duel from the player's real record in this
  // dashboard (blueprint §6 formula). Your side is computed from your
  // actual positions + trades. The rival side is a bot performance card
  // derived deterministically from the duel id + rival name — it is game
  // mechanics for a bot opponent, clearly labelled as such in the UI,
  // not a real person's trading record.
  autoCompleteDuel: defineAction({
    description: "Auto-score a duel from the player's real BTC record with the blueprint formula and settle the pot (voids under 3 trades).",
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
      const rows = await db
        .select()
        .from(schema.duels)
        .where(eq(schema.duels.id, args.id));
      const d = rows[0];
      if (!d)
        return { ok: false, message: "Duel not found.", yourScore: null, oppScore: null, winner: null };
      if (d.status !== "open" && d.status !== "active") {
        return { ok: false, message: `Duel is already ${d.status}.`, yourScore: null, oppScore: null, winner: null };
      }

      const clampN = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
      const scoreOf = (input: { returnsPct: number; sharpe: number; winRate: number; trades: number; winner: boolean }) => {
        const r = clampN(input.returnsPct, -50, 50) + 50;
        let k = clampN(((input.sharpe + 1) / 4) * 100, 0, 100);
        if (input.trades < 3) k *= 0.5;
        const c = clampN(input.winRate, 0, 100);
        const a = Math.min(input.trades / 10, 1) * 100;
        const b = input.winner ? 10 : 0;
        return r * 0.4 + k * 0.25 + c * 0.15 + a * 0.1 + b * 0.1;
      };

      // --- Your real record (BTC/USD only: duels are scored on the
      // BTC position and BTC trades; legacy holdings don't count) ---
      const [allPositions, allTrades] = await Promise.all([
        db.select().from(schema.positions),
        db.select().from(schema.trades),
      ]);
      const posRows = allPositions.filter(
        (p) => p.symbol.toUpperCase() === "BTC",
      );
      const tradeRows = allTrades.filter(
        (t) => t.symbol.toUpperCase() === "BTC",
      );
      const cost = posRows.reduce((s, p) => s + p.qty * p.avgCost, 0);
      const value = posRows.reduce((s, p) => s + p.qty * p.currentPrice, 0);
      const returnsPct = cost > 0 ? ((value - cost) / cost) * 100 : 0;
      const winningPos = posRows.filter((p) => p.currentPrice > p.avgCost).length;
      const winRate = posRows.length > 0 ? (winningPos / posRows.length) * 100 : 50;
      const tradeCount = tradeRows.length;
      // Simple risk proxy from position dispersion of P/L %.
      const pls = posRows.map((p) => (p.avgCost > 0 ? ((p.currentPrice - p.avgCost) / p.avgCost) * 100 : 0));
      const mean = pls.length ? pls.reduce((a, b) => a + b, 0) / pls.length : 0;
      const sd = pls.length > 1 ? Math.sqrt(pls.reduce((s, x) => s + (x - mean) ** 2, 0) / pls.length) : 10;
      const sharpe = sd > 0 ? clampN(mean / sd, -1, 3) : 0;

      // Anti-abuse (blueprint): under 3 trades = void.
      if (tradeCount < 3) {
        const walletRows0 = await db.select().from(schema.wallet);
        const w0 = walletRows0[0];
        if (w0) {
          await db.update(schema.wallet).set({ balance: w0.balance + d.wager }).where(eq(schema.wallet.id, w0.id));
          await db.insert(schema.walletTxns).values({
            type: "duel_refund",
            amount: d.wager,
            label: `Duel auto-voided vs ${d.opponent} — under 3 trades (blueprint anti-abuse)`,
          });
        }
        await releaseBotEscrow(ctx, d);
        await db.update(schema.duels).set({ status: "void", completedAt: new Date() }).where(eq(schema.duels.id, d.id));
        ctx.invalidateQueries();
        return { ok: true, message: "Duel auto-voided: fewer than 3 trades on your record (blueprint anti-abuse rule). Wager refunded.", yourScore: null, oppScore: null, winner: null };
      }

      // Finishing a duel pays a 2× pot, so the bot rival's matched
      // escrow must be on record first (it is, if the duel went
      // through Accept; this covers finishing straight from "open").
      await recordBotEscrow(ctx, d);

      // --- Bot rival card (deterministic game mechanics) ---
      let seed = d.id * 7919;
      for (const ch of d.opponent) seed = (seed * 31 + ch.charCodeAt(0)) % 100000;
      const rnd = (salt: number) => {
        const x = Math.sin(seed + salt * 9973) * 10000;
        return x - Math.floor(x);
      };
      const oppReturns = Math.round((rnd(1) * 44 - 14) * 10) / 10; // -14% .. +30%
      const oppSharpe = Math.round((rnd(2) * 2.6 - 0.4) * 10) / 10;
      const oppWinRate = Math.round(35 + rnd(3) * 45);
      const oppTrades = 3 + Math.floor(rnd(4) * 10);

      // Winner bonus B depends on the winner, so score both ways and compare pre-bonus totals.
      const baseYou = scoreOf({ returnsPct, sharpe, winRate, trades: tradeCount, winner: false });
      const baseOpp = scoreOf({ returnsPct: oppReturns, sharpe: oppSharpe, winRate: oppWinRate, trades: oppTrades, winner: false });
      const winner = baseYou >= baseOpp ? "you" : "opponent";
      const yourScore = Math.round((baseYou + (winner === "you" ? 1 : 0)) * 10) / 10;
      const oppScore = Math.round((baseOpp + (winner === "opponent" ? 1 : 0)) * 10) / 10;

      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized.", yourScore: null, oppScore: null, winner: null };
      let balance = w.balance;
      let mmr = w.mmr;
      if (winner === "you") {
        const pot = d.wager * 2;
        balance += pot;
        mmr += 25;
        await db.insert(schema.walletTxns).values({
          type: "duel_win",
          amount: pot,
          label: `Duel win vs ${d.opponent} — auto-scored pot payout`,
        });
      } else {
        mmr = Math.max(0, mmr - 15);
      }
      await db.update(schema.wallet).set({ balance, mmr }).where(eq(schema.wallet.id, w.id));
      await db.update(schema.duels).set({
        status: "completed",
        winner,
        yourScore,
        oppScore,
        completedAt: new Date(),
      }).where(eq(schema.duels.id, d.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: winner === "you"
          ? `Auto-scored ${yourScore} – ${oppScore}. You took the pot of ${d.wager * 2} coins. MMR +25.`
          : `Auto-scored ${yourScore} – ${oppScore}. ${d.opponent} (bot rival) took the pot. MMR −15.`,
        yourScore,
        oppScore,
        winner,
      };
    },
  }),

  voidDuel: defineAction({
    description: "Void an open or active duel and refund the wager.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.duels)
        .where(eq(schema.duels.id, args.id));
      const d = rows[0];
      if (!d) return { ok: false, message: "Duel not found." };
      if (d.status !== "open" && d.status !== "active") {
        return { ok: false, message: `Duel is already ${d.status}.` };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized." };
      await db
        .update(schema.wallet)
        .set({ balance: w.balance + d.wager })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "duel_refund",
        amount: d.wager,
        label: `Duel voided vs ${d.opponent} — wager refunded`,
      });
      await releaseBotEscrow(ctx, d);
      await db
        .update(schema.duels)
        .set({ status: "void", completedAt: new Date() })
        .where(eq(schema.duels.id, d.id));
      ctx.invalidateQueries();
      return { ok: true, message: "Duel voided — wager refunded." };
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
    description: "Load today's three daily quests with live progress from the real trade/duel record, plus the play streak and its freeze status.",
    request: z.object({}),
    response: questStateResponse,
    async handler(ctx): Promise<QuestStateResponse> {
      const db = ctx.db<typeof schema>();
      const todayKey = detroitDayKey(new Date());
      const board = questsForDay(todayKey);
      const [allTrades, allDuels, claims] = await Promise.all([
        db.select().from(schema.trades),
        db.select().from(schema.duels),
        db
          .select()
          .from(schema.questClaims)
          .where(eq(schema.questClaims.questDate, todayKey)),
      ]);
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
        streak: {
          days: streak.days,
          played_today: streak.playedToday,
          at_risk: streak.atRisk,
          at_risk_days: streak.atRiskDays,
          freeze_used_this_week: streak.freezeUsedThisWeek,
          buyback_cost: streak.buybackCost,
          milestone: streak.milestone,
        },
      };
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
      const def = questsForDay(todayKey).find((q) => q.key === args.questKey);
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
    }),
    async handler() {
      try {
        const res = await fetch(
          "https://api.coinbase.com/v2/prices/BTC-USD/spot",
          { headers: { accept: "application/json" } },
        );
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
    },
  }),

  getPriceAlerts: defineAction({
    description: "List the player's active one-shot BTC/USD price alerts (level, direction, set time), oldest first.",
    request: z.object({}),
    response: z.object({
      alerts: z.array(
        z.object({
          id: z.number(),
          level: z.number(),
          direction: z.enum(["up", "down"]),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.priceAlerts)
        .orderBy(asc(schema.priceAlerts.id));
      return {
        alerts: rows.map((a) => ({
          id: a.id,
          level: a.level,
          direction: a.direction,
          created_at: a.createdAt.toISOString(),
        })),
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
      if (rows.length >= 3) {
        return {
          ok: false,
          message:
            "You already have 3 active alerts — that's the max, so the chart stays readable. Delete one from the bell list first.",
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
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.priceAlerts)
        .where(eq(schema.priceAlerts.id, args.id));
      const alert = rows[0];
      if (!alert) {
        return { fired: false, level: null, direction: null };
      }
      await db
        .delete(schema.priceAlerts)
        .where(eq(schema.priceAlerts.id, args.id));
      ctx.invalidateQueries();
      return { fired: true, level: alert.level, direction: alert.direction };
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
      if (rows.length >= 3) {
        return {
          ok: false,
          message:
            "You already have 3 active indicator alerts — that's their max (price alerts have their own 3). Delete one from the bell list first.",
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
      const recentTrades = await db.select().from(schema.trades);
      const tradesLastHour = recentTrades.filter(
        (t) => Date.now() - t.createdAt.getTime() < 3600_000,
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
        const bracketCleared = await clearBracket(ctx);
        ctx.invalidateQueries();
        return {
          filled: true,
          cancelled: false,
          message: `Limit buy filled — bought ${qty} BTC with ${order.coins} coins @ ${priceLabel} (your ${levelLabel} level was touched). ${w.balance - order.coins} free coins left.${bracketCleared ? BRACKET_CLEARED_NOTE : ""}`,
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
      const bracketCleared = await clearBracket(ctx);
      ctx.invalidateQueries();
      return {
        filled: true,
        cancelled: false,
        message: `Limit sell filled — sold ${qtyToSell} BTC for ${order.coins} coins @ ${priceLabel} (your ${levelLabel} level was touched). ${w.balance + order.coins} free coins now.${bracketCleared ? BRACKET_CLEARED_NOTE : ""}`,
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
      const recentTrades = await db.select().from(schema.trades);
      const tradesLastHour = recentTrades.filter(
        (t) => Date.now() - t.createdAt.getTime() < 3600_000,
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
      ctx.invalidateQueries();
      return {
        filled: true,
        cancelled: false,
        message: `${legName} filled — BTC touched ${levelLabel} and your whole position closed at the live price ${priceLabel} for ${credit} coins. The ${otherName} leg cancelled itself. ${w.balance + credit} free coins now.`,
        price,
        coins: credit,
        ...base,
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
      const deltaOf = (winner: string | null) => (winner === "you" ? 25 : -15);

      // --- Duel results + the rank replay ---------------------------
      // Anchor: the replay starts at the MMR the recorded settle
      // deltas imply and ends exactly on the wallet's stored MMR,
      // so every replayed rank is a rank the standings table held.
      const startMmr =
        (walletRows[0]?.mmr ?? 1000) -
        completed.reduce((s, d) => s + deltaOf(d.winner), 0);
      let mmr = startMmr;
      let ranks = leagueRanks(mmr);
      for (const d of completed) {
        const completedAt = d.completedAt;
        if (!completedAt) continue;
        const at = completedAt.toISOString();
        const pot = d.wager + d.opponentEscrow;
        const score =
          d.yourScore != null && d.oppScore != null
            ? `Final ${d.yourScore} – ${d.oppScore} · `
            : "";
        push({
          id: `duel-${d.id}`,
          kind: "duel",
          at,
          headline:
            d.winner === "you" ? `You beat ${d.opponent}` : `${d.opponent} beat you`,
          detail:
            d.winner === "you"
              ? `${score}you took the ${pot}-coin pot · MMR +25`
              : `${score}${d.opponent} took the ${pot}-coin pot · MMR −15`,
          direction: null,
          duel_id: d.id,
          subject: d.opponent,
          badge_name: null,
          trophy_label: null,
        });
        mmr = Math.max(0, mmr + deltaOf(d.winner));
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
          stats.mmr = Math.max(0, stats.mmr + deltaOf(ev.duel.winner));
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

  // ---------- One-Tap Rematch (Battle) ----------
  // Re-challenge the SAME bot rival at the SAME stakes as a finished
  // duel, in one server step: the new stake is escrowed from the
  // wallet (the finished duel is already settled — its pot was paid
  // or lost and is never touched again), the new duel is created,
  // and the bot rival's matched escrow is recorded with the duel
  // going straight to active, so the VS intro the client plays on
  // the open → active transition fires for the rematch too.
  // Anti-abuse: the 5-duels-per-hour creation cap still applies and
  // is reported honestly. The 24h same-opponent cooldown in
  // createDuel guards the manual creator; a rematch is the explicit
  // exception the game promises on the result card — the rival here
  // is a bot, always available, and the player is deliberately
  // tapping "run it back", so the cooldown does not block it. If
  // the wallet can't cover the new stake, nothing is created and
  // nothing dangles.
  rematchDuel: defineAction({
    description: "One-tap rematch: instantly re-challenge the same bot rival at the same stakes as a completed duel — escrows only the new stake, records the bot's matched escrow, and starts the new duel active. Refuses honestly (rate limit, insufficient coins, duel not finished) without creating anything.",
    request: z.object({ duelId: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      duelId: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.duels)
        .where(eq(schema.duels.id, args.duelId));
      const src = rows[0];
      if (!src) {
        return { ok: false, message: "That duel isn't on the record anymore — no rematch was started and no coins moved.", duelId: null };
      }
      if (src.status !== "completed") {
        return {
          ok: false,
          message: `Rematch is for finished duels — this one is still ${src.status}, so nothing was started and no coins moved.`,
          duelId: null,
        };
      }
      const now = Date.now();
      const allDuels = await db.select().from(schema.duels);
      const createdLastHour = allDuels.filter(
        (d) => now - d.createdAt.getTime() < 3600_000,
      ).length;
      if (createdLastHour >= 5) {
        return {
          ok: false,
          message:
            "Rate limit: 5 duels per hour max (blueprint anti-abuse) — the rematch didn't start and no coins moved. Try again in a bit.",
          duelId: null,
        };
      }
      const walletRows = await db.select().from(schema.wallet);
      const w = walletRows[0];
      if (!w) return { ok: false, message: "Wallet not initialized.", duelId: null };
      if (src.wager > w.balance) {
        return {
          ok: false,
          message: `Rematch needs ${src.wager} coins for the new stake but your balance is ${w.balance} — nothing was started and no coins moved. Sell BTC or win a duel to refill.`,
          duelId: null,
        };
      }
      await db
        .update(schema.wallet)
        .set({ balance: w.balance - src.wager })
        .where(eq(schema.wallet.id, w.id));
      await db.insert(schema.walletTxns).values({
        type: "duel_entry",
        amount: -src.wager,
        label: `Rematch vs ${src.opponent} — same stakes (${src.durationLabel})`,
      });
      const inserted = await db
        .insert(schema.duels)
        .values({
          opponent: src.opponent,
          wager: src.wager,
          durationLabel: src.durationLabel,
          status: "open",
        })
        .returning({ id: schema.duels.id });
      const newId = inserted[0]?.id ?? null;
      if (newId == null) {
        return { ok: false, message: "The rematch room didn't open — try again.", duelId: null };
      }
      // The bot rival accepts immediately (it is a bot — always
      // available): matched escrow on record, duel goes live.
      const fresh = await db
        .select()
        .from(schema.duels)
        .where(eq(schema.duels.id, newId));
      const nd = fresh[0];
      if (nd) {
        await recordBotEscrow(ctx, nd);
        await db
          .update(schema.duels)
          .set({ status: "active" })
          .where(eq(schema.duels.id, newId));
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `Rematch on — you vs ${src.opponent}, ${src.wager} coins each, pot ${src.wager * 2}. Only the new ${src.wager}-coin stake was charged; the finished duel stays settled.`,
        duelId: newId,
      };
    },
  }),
} satisfies ActionsModule;
