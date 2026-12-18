// Pure sprint-duel rules (Stage 1 duel rebuild). Everything here is
// deterministic and side-effect free so the integrity rules can be
// proof-tested directly; server/src/actions.ts owns storage, escrow,
// and the live Coinbase price, and calls these for every decision.
//
// The rules, in one place (duel clarity, 2026-12-12):
// - Both sides trade an isolated duel portfolio with IDENTICAL buying
//   power (DUEL_BUYING_POWER duel coins), whatever their wallet holds.
// - Exposure is four named bets — Out / 1/4 in / 1/2 in / All in
//   (0/25/50/100% of buying power). One tap sets the whole bet.
// - Settlement is POINTS only: the big shown number (return) picks
//   the winner, the pot, MMR, and the series game. The 5-part
//   weighted score (Returns 40 · Risk control 25 · Consistency 15 ·
//   Activity 10 · Winner bonus 10) is result-screen badges/breakdown
//   only — it never decides anything.
// - Forfeit only a player who NEVER TAPPED: no sealed pick above
//   Out and no exposure change all duel. Void + refund only if
//   neither side ever tapped (or a dead points tie laps can't break,
//   or the final-window feed stall). Picking a bet and holding it is
//   a valid play — stopping trading can never earn a refund.
// - Display points: 1 point = 0.01% return on buying power.
// - Caps: max 5 duels/hour, max 3 games per opponent per 24h (series
//   games count; void games do not), max 60 trades/hour.

export const DUEL_BUYING_POWER = 1000;
export const SEALED_PICK_OPTIONS = [0, 25, 50, 100] as const;
export const SEALED_SECONDS = 10;
export const SPRINT_SECONDS = 180;
// After the sealed cards flip and both fills land at the shared
// price, the sprint clock starts this much later — the flip + fill
// price get their moment before the 3 minutes run.
export const REVEAL_PAUSE_MS = 2000;
export const QUALIFYING_FRACTION = 0.1;
export const MIN_QUALIFYING_TRADES = 3;
export const MAX_DUELS_PER_HOUR = 5;
export const MAX_GAMES_PER_OPPONENT_24H = 3;
export const MAX_TRADES_PER_HOUR = 60;
// Bot rival move times, seconds after the sprint starts. Every bot
// always taps (sealed pick and/or moves), so a player who never taps
// forfeits — while a player who picks a bet and holds settles on
// points like anyone else. The third move lands at 2:20
// (Stage 2): its buy/sell reveal (+20s) and the 2:30 holdings
// snapshot both land before the 2:50 order lock, so the final bell
// sequence reads cleanly instead of stacking on one second.
export const BOT_MOVE_OFFSETS_SEC = [40, 95, 140] as const;

// --- Stage 2: the middle and the ending ------------------------------
// Final bell timeline (seconds after the sprint starts):
//   2:00 timer gold + closing-stretch chart emphasis
//   2:30 holdings snapshot flips (both exposures revealed)
//   2:50 orders lock — no new trades accepted server-side
//   3:00 bell — settlement price is the average of the real Coinbase
//        ticks sampled over the final 10 seconds (anti-sniping); a
//        feed stall in that window voids + refunds both sides.
// Rival moves blip on the chart when they happen; buy/sell reveals
// 20s later. Laps: the leader at each 30s mark takes a lap dot
// (6 laps); laps break points ties only, never override points.
export const FINAL_MINUTE_SEC = 120;
export const SNAPSHOT_SEC = 150;
export const ORDER_LOCK_SEC = 170;
export const RIVAL_REVEAL_DELAY_SEC = 20;
export const LAP_INTERVAL_SEC = 30;
export const LAP_COUNT = 6;
export const SETTLEMENT_WINDOW_SEC = 10;
// A final window is trustworthy only with at least this many real
// sampled ticks, no gap longer than this between consecutive ticks
// inside the window, and a tick close enough to the bell. Anything
// less is a feed stall: void + refund, never settle on a guess.
export const SETTLEMENT_MIN_TICKS = 4;
export const SETTLEMENT_MAX_GAP_MS = 4500;
export const SETTLEMENT_LAST_TICK_MS = 3500;

export function clampN(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export function isQualifyingTrade(
  coinsMoved: number,
  buyingPower: number,
  kind: "sealed_open" | "buy" | "sell",
): boolean {
  if (kind === "sealed_open") return coinsMoved > 0;
  return coinsMoved >= buyingPower * QUALIFYING_FRACTION - 1e-9;
}

// Activity badge raw score (0–100): full credit at 3 taps (a sealed
// pick above Out counts as the first), flat after that. Badges only
// — activity never decides settlement.
export function activityRaw(taps: number): number {
  return (Math.min(taps, MIN_QUALIFYING_TRADES) / MIN_QUALIFYING_TRADES) * 100;
}

// Did this side ever tap? A sealed pick above Out, or any exposure
// change during the sprint. Picking Out and never touching the
// buttons again is never tapping — the one forfeit left.
export function sideTapped(input: {
  pickPct: number | null;
  exposureChanges: number;
}): boolean {
  return (input.pickPct ?? 0) > 0 || input.exposureChanges > 0;
}

// 1 point = 0.01% return. returnPct is in percent (0.05 = +0.05%).
export function pointsFromReturnPct(returnPct: number): number {
  return returnPct * 100;
}

export type ScorePart = {
  key: string;
  label: string;
  raw: number;
  weight: number;
  contribution: number;
};

// The 5-part badge score. R is the return in sprint points mapped
// onto 0–100 (50 = flat, ±50 points saturates) so a 3-minute move
// actually moves it; K (risk control) and C (consistency) are
// supplied by the caller from the duel's tick record; A is capped at
// 3 taps; B is the winner bonus. Shown on the result screen as
// badges/breakdown — points alone settle the duel.
export function scoreParts(input: {
  points: number;
  riskRaw: number;
  consistencyRaw: number;
  taps: number;
  winner: boolean;
}): { parts: ScorePart[]; total: number } {
  const raw = [
    { key: "R", label: "Returns", raw: clampN(50 + input.points, 0, 100), weight: 0.4 },
    { key: "K", label: "Risk control", raw: clampN(input.riskRaw, 0, 100), weight: 0.25 },
    { key: "C", label: "Consistency", raw: clampN(input.consistencyRaw, 0, 100), weight: 0.15 },
    { key: "A", label: "Activity", raw: activityRaw(input.taps), weight: 0.1 },
    { key: "B", label: "Winner bonus", raw: input.winner ? 10 : 0, weight: 0.1 },
  ];
  const parts = raw.map((p) => ({ ...p, contribution: p.raw * p.weight }));
  return { parts, total: parts.reduce((s, p) => s + p.contribution, 0) };
}

export type SettleDecision =
  | { kind: "void"; reason: "neither_tapped" | "dead_tie" }
  | { kind: "forfeit"; winner: "you" | "opponent" }
  | { kind: "points"; winner: "you" | "opponent" };

// Points pick the winner — the same number the live screen shows.
// The only forfeit is never tapping at all; the only voids here are
// neither side tapping and a dead points tie the laps can't break
// (both sides holding the identical bet wire-to-wire). Laps break a
// points tie (displayed points equal, within 0.05) and nothing else.
export function settleDecision(input: {
  yourTapped: boolean;
  oppTapped: boolean;
  yourPoints: number;
  oppPoints: number;
  yourLaps?: number;
  oppLaps?: number;
}): SettleDecision {
  if (!input.yourTapped && !input.oppTapped)
    return { kind: "void", reason: "neither_tapped" };
  if (!input.yourTapped) return { kind: "forfeit", winner: "opponent" };
  if (!input.oppTapped) return { kind: "forfeit", winner: "you" };
  const diff = input.yourPoints - input.oppPoints;
  if (Math.abs(diff) < 0.05) {
    const lapDiff = (input.yourLaps ?? 0) - (input.oppLaps ?? 0);
    if (lapDiff !== 0)
      return { kind: "points", winner: lapDiff > 0 ? "you" : "opponent" };
    return { kind: "void", reason: "dead_tie" };
  }
  return { kind: "points", winner: diff > 0 ? "you" : "opponent" };
}

// --- laps -------------------------------------------------------------
// One lap dot per 30s mark (0:30 … 3:00), awarded to whoever leads on
// equity in the sampled tick record at that mark. A mark with no tick
// near it (feed gap) or a dead-even tick awards no dot — laps are
// read off the real record, never reconstructed. The final mark uses
// the last tick at or before the bell (settlement equities are
// computed at the final-window average, close enough that the tick
// record is the honest lap source).

export type DuelTickPoint = {
  tMs: number;
  price: number;
  yourEquity: number;
  oppEquity: number;
};

export type LapState = {
  // One entry per lap mark that has passed: who took it, or null for
  // dead-even / no tick near the mark.
  winners: Array<"you" | "opponent" | null>;
  yourLaps: number;
  oppLaps: number;
};

export function computeLaps(
  ticks: DuelTickPoint[],
  sprintStartMs: number,
  nowMs: number,
): LapState {
  const winners: Array<"you" | "opponent" | null> = [];
  for (let lap = 1; lap <= LAP_COUNT; lap++) {
    const markMs = sprintStartMs + lap * LAP_INTERVAL_SEC * 1000;
    if (nowMs < markMs) break;
    // The tick closest to the mark, preferring at-or-before; it must
    // sit within 6s of the mark or the lap goes unawarded.
    let best: DuelTickPoint | null = null;
    for (const t of ticks) {
      if (Math.abs(t.tMs - markMs) > 6000) continue;
      if (!best || Math.abs(t.tMs - markMs) < Math.abs(best.tMs - markMs)) {
        best = t;
      }
    }
    if (!best || Math.abs(best.yourEquity - best.oppEquity) < 0.01) {
      winners.push(null);
    } else {
      winners.push(best.yourEquity > best.oppEquity ? "you" : "opponent");
    }
  }
  return {
    winners,
    yourLaps: winners.filter((w) => w === "you").length,
    oppLaps: winners.filter((w) => w === "opponent").length,
  };
}

// --- final-window settlement price ------------------------------------
// The settlement price is the plain average of the real Coinbase
// ticks sampled in the final 10 seconds (a small grace past the bell
// catches the tick the settling poll itself records). The window is
// assessed, not assumed: too few ticks, a long gap, or no tick near
// the bell means the feed stalled and the duel must void + refund
// rather than settle on a stale or invented price.

export type SettlementWindow =
  | { ok: true; price: number; tickCount: number }
  | { ok: false; tickCount: number; reason: string };

export function assessSettlementWindow(
  ticks: DuelTickPoint[],
  sprintEndMs: number,
): SettlementWindow {
  const windowStart = sprintEndMs - SETTLEMENT_WINDOW_SEC * 1000;
  const inWindow = ticks
    .filter((t) => t.tMs >= windowStart && t.tMs <= sprintEndMs + 2000)
    .sort((a, b) => a.tMs - b.tMs);
  if (inWindow.length < SETTLEMENT_MIN_TICKS) {
    return {
      ok: false,
      tickCount: inWindow.length,
      reason: `only ${inWindow.length} price tick${inWindow.length === 1 ? "" : "s"} landed in the final 10 seconds`,
    };
  }
  for (let i = 1; i < inWindow.length; i++) {
    const prev = inWindow[i - 1];
    const cur = inWindow[i];
    if (prev && cur && cur.tMs - prev.tMs > SETTLEMENT_MAX_GAP_MS) {
      return {
        ok: false,
        tickCount: inWindow.length,
        reason: "the price feed stalled mid-window in the final 10 seconds",
      };
    }
  }
  const last = inWindow[inWindow.length - 1];
  if (!last || sprintEndMs - last.tMs > SETTLEMENT_LAST_TICK_MS) {
    return {
      ok: false,
      tickCount: inWindow.length,
      reason: "no price tick landed near the bell",
    };
  }
  const price =
    inWindow.reduce((s, t) => s + t.price, 0) / inWindow.length;
  return { ok: true, price, tickCount: inWindow.length };
}

// --- turning point (result replay) ------------------------------------
// The last moment the lead changed hands, read off the tick record's
// equities. Returns the tick index/time where the new leader first
// shows, or null when one side led wire-to-wire (or it stayed even).

export type TurningPoint = {
  tMs: number;
  leader: "you" | "opponent";
  price: number;
};

export function lastLeadChange(ticks: DuelTickPoint[]): TurningPoint | null {
  let leader: "you" | "opponent" | null = null;
  let change: TurningPoint | null = null;
  for (const t of ticks) {
    const diff = t.yourEquity - t.oppEquity;
    if (Math.abs(diff) < 0.01) continue;
    const nowLeader = diff > 0 ? "you" : "opponent";
    if (leader && nowLeader !== leader) {
      change = { tMs: t.tMs, leader: nowLeader, price: t.price };
    }
    leader = nowLeader;
  }
  return change;
}

// Risk control from the equity tick record: 100 with no dip, losing
// 10 raw points per 0.1% of max drawdown from the equity peak.
export function riskRawFromEquities(equities: number[], buyingPower: number): number {
  if (equities.length === 0 || buyingPower <= 0) return 100;
  let peak = buyingPower;
  let maxDdPct = 0;
  for (const e of equities) {
    if (e > peak) peak = e;
    const dd = ((peak - e) / buyingPower) * 100;
    if (dd > maxDdPct) maxDdPct = dd;
  }
  return clampN(100 - maxDdPct * 100, 0, 100);
}

// Consistency: share of sampled ticks spent at or above buying power
// (green time). Too few ticks to judge reads neutral.
export function consistencyRawFromEquities(
  equities: number[],
  buyingPower: number,
): number {
  if (equities.length < 3) return 50;
  const green = equities.filter((e) => e >= buyingPower).length;
  return (green / equities.length) * 100;
}

// --- caps ------------------------------------------------------------

export function opponentGamesLast24h(
  duels: Array<{ opponent: string; status: string; createdAt: Date }>,
  opponent: string,
  nowMs: number,
): number {
  const key = opponent.trim().toLowerCase();
  return duels.filter(
    (d) =>
      d.opponent.trim().toLowerCase() === key &&
      d.status !== "void" &&
      nowMs - d.createdAt.getTime() < 24 * 3600_000,
  ).length;
}

export function opponentCapReached(gamesLast24h: number): boolean {
  return gamesLast24h >= MAX_GAMES_PER_OPPONENT_24H;
}

// --- series (best-of-3) ----------------------------------------------

export type SeriesState = {
  yourWins: number;
  oppWins: number;
  decided: boolean;
  seriesWinner: "you" | "opponent" | null;
  nextGameNumber: number; // game a Run-it-back would start (1 = new series)
  isDecider: boolean; // next game is game 3 at 1–1
};

export function seriesState(
  games: Array<{ status: string; winner: string | null }>,
): SeriesState {
  const completed = games.filter((g) => g.status === "completed");
  const yourWins = completed.filter((g) => g.winner === "you").length;
  const oppWins = completed.length - yourWins;
  const decided = yourWins >= 2 || oppWins >= 2;
  const nextGameNumber = decided ? 1 : completed.length + 1;
  return {
    yourWins,
    oppWins,
    decided,
    seriesWinner: decided ? (yourWins >= 2 ? "you" : "opponent") : null,
    nextGameNumber,
    isDecider: !decided && yourWins === 1 && oppWins === 1,
  };
}

// --- bot rival behavior ----------------------------------------------
// The bot's sealed pick and in-sprint moves come from its published
// league style plus a per-duel seed (duel id + rival name) and the
// real price move since the opening fill. They never read the
// player's pick, exposure, or trades.

export function botSeed(duelId: number, opponent: string): number {
  let seed = duelId * 7919;
  for (const ch of opponent) seed = (seed * 31 + ch.charCodeAt(0)) % 100000;
  return seed;
}

export function seededRnd(seed: number, salt: number): number {
  const x = Math.sin(seed + salt * 9973) * 10000;
  return x - Math.floor(x);
}

// Sealed picks by habit: Breakout/Holder start in, Dip waits for a
// pullback, Closer starts light and acts late.
const BOT_PICK_TABLE: Record<string, number[]> = {
  "Breakout Chaser": [50, 100],
  "Dip Buyer": [0, 25],
  Holder: [100, 100],
  Closer: [25, 50],
};

export function botPickPct(opponent: string, seed: number): number {
  const table = BOT_PICK_TABLE[botStyleFor(opponent).style] ?? [25, 50];
  const idx = Math.floor(seededRnd(seed, 11) * table.length);
  return table[Math.min(idx, table.length - 1)] ?? 50;
}

// Desired BTC exposure (% of buying power) for bot move `moveIndex`
// (0,1,2), given the price move since the opening fill in percent.
// The habit decides: Dip Buyer adds on weakness / trims strength,
// Breakout Chaser buys strength / cuts weakness, Holder mostly
// holds with qualifying trims, Closer builds late. Every returned
// target differs from current exposure by at least 15 points so the
// move always qualifies (>= 10% of power).
export function botTargetPct(input: {
  opponent: string;
  moveIndex: number;
  priceMovePct: number;
  currentExposurePct: number;
  seed: number;
}): number {
  const up = input.priceMovePct >= 0;
  const strong = Math.abs(input.priceMovePct) >= 0.05;
  let desired: number;
  switch (botStyleFor(input.opponent).style) {
    case "Breakout Chaser":
      desired = up ? (strong ? 100 : 75) : 25;
      break;
    case "Dip Buyer":
      desired = up ? 25 : strong ? 100 : 75;
      break;
    case "Holder":
      desired = [75, 100, 75][input.moveIndex] ?? 100;
      break;
    case "Closer":
      // Quiet early (first move is a light probe), decisive late:
      // final move rides the move if it is working, else steps aside.
      desired = input.moveIndex === 0 ? 50 : input.moveIndex === 1 ? (up ? 75 : 25) : up ? 100 : 0;
      break;
  }
  const cur = input.currentExposurePct;
  if (Math.abs(desired - cur) < 15) {
    const dir = desired > cur ? 1 : desired < cur ? -1 : input.moveIndex % 2 === 0 ? -1 : 1;
    desired = clampN(cur + dir * 25, 0, 100);
    if (Math.abs(desired - cur) < 15) desired = clampN(cur - dir * 25, 0, 100);
  }
  return Math.round(desired);
}

// --- Stage 3: habits, bank, bounty, quarter rule, rivalry -----------
export const BOT_DAILY_BANK = 500;
export const BOUNTY_FRACTION = 0.2;
export const BOUNTY_MIN_STREAK = 3;
export const QUARTER_RULE_MULTIPLE = 4; // stake <= 25% of wallet
export const COMEBACK_WALLET_UNDER = 200;
export const COMEBACK_WIN_COINS = 25;
export const COMEBACK_MAX_PAID_WINS_PER_DAY = 4;
export const NEMESIS_XP_BONUS = 25; // doubles the 25 XP duel-win credit

export type BotStyle = "Dip Buyer" | "Breakout Chaser" | "Holder" | "Closer";

// Existing named rivals keep their identity/history and map onto the
// four published habits. The habit is what actually trades.
export const BOT_STYLES: Record<string, { style: BotStyle; habit: string }> = {
  Nova: { style: "Breakout Chaser", habit: "Buys strength and new highs; cuts fast when the move fails." },
  BearTrap: { style: "Dip Buyer", habit: "Buys pullbacks, trims into pumps." },
  KasKing: { style: "Dip Buyer", habit: "Adds on weakness, sells strength back into the range." },
  SteadyEddie: { style: "Closer", habit: "Quiet early, acts late — most of his trading lands in the final minute." },
  PixelPete: { style: "Breakout Chaser", habit: "Probes first, then chases a confirmed break." },
  HodlQueen: { style: "Holder", habit: "Sealed pick, then mostly holds — small trims, re-added." },
};

export function botStyleFor(opponent: string): { style: BotStyle; habit: string } {
  return BOT_STYLES[opponent] ?? { style: "Holder", habit: "Sealed pick, then mostly holds." };
}

// Move offsets per habit. Every bot still makes its 3 moves before
// the 2:50 lock; the Closer's are simply late.
export function botMoveOffsetsSec(opponent: string): readonly number[] {
  return botStyleFor(opponent).style === "Closer" ? [105, 140, 160] : BOT_MOVE_OFFSETS_SEC;
}

export function quarterRequirement(wager: number): number {
  return wager * QUARTER_RULE_MULTIPLE;
}
export function quarterRuleOk(balance: number, wager: number): boolean {
  return wager > 0 && balance >= quarterRequirement(wager);
}
export function bountyForWager(wager: number): number {
  return Math.round(wager * BOUNTY_FRACTION);
}

export type RivalryStatus = "none" | "rival" | "nemesis" | "solved";
export function rivalryStatus(wins: number, losses: number): RivalryStatus {
  if (wins - losses >= 3) return "solved";
  if (losses - wins >= 2) return "nemesis";
  if (wins + losses >= 3) return "rival";
  return "none";
}

// Pure Stage 3 record math (plain rows in, figures out) — the server
// feeds stored duels + Detroit day keys; proofs feed fixtures.
export type DuelRecordRow = {
  opponent: string;
  status: string;
  winner: string | null;
  wager: number;
  kind?: string | null;
  bountyCoins?: number | null;
  bountyHolder?: string | null;
  completedDayKey?: string | null;
};
export function completedRecord(rows: DuelRecordRow[]): DuelRecordRow[] {
  return rows.filter((d) => d.status === "completed" && d.winner != null);
}
export function winStreak(rows: DuelRecordRow[], side: "you" | "opponent", opponent?: string): number {
  const done = completedRecord(rows).filter(
    (d) => !opponent || d.opponent.trim().toLowerCase() === opponent.trim().toLowerCase(),
  );
  let n = 0;
  for (let i = done.length - 1; i >= 0; i--) {
    if (done[i]?.winner === side) n++;
    else break;
  }
  return n;
}
// Longest run of completed-duel wins anywhere in the record (the
// Profile fighter card's best streak) — same completedRecord order
// winStreak reads, so current and best can never disagree.
export function bestWinStreak(rows: DuelRecordRow[], side: "you" | "opponent"): number {
  let best = 0;
  let run = 0;
  for (const d of completedRecord(rows)) {
    run = d.winner === side ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}
export function bankNetLost(rows: DuelRecordRow[], opponent: string, dayKey: string): number {
  const key = opponent.trim().toLowerCase();
  let net = 0;
  for (const d of completedRecord(rows)) {
    if (d.opponent.trim().toLowerCase() !== key || d.completedDayKey !== dayKey) continue;
    if (d.kind === "comeback") {
      if (d.winner === "you") net += COMEBACK_WIN_COINS;
    } else if (d.winner === "you") {
      net += d.wager + (d.bountyHolder === "opponent" ? (d.bountyCoins ?? 0) : 0);
    } else {
      net -= d.wager + (d.bountyHolder === "you" ? (d.bountyCoins ?? 0) : 0);
    }
  }
  return net;
}
export function bankState(rows: DuelRecordRow[], opponent: string, dayKey: string) {
  const netLost = bankNetLost(rows, opponent, dayKey);
  const lost = Math.min(BOT_DAILY_BANK, Math.max(0, netLost));
  return { netLost, lost, remaining: BOT_DAILY_BANK - lost, resting: netLost >= BOT_DAILY_BANK };
}
export function bountyPaidOnDay(rows: DuelRecordRow[], opponent: string, dayKey: string): boolean {
  const key = opponent.trim().toLowerCase();
  return completedRecord(rows).some(
    (d) =>
      d.opponent.trim().toLowerCase() === key &&
      (d.bountyCoins ?? 0) > 0 &&
      d.bountyHolder != null &&
      d.winner !== d.bountyHolder &&
      d.completedDayKey === dayKey,
  );
}
export function bountyDecision(
  rows: DuelRecordRow[],
  opponent: string,
  wager: number,
  dayKey: string,
): { holder: "you" | "opponent"; coins: number; streak: number } | null {
  if (wager <= 0 || bountyPaidOnDay(rows, opponent, dayKey)) return null;
  const yours = winStreak(rows, "you");
  const bots = winStreak(rows, "opponent", opponent);
  if (yours < BOUNTY_MIN_STREAK && bots < BOUNTY_MIN_STREAK) return null;
  if (bots >= BOUNTY_MIN_STREAK && bots >= yours)
    return { holder: "opponent", coins: bountyForWager(wager), streak: bots };
  return { holder: "you", coins: bountyForWager(wager), streak: yours };
}
export function comebackPaidWinsOnDay(rows: DuelRecordRow[], dayKey: string): number {
  return completedRecord(rows).filter(
    (d) => d.kind === "comeback" && d.winner === "you" && d.completedDayKey === dayKey,
  ).length;
}

// --- Massive Upgrade Phase 1: titles (pure rules) --------------------
// Champion Belt shot streak + Richest Crown transfer decision, kept
// pure so the exact boundary cases (tie keeps the crown, 2,501 takes
// it from 2,500, 3 straight wins vs 2+ rivals) are fixture-provable
// without touching a real wallet. actions.ts owns storage and feeds
// these the stored record.

export type ShotRow = {
  id: number;
  opponent: string;
  status: string;
  winner: string | null;
  kind?: string | null;
};

// Trailing wins in completed WAGERED duels after the shot epoch.
// Comeback (free) and title games never count — the shot cannot be
// farmed free; voids are not completed and never break the streak.
// Gauntlet rounds are wagered (fixed 25) and count like standard.
export function shotStreak(
  rows: ShotRow[],
  epochAfterDuelId: number,
): { streak: number; rivalsBeaten: number } {
  const done = rows
    .filter(
      (d) =>
        d.id > epochAfterDuelId &&
        d.status === "completed" &&
        d.winner != null &&
        (d.kind === "standard" || d.kind === "gauntlet"),
    )
    .sort((a, b) => a.id - b.id);
  let streak = 0;
  const rivals = new Set<string>();
  for (let i = done.length - 1; i >= 0; i--) {
    const d = done[i];
    if (!d || d.winner !== "you") break;
    streak++;
    rivals.add(d.opponent.trim().toLowerCase());
  }
  return { streak, rivalsBeaten: rivals.size };
}

export type CrownSeat = { kind: "you" | "bot"; name: string; stack: number };

// Crown transfer decision: strictly greater than the holder's current
// stack takes it; ties stay with the holder. Among challengers the
// highest stack wins, the player wins an exact tie, then name order —
// deterministic. Returns the new holder seat, or null when the crown
// stays (including every tie).
export function crownTransfer(
  seats: CrownSeat[],
  holderKind: "you" | "bot",
  holderName: string,
): CrownSeat | null {
  const holder =
    seats.find(
      (s) =>
        s.kind === holderKind &&
        (s.kind === "you" ||
          s.name.toLowerCase() === holderName.toLowerCase()),
    ) ?? seats[0];
  if (!holder) return null;
  const best = seats
    .filter((s) => s !== holder)
    .sort(
      (a, b) =>
        b.stack - a.stack ||
        (a.kind === "you" ? -1 : b.kind === "you" ? 1 : 0) ||
        a.name.localeCompare(b.name),
    )[0];
  return best && best.stack > holder.stack ? best : null;
}
