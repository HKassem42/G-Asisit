import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";
import {
AVATARS,
AvatarFace,
AvatarWithLevel,
LevelRing,
RING_COLORS, avatarById,
botAvatarId,
botRingHex,
ringHex,
type AvatarId,
type RingColorId
} from "./avatars";

// Form inputs take their limits from the actions' request schemas
// (platform v29): spread the matching field onto each input instead
// of hand-writing maxLength / min / max beside it.
const FIELDS = actionFields<typeof Actions>();

type State = ApiResponse<typeof api, "getState">;
type Duel = State["duels"][number];
type QuestState = ApiResponse<typeof api, "getQuestState">;
type PatternState = ApiResponse<typeof api, "getPatternState">;
type PatternRound = PatternState["rounds"][number];
type PatternAnswer = ApiResponse<typeof api, "answerPatternRound">;
type LeagueActivity = ApiResponse<typeof api, "getLeagueActivity">;
type LeagueEntry = LeagueActivity["entries"][number];
type TraderLevel = ApiResponse<typeof api, "getTraderLevel">;
type DailyPickState = ApiResponse<typeof api, "getDailyPick">;
type DailyPickRow = DailyPickState["today"];
type DailySetupState = ApiResponse<typeof api, "getDailySetup">;
type DailySetup = NonNullable<DailySetupState["setup"]>;

// Levels copied from the Setup of the Day onto the Trade chart.
// Purely local chart state (plus a localStorage copy so a refresh
// keeps the lines): copying never calls a server action, so no
// coins, positions, or orders can move. dayKey ties the lines to
// the Detroit day whose setup produced them — the App only hands
// them to the chart while the server's setup is for that same day,
// so yesterday's lines can never linger into a new day.
type ChartSetupLevels = {
  dayKey: string;
  bias: "long" | "short";
  entryLow: number;
  entryHigh: number;
  stop: number;
  target: number;
};

// ---------- formatting helpers ----------

function fmtPrice(n: number): string {
  if (n >= 1000)
    return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(4);
}

function fmtQty(n: number): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

// Candle timestamps are epoch seconds (Coinbase). Readouts speak
// Detroit time — Kass's timezone — with a 12-hour clock.
function fmtDetroitTime(epochSec: number): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Detroit",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(epochSec * 1000));
}

// ---------- motion helpers (60fps / Bencho / Ripplix craft) ----------
// One spring family for the whole game: ease-out cubic for entrances,
// transform + opacity only, and every helper below collapses to an
// instant swap under prefers-reduced-motion.

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

// Animated number: rolls from its previous value to the new one
// (from 0 on first mount) over ~650ms with an ease-out cubic — the
// odometer treatment, used ONLY for hero / wallet numbers, never
// for dense rows (those must flash or swap, not count).
function useAnimatedNumber(value: number, duration = 650): number {
  const reduced = usePrefersReducedMotion();
  const [display, setDisplay] = useState(0);
  const fromRef = useRef(0);
  useEffect(() => {
    if (reduced) {
      fromRef.current = value;
      setDisplay(value);
      return;
    }
    const from = fromRef.current;
    if (from === value) {
      setDisplay(value);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      // Clamp BOTH ends: a rAF timestamp can precede the
      // performance.now() start (frame-boundary / virtual-time
      // clocks), and an unclamped negative t explodes the ease —
      // the wallet pill and duel final scores rendered values like
      // −88,091,470 mid-animation in the running game.
      const t = Math.min(1, Math.max(0, (now - start) / duration));
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplay(from + (value - from) * eased);
      if (t < 1) {
        raf = requestAnimationFrame(tick);
      } else {
        fromRef.current = value;
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, reduced, duration]);
  return display;
}

function AnimatedNumber({
  value,
  format,
  className,
}: {
  value: number;
  format: (n: number) => string;
  className?: string;
}) {
  const display = useAnimatedNumber(value);
  return (
    <span className={className} aria-label={format(value)}>
      <span aria-hidden>{format(display)}</span>
    </span>
  );
}

// Duel-score reveal: counts 0 → final score once, when it mounts.
function ScoreCountUp({ value }: { value: number }) {
  const display = useAnimatedNumber(value, 750);
  return (
    <span aria-label={value.toFixed(1)}>
      <span aria-hidden>{display.toFixed(1)}</span>
    </span>
  );
}

// Sliding-pill segmented control (Bencho / Ripplix pattern): one
// pill glides behind the labels — transform + width on a damped
// ease — instead of the active button snapping its colors.
function SlidingSegmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  pillFor,
  textFor,
  rounded = "rounded-full",
  trackStyle,
  inactiveText = "var(--dim)",
}: {
  options: Array<[T, string]>;
  value: T;
  onChange: (v: T) => void;
  ariaLabel: string;
  pillFor: (v: T) => string;
  textFor: (v: T) => string;
  rounded?: string;
  // Family tint for the track + unselected labels, so a control's
  // color family reads even before anything is selected (the
  // violet chart-type switch). Defaults keep the neutral track.
  trackStyle?: CSSProperties;
  inactiveText?: string;
}) {
  const reduced = usePrefersReducedMotion();
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [pill, setPill] = useState<{ x: number; w: number } | null>(null);
  const activeIdx = options.findIndex(([v]) => v === value);

  useEffect(() => {
    const measure = () => {
      const btn = btnRefs.current[activeIdx];
      if (btn) setPill({ x: btn.offsetLeft, w: btn.offsetWidth });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [activeIdx, options.length]);

  return (
    <div
      ref={wrapRef}
      className={`relative flex items-center gap-1 bg-[var(--surface2)] p-1 ${rounded}`}
      style={trackStyle}
      role="group"
      aria-label={ariaLabel}
    >
      {pill ? (
        <span
          aria-hidden
          className={`absolute top-1 bottom-1 ${rounded}`}
          style={{
            left: 0,
            width: pill.w,
            transform: `translateX(${pill.x}px)`,
            background: pillFor(value),
            transition: reduced
              ? "none"
              : "transform 280ms cubic-bezier(0.32,0.72,0,1), width 280ms cubic-bezier(0.32,0.72,0,1), background-color 200ms ease",
          }}
        />
      ) : null}
      {options.map(([v, label], i) => (
        <button
          key={v}
          ref={(el) => {
            btnRefs.current[i] = el;
          }}
          type="button"
          aria-pressed={value === v}
          onClick={() => onChange(v)}
          className={`relative z-10 flex-1 py-2 text-[13px] font-black ${rounded}`}
          style={{
            color: value === v ? textFor(v) : inactiveText,
            transition: "color 160ms ease, transform 120ms ease-out",
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

// ---------- scoring engine (blueprint §6) ----------
// Score = 0.40·R + 0.25·K + 0.15·C + 0.10·A + 0.10·B
// R: returns normalized 0–100, capped at ±50%
// K: risk-adjusted (Sharpe-ish); penalized when trades < 3
// C: consistency = winning trades / total trades
// A: activity = min(trades / 10, 1) × 100
// B: bonus = +10 winner, 0 loser (as written in V3)

function computeScore(input: {
  returnsPct: number;
  sharpe: number;
  winRate: number;
  trades: number;
  winner: boolean;
}) {
  const r = clamp(input.returnsPct, -50, 50) + 50;
  let k = clamp(((input.sharpe + 1) / 4) * 100, 0, 100);
  const kPenalized = input.trades < 3;
  if (kPenalized) k = k * 0.5;
  const c = clamp(input.winRate, 0, 100);
  const a = Math.min(input.trades / 10, 1) * 100;
  const b = input.winner ? 10 : 0;
  const parts = [
    { key: "R", label: "Returns", raw: r, weight: 0.4 },
    { key: "K", label: "Risk control", raw: k, weight: 0.25 },
    { key: "C", label: "Consistency", raw: c, weight: 0.15 },
    { key: "A", label: "Activity", raw: a, weight: 0.1 },
    { key: "B", label: "Badge bonus", raw: b, weight: 0.1 },
  ];
  const total = parts.reduce((sum, p) => sum + p.raw * p.weight, 0);
  return { parts, total, kPenalized };
}

// ---------- league identity, derived from real state ----------
// The MMR tier (Bronze → Platinum) comes from the wallet's real MMR —
// the same number the server moves when a duel finishes (+25 win /
// −15 loss). levelOf below is the MMR-band number the bot league
// cards carry (rivals have no XP record) and the head-to-head
// compare reads for both sides. The PLAYER's own Trader Level is a
// different thing: XP-derived server-side from the real record
// (getTraderLevel) — it is never computed here from MMR.

function levelOf(mmr: number): number {
  return Math.max(1, Math.floor((mmr - 1000) / 100) + 1);
}

function tierOf(mmr: number): string {
  if (mmr >= 1250) return "Platinum";
  if (mmr >= 1100) return "Gold";
  if (mmr >= 950) return "Silver";
  return "Bronze";
}

// Badges are earned strictly from the player's real record; unearned
// badges render locked with the requirement named. desc says what the
// badge is; progress / progressLabel measure the real record against
// the requirement (the badge sheet's progress bar reads them).
type Badge = {
  name: string;
  req: string;
  earned: boolean;
  desc: string;
  progress: number; // 0..1 toward the requirement
  progressLabel: string;
};

function badgesOf(s: {
  wins: number;
  completed: number;
  winRate: number;
  btcTrades: number;
  balance: number;
  mmr: number;
}): Badge[] {
  return [
    {
      name: "First Win",
      req: "Win a duel",
      earned: s.wins >= 1,
      desc: "The first pot you ever take home. Every league career starts with one win.",
      progress: clamp(s.wins / 1, 0, 1),
      progressLabel: `${Math.min(s.wins, 1)} of 1 duel wins`,
    },
    {
      name: "Sharpshooter",
      req: "60%+ win rate across 3+ finished duels",
      earned: s.completed >= 3 && s.winRate >= 60,
      desc: "Proof you don't just play a lot — you win clean, at a 60% clip or better.",
      progress: clamp(Math.min(s.completed / 3, s.winRate / 60), 0, 1),
      progressLabel: `${Math.min(s.completed, 3)} of 3 finished duels · ${Math.round(s.winRate)}% win rate (needs 60%)`,
    },
    {
      name: "Active Trader",
      req: "Record 10 BTC/USD trades",
      earned: s.btcTrades >= 10,
      desc: "For putting real reps in on the Trade tab — ten BTC/USD trades on the record.",
      progress: clamp(s.btcTrades / 10, 0, 1),
      progressLabel: `${Math.min(s.btcTrades, 10)} of 10 BTC/USD trades`,
    },
    {
      name: "Veteran",
      req: "Finish 5 duels",
      earned: s.completed >= 5,
      desc: "Five finished duels, win or lose. The league respects players who finish what they start.",
      progress: clamp(s.completed / 5, 0, 1),
      progressLabel: `${Math.min(s.completed, 5)} of 5 finished duels`,
    },
    {
      name: "Coin Baron",
      req: "Hold 1,000 coins",
      earned: s.balance >= 1000,
      desc: "A four-figure free-coin balance — double the 500 every player starts with.",
      progress: clamp(s.balance / 1000, 0, 1),
      progressLabel: `${Math.min(s.balance, 1000).toLocaleString()} of 1,000 free coins`,
    },
    {
      name: "League Ready",
      req: "Reach 1100 MMR (Gold tier)",
      earned: s.mmr >= 1100,
      desc: "Gold-tier standing. Your MMR says you belong in the league's upper half.",
      progress: clamp(s.mmr / 1100, 0, 1),
      progressLabel: `${s.mmr} of 1,100 MMR`,
    },
  ];
}

// ---------- shared bits ----------

// One section pattern app-wide: a small-caps title, at most one
// caption line, then the block's card. Sections own their top gap
// (mt-5 / mt-6 on the <section>) so blocks never flow into each other.
function SectionTitle({
  children,
  right,
}: {
  children: string;
  right?: string;
  num?: string;
}) {
  return (
    <div className="mb-3">
      <h2 className="font-display text-[13px] leading-none font-extrabold tracking-[0.16em] text-[var(--text)] uppercase">
        {children}
      </h2>
      {right ? (
        <p className="mt-1.5 text-[12px] leading-snug text-[var(--dim)]">{right}</p>
      ) : null}
    </div>
  );
}

const inputCls =
  "w-full rounded-2xl border border-[var(--border)] bg-[var(--surface2)] px-3 py-2.5 text-[var(--text)] placeholder:text-[var(--faint)] focus:outline-2 focus:outline-[var(--accent)]";
const labelCls =
  "mb-1.5 block text-[11px] font-bold tracking-[0.08em] text-[var(--dim)] uppercase";
const primaryBtn =
  "rounded-full bg-[var(--accent)] px-5 py-2.5 font-display text-sm font-black tracking-wide text-[var(--accent-ink)] uppercase disabled:opacity-40";
const ghostBtn =
  "rounded-full border border-[var(--border-strong)] bg-[var(--surface2)] px-4 py-2 text-sm font-semibold text-[var(--text)] disabled:opacity-40";
const cardCls =
  "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] elev";

// ---------- icon system ----------
// One consistent line-icon set for the whole product: 24px grid,
// 1.7 stroke, round caps, currentColor. No emoji anywhere in the UI.
// One deliberate exception: the bottom tab bar uses the full-color
// TabIcon artwork further below — Kass explicitly prefers the
// colorful tab icons from his screenshot there.

type IconName =
  | "home"
  | "swords"
  | "chart"
  | "trophy"
  | "user"
  | "coin"
  | "bolt"
  | "refresh"
  | "clock"
  | "shield"
  | "chevron"
  | "x"
  | "bitcoin"
  | "layers"
  | "target"
  | "wallet"
  | "signal"
  | "check"
  | "lock"
  | "medal"
  | "flame"
  | "bell"
  | "sparkle"
  | "candles"
  | "gear"
  | "list";

const ICON_PATHS: Record<IconName, ReactNode> = {
  home: (
    <>
      <path d="M3.5 10.8 12 3.5l8.5 7.3" />
      <path d="M5.5 9.5V20a.8.8 0 0 0 .8.8h11.4a.8.8 0 0 0 .8-.8V9.5" />
      <path d="M9.8 20.5v-6h4.4v6" />
    </>
  ),
  swords: (
    <>
      <path d="m4 4 11.5 11.5" />
      <path d="M13.5 13.5 17 17l-2.5 2.5a1.4 1.4 0 0 1-2 0L10 17z" />
      <path d="M15.6 6.4 19 3l1 4.2-3.4 3.4" />
      <path d="m20 4-11.5 11.5" />
      <path d="M10.5 13.5 7 17l2.5 2.5a1.4 1.4 0 0 0 2 0L14 17z" />
      <path d="M8.4 6.4 5 3 4 7.2l3.4 3.4" />
    </>
  ),
  chart: (
    <>
      <path d="M4 20.5h16.5" />
      <path d="m5 15.5 4.5-5 3.5 3L18.5 7" />
      <path d="M14.8 7h3.7v3.7" />
    </>
  ),
  trophy: (
    <>
      <path d="M7.5 4h9v5.5a4.5 4.5 0 0 1-9 0z" />
      <path d="M7.5 5.5H4a3.5 3.5 0 0 0 3.6 4.5M16.5 5.5H20a3.5 3.5 0 0 1-3.6 4.5" />
      <path d="M12 14v3M8.5 20.5h7M12 17l-1 3.5h2z" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M5 20.2c.9-3.4 3.7-5.2 7-5.2s6.1 1.8 7 5.2" />
    </>
  ),
  coin: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M15.2 9.2c-.6-1-1.7-1.5-3.2-1.5-1.9 0-3.2 1-3.2 2.4 0 3.3 6.6 1.7 6.6 4.1 0 1.4-1.5 2.3-3.4 2.3-1.6 0-2.9-.6-3.5-1.7M12 5.8v12.4" />
    </>
  ),
  bolt: <path d="M13 2.8 4.8 13.5h5.4L9.4 21.2l8.4-10.9h-5.5z" />,
  refresh: (
    <>
      <path d="M20 12a8 8 0 1 1-2.3-5.6" />
      <path d="M20.2 3.8v4h-4" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3.2 5 5.8v5.4c0 4.6 3 7.7 7 9.3 4-1.6 7-4.7 7-9.3V5.8z" />
      <path d="m9 11.6 2.2 2.2 3.8-4" />
    </>
  ),
  chevron: <path d="m9.5 5.5 6.5 6.5-6.5 6.5" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  bitcoin: (
    <>
      <circle cx="12" cy="12" r="8.8" />
      <path d="M9.2 7.2h3.6a2.3 2.3 0 0 1 0 4.6H9.2zM9.2 11.8h4a2.4 2.4 0 0 1 0 4.8H9.2zM10.4 5.6v13M13.4 5.6v2.2M13.4 16.2v2.2" />
    </>
  ),
  layers: (
    <>
      <path d="m12 3.5 9 4.7-9 4.7-9-4.7z" />
      <path d="m4.5 12.8 7.5 3.9 7.5-3.9M4.5 16.8l7.5 3.9 7.5-3.9" />
    </>
  ),
  target: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="4.8" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
    </>
  ),
  wallet: (
    <>
      <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5h11A2.5 2.5 0 0 1 20 7.5v9a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z" />
      <path d="M4 9.5h16M16.8 14.8h.4" />
    </>
  ),
  signal: (
    <>
      <path d="M4 19.5v-5M9 19.5v-9M14 19.5V7M19 19.5V4" />
    </>
  ),
  check: <path d="m4.5 12.5 5 5 10-11" />,
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
      <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
    </>
  ),
  medal: (
    <>
      <circle cx="12" cy="14.5" r="5.5" />
      <path d="m8.8 9.8L6 3.5h4l2 3.6 2-3.6h4l-2.8 6.3" />
    </>
  ),
  flame: (
    <path d="M12 3.5c.8 3-1.2 4.6-2.6 6.2C8 11.3 7.5 12.8 7.5 14.5a4.5 4.5 0 0 0 9 0c0-1.2-.5-2.2-1.1-3.2-.5 1-1.2 1.7-2.1 2.1.3-3.1-.3-6.9-1.3-9.9z" />
  ),
  bell: (
    <>
      <path d="M18 15.5v-4.7a6 6 0 1 0-12 0v4.7L4.6 18.6a.8.8 0 0 0 .7 1.2h13.4a.8.8 0 0 0 .7-1.2z" />
      <path d="M10.2 20.5a2 2 0 0 0 3.6 0" />
    </>
  ),
  sparkle: (
    <>
      <path d="M11 4.5 12.3 9 17 10.5 12.3 12 11 16.5 9.7 12 5 10.5 9.7 9z" />
      <path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" />
    </>
  ),
  candles: (
    <>
      <path d="M7.5 3.5v3M7.5 17.5v3" />
      <rect x="5" y="6.5" width="5" height="11" rx="1" />
      <path d="M16.5 2.5v4M16.5 14.5v4" />
      <rect x="14" y="6.5" width="5" height="8" rx="1" />
    </>
  ),
  gear: (
    <>
      <circle cx="12" cy="12" r="6" />
      <circle cx="12" cy="12" r="2.6" />
      <path d="M12 2.6V6M12 18v3.4M2.6 12H6M18 12h3.4M5.4 5.4l2.4 2.4M16.2 16.2l2.4 2.4M18.6 5.4l-2.4 2.4M7.8 16.2l-2.4 2.4" />
    </>
  ),
  list: (
    <>
      <path d="M9 6.2h10.5M9 12h10.5M9 17.8h10.5" />
      <circle cx="4.6" cy="6.2" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="4.6" cy="12" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="4.6" cy="17.8" r="1.15" fill="currentColor" stroke="none" />
    </>
  ),
};

export function Icon({
  name,
  size = 22,
  className,
  strokeWidth = 1.7,
}: {
  name: IconName;
  size?: number;
  className?: string;
  strokeWidth?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      {ICON_PATHS[name]}
    </svg>
  );
}

// ---------- bottom tab bar icons (full color) ----------
// Kass's preferred tab look, drawn as crisp multi-color SVG artwork
// (not emoji, not monochrome line icons): red-roof house, crossed
// silver swords, white chart card with a red rising line, gold
// trophy, blue profile silhouette. The icons stay in full color on
// BOTH active and inactive tabs; only the label color and the top
// indicator line change with the active tab.

type TabIconName = "home" | "battle" | "trade" | "league" | "profile";

function TabSword() {
  return (
    <>
      <path d="M24 3.5 27.2 11v19h-6.4V11z" fill="url(#tabBlade)" />
      <path d="M24 7v23" stroke="#ffffff" strokeOpacity="0.55" strokeWidth="1.1" />
      <rect x="15.8" y="30" width="16.4" height="3.8" rx="1.9" fill="#d99a16" />
      <rect x="22.3" y="33.8" width="3.4" height="7" fill="#5b4632" />
      <circle cx="24" cy="42.6" r="2.3" fill="#d99a16" />
    </>
  );
}

const TAB_ICON_ART: Record<TabIconName, ReactNode> = {
  home: (
    <>
      <rect x="31.5" y="10" width="5" height="9" fill="#b03a3e" />
      <rect x="12" y="24" width="24" height="17" fill="#f5e6c4" />
      <path d="M5 26 24 8l19 18z" fill="#e5484d" />
      <path d="M5 26 24 8l19 18h-5.2L24 13.4 10.2 26z" fill="#c93338" opacity="0.55" />
      <rect x="14.6" y="28.5" width="5" height="5" rx="0.8" fill="#79c4e8" />
      <rect x="28.4" y="28.5" width="5" height="5" rx="0.8" fill="#79c4e8" />
      <path d="M21 41v-8.6a3 3 0 0 1 6 0V41z" fill="#9c6b30" />
      <circle cx="9.5" cy="40.5" r="4.2" fill="#43b04c" />
      <circle cx="38.5" cy="40.5" r="4.2" fill="#43b04c" />
      <rect x="5" y="41" width="38" height="3.6" rx="1.8" fill="#35963f" />
    </>
  ),
  battle: (
    <>
      <defs>
        <linearGradient id="tabBlade" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#eef2f6" />
          <stop offset="0.5" stopColor="#aeb9c4" />
          <stop offset="1" stopColor="#7e8b99" />
        </linearGradient>
      </defs>
      <g transform="rotate(40 24 24)">
        <TabSword />
      </g>
      <g transform="rotate(-40 24 24)">
        <TabSword />
      </g>
    </>
  ),
  trade: (
    <>
      <rect x="6" y="8" width="36" height="32" rx="3" fill="#f7f9fb" stroke="#c3ccd4" strokeWidth="1.2" />
      <path d="M15 8v32M24 8v32M33 8v32M6 16h36M6 24h36M6 32h36" stroke="#dde4ea" strokeWidth="1" />
      <path d="M10.5 32.5 18.5 24l6 3.2L36 14.5" fill="none" stroke="#e5322d" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M30.8 13.2 37.2 12.2 36.2 18.6z" fill="#e5322d" />
      <circle cx="10.5" cy="32.5" r="2.1" fill="#e5322d" />
    </>
  ),
  league: (
    <>
      <defs>
        <linearGradient id="tabGold" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffd94d" />
          <stop offset="0.55" stopColor="#f0b41c" />
          <stop offset="1" stopColor="#cf8a0e" />
        </linearGradient>
      </defs>
      <path d="M13 10.5H8.6v2.8a6.4 6.4 0 0 0 6.9 6.1" fill="none" stroke="#e3a812" strokeWidth="3.2" strokeLinecap="round" />
      <path d="M35 10.5h4.4v2.8a6.4 6.4 0 0 1-6.9 6.1" fill="none" stroke="#e3a812" strokeWidth="3.2" strokeLinecap="round" />
      <path d="M13 7h22v7.2a11 11 0 0 1-22 0z" fill="url(#tabGold)" />
      <rect x="12" y="5.4" width="24" height="3" rx="1.5" fill="#ffdf6b" />
      <path d="M24 11.6l1.6 3.3 3.6.4-2.7 2.4.8 3.5L24 19.3l-3.3 1.9.8-3.5-2.7-2.4 3.6-.4z" fill="#fff2b0" />
      <rect x="22.4" y="25" width="3.2" height="5.4" fill="#d99a16" />
      <rect x="15" y="30.4" width="18" height="3.6" rx="1" fill="#b97e10" />
      <rect x="13" y="34.6" width="22" height="3.4" rx="1.2" fill="#a8740c" />
    </>
  ),
  profile: (
    <>
      <defs>
        <linearGradient id="tabBlue" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#6db3f2" />
          <stop offset="1" stopColor="#2f6fd0" />
        </linearGradient>
      </defs>
      <circle cx="24" cy="16" r="8.2" fill="url(#tabBlue)" />
      <path d="M8.5 43c0-9.6 7-15.2 15.5-15.2S39.5 33.4 39.5 43z" fill="url(#tabBlue)" />
    </>
  ),
};

export function TabIcon({ name, size = 27 }: { name: TabIconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden>
      {TAB_ICON_ART[name]}
    </svg>
  );
}

// Circular monogram avatar — the product's avatar treatment for the
// player and bot rivals (initials, tinted disc, hairline ring).
const AVATAR_COLORS: Record<string, string> = {
  K: "#c6f135",
  NV: "#00e5c7",
  BT: "#ff5252",
  KK: "#7c5cff",
  SE: "#38bdf8",
  PP: "#f472b6",
  HQ: "#ffc93c",
  BOT: "#94a3b8",
};

function AvatarDisc({
  initials,
  size = 44,
  accent = false,
  gold = false,
  fontSize = 13,
}: {
  initials: string;
  size?: number;
  accent?: boolean;
  gold?: boolean;
  fontSize?: number;
}) {
  const ring = gold
    ? "var(--gold)"
    : AVATAR_COLORS[initials] ?? "var(--teal)";
  const inner = size - 6;
  return (
    <span
      aria-hidden
      className="grid shrink-0 place-items-center rounded-full"
      style={{
        width: size,
        height: size,
        background: `conic-gradient(from 210deg, ${ring}, ${ring}88, ${ring})`,
        boxShadow: gold
          ? "0 0 18px rgba(255,201,60,0.45)"
          : `0 0 12px ${ring}44`,
      }}
    >
      <span
        className="font-display grid place-items-center rounded-full font-black"
        style={{
          width: inner,
          height: inner,
          fontSize,
          background: accent
            ? "linear-gradient(150deg,#d9ff5c,#9ecf1e)"
            : "linear-gradient(150deg,#232c40,#11151f)",
          color: accent ? "#0a0f00" : "#ffffff",
        }}
      >
        {initials}
      </span>
    </span>
  );
}

// ---------- arena rivals (bot opponents) ----------
// The rival cards are the game's published bot league: fixed league
// personas with a card MMR and win rate, labeled as bots everywhere.
// The player's own numbers always come from stored state, never here.

const RIVALS: Array<{ name: string; initials: string; style: string; mmr: number; winRate: number; tagline: string }> = [
  { name: "Nova", initials: "NV", style: "Momentum chaser", mmr: 1240, winRate: 58, tagline: "Buys BTC breakouts, never looks back." },
  { name: "BearTrap", initials: "BT", style: "Contrarian", mmr: 1185, winRate: 54, tagline: "Fades the crowd on every pump." },
  { name: "KasKing", initials: "KK", style: "BTC range trader", mmr: 1090, winRate: 51, tagline: "Farms the BTC range, session after session." },
  { name: "SteadyEddie", initials: "SE", style: "Low-risk grinder", mmr: 1035, winRate: 49, tagline: "Small wins, tiny drawdowns." },
  { name: "PixelPete", initials: "PP", style: "Chart-pattern sniper", mmr: 960, winRate: 44, tagline: "Sees triangles in his sleep." },
  { name: "HodlQueen", initials: "HQ", style: "Diamond hands", mmr: 905, winRate: 42, tagline: "Never sold. Ever. That's the strategy." },
];

// The trophy shelf's tiers, in order — each trophy is earned at a
// duel-win count from the player's real record. The badge sheet's
// "next tier" reads the next entry up this ladder.
type Trophy = { label: string; need: number; desc: string };

const TROPHIES: Trophy[] = [
  { label: "First Cup", need: 1, desc: "The first trophy on the shelf — proof you can close out a duel and take a pot." },
  { label: "Triple Crown", need: 3, desc: "Three duel wins. The shelf starts to look like a career, not a lucky night." },
  { label: "High Five", need: 5, desc: "Five duel wins — a winning record the whole league can see." },
  { label: "Perfect Ten", need: 10, desc: "Ten duel wins. The top of the shelf, and the mark of a league regular." },
];

function TrophyShelf({ wins, badges, onOpenBadge, onOpenTrophy }: {
  wins: number;
  badges: Badge[];
  onOpenBadge: (b: Badge) => void;
  onOpenTrophy: (t: Trophy) => void;
}) {
  return (
    <section className="mt-5">
      <SectionTitle right="earned from your record only · tap any piece for details">Trophy shelf & badges</SectionTitle>
      <div className="grid grid-cols-4 gap-2">
        {TROPHIES.map((t) => {
          const earned = wins >= t.need;
          return (
            <button
              key={t.label}
              type="button"
              onClick={() => onOpenTrophy(t)}
              className={`${cardCls} px-2 py-3 text-center`}
              style={earned ? { borderColor: "var(--gold-deep)" } : undefined}
              aria-label={`${earned ? `Trophy earned: ${t.label}` : `Trophy locked: ${t.label} — win ${t.need} duel${t.need > 1 ? "s" : ""}`}. Opens the trophy details.`}
            >
              <span className="flex justify-center" style={{ color: earned ? "var(--gold)" : "var(--faint)" }}>
                <Icon name="trophy" size={26} strokeWidth={earned ? 2 : 1.5} />
              </span>
              <p className="font-display mt-1.5 text-[11px] leading-tight font-extrabold">{t.label}</p>
              <p className="mono mt-0.5 text-[10px] text-[var(--dim)]">
                {earned ? "on the shelf" : `${t.need} win${t.need > 1 ? "s" : ""} to earn`}
              </p>
            </button>
          );
        })}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2">
        {badges.map((b) => (
          <button
            key={b.name}
            type="button"
            onClick={() => onOpenBadge(b)}
            className={`${cardCls} flex items-center gap-2.5 px-3 py-2.5 text-left`}
            aria-label={`${b.earned ? `Badge earned: ${b.name}` : `Badge locked: ${b.name} — ${b.req}`}. Opens the badge details.`}
          >
            <span style={{ color: b.earned ? "var(--gold)" : "var(--faint)" }}>
              <Icon name={b.earned ? "medal" : "lock"} size={20} />
            </span>
            <div className="min-w-0">
              <p className="font-display break-words text-[13px] font-extrabold">{b.name}</p>
              <p className="break-words text-[11px] text-[var(--dim)]">
                {b.earned ? "Earned" : b.req}
              </p>
            </div>
          </button>
        ))}
      </div>
      <p className="mono mt-2 text-xs text-[var(--dim)]">
        Nothing here is decorative: every trophy and badge lights up only when your stored record earns it.
      </p>
    </section>
  );
}

// Activity feed: the wallet ledger, your trades, and duel results,
// merged and ordered by their real timestamps. Nothing is invented —
// an empty record shows an honest empty feed.
function ActivityFeed({ data }: { data: State }) {
  type Item = { key: string; at: number; icon: IconName; color: string; text: string; meta: string };
  const items: Item[] = [];
  for (const t of data.walletTxns) {
    items.push({
      key: `txn-${t.id}`,
      at: new Date(t.created_at).getTime(),
      icon: "coin",
      color: t.amount > 0 ? "var(--gain)" : t.amount < 0 ? "var(--loss)" : "var(--dim)",
      text: t.label,
      meta: t.amount === 0 ? "bot side · ledger" : `${t.amount >= 0 ? "+" : ""}${t.amount} coins · ${fmtDate(t.created_at)}`,
    });
  }
  for (const t of data.trades) {
    items.push({
      key: `trade-${t.id}`,
      at: new Date(t.created_at).getTime(),
      icon: "chart",
      color: t.side === "buy" ? "var(--gain)" : "var(--loss)",
      text: `${t.side.toUpperCase()} ${fmtQty(t.qty)} ${t.symbol.toUpperCase() === "BTC" ? "BTC/USD" : t.symbol} @ $${fmtPrice(t.price)}${t.note ? ` — ${t.note}` : ""}`,
      meta: `paper trade · ${fmtDate(t.created_at)}`,
    });
  }
  for (const d of data.duels) {
    if (d.status === "completed" && d.completed_at) {
      items.push({
        key: `duel-${d.id}`,
        at: new Date(d.completed_at).getTime(),
        icon: "trophy",
        color: d.winner === "you" ? "var(--gold)" : "var(--red)",
        text:
          d.winner === "you"
            ? `Victory over ${d.opponent} — you took the ${d.wager + d.opponent_escrow}-coin pot`
            : `${d.opponent} took the pot in your ${d.duration_label} duel`,
        meta: `final score ${d.your_score ?? "—"} – ${d.opp_score ?? "—"} · ${fmtDate(d.completed_at)}`,
      });
    } else if (d.status === "void" && d.completed_at) {
      items.push({
        key: `duel-${d.id}`,
        at: new Date(d.completed_at).getTime(),
        icon: "shield",
        color: "var(--dim)",
        text: `Duel vs ${d.opponent} voided — wager refunded`,
        meta: fmtDate(d.completed_at),
      });
    }
  }
  items.sort((a, b) => b.at - a.at);
  const top = items.slice(0, 8);
  return (
    <section className="mt-5">
      <SectionTitle right="straight from your record">Activity</SectionTitle>
      {top.length === 0 ? (
        <p className={`${cardCls} p-4 text-sm text-[var(--dim)]`}>
          Quiet arena so far. Your first trade, duel, or coin movement lands here the moment it happens.
        </p>
      ) : (
        <div className={`overflow-hidden ${cardCls}`} style={{ borderRadius: "var(--radius)" }}>
          {top.map((it, i) => (
            <div
              key={it.key}
              className={`flex items-center gap-3 bg-[var(--surface)] px-4 py-3 ${i > 0 ? "border-t border-[var(--border)]" : ""}`}
            >
              <span
                className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface2)]"
                style={{ color: it.color, boxShadow: "inset 0 0 0 1px var(--border)" }}
                aria-hidden
              >
                <Icon name={it.icon} size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-semibold">{it.text}</p>
                <p className="mono break-words text-[11px] text-[var(--dim)]">{it.meta}</p>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ---------- real BTC chart (Coinbase candles) ----------

type Candle = { t: number; open: number; high: number; low: number; close: number; volume: number };
type CandleRange = "24H" | "7D" | "1M";

// One-shot BTC/USD price alerts (Trade chart). A stored row is an
// active alert; the server deletes the row when it fires or when the
// player deletes it, so what this type describes is always live.
type PriceAlert = ApiResponse<typeof api, "getPriceAlerts">["alerts"][number];

// A crossing is a move from strictly one side of the level to at-or-
// past it between two consecutive live Coinbase spot reads. A price
// already sitting past the level never counts — the move has to
// actually cross, which is what keeps a fresh alert from firing the
// moment it's set.
function crossedLevel(
  prev: number,
  now: number,
  alert: { level: number; direction: "up" | "down" },
): boolean {
  return alert.direction === "up"
    ? prev < alert.level && now >= alert.level
    : prev > alert.level && now <= alert.level;
}

// One-shot BTC/USD indicator alerts (Trade chart). Same storage
// rule as price alerts: a stored row is an active alert; the server
// deletes the row when it fires or when the player deletes it. The
// row carries the indicator settings BOUND at set time, and the
// watcher below evaluates ONLY those settings — never the player's
// current chart settings — against the real Coinbase hourly
// candles, with the same rsiSeries / macdSeries / emaSeries math
// the chart draws.
type IndicatorAlert = ApiResponse<typeof api, "getIndicatorAlerts">["alerts"][number];
type IndicatorAlertKind = IndicatorAlert["kind"];

// The full event phrase for an indicator alert, always naming the
// bound settings — the binding is the point of the feature.
function indicatorAlertLabel(a: IndicatorAlert): string {
  switch (a.kind) {
    case "rsi_cross_30":
      return `RSI(${a.rsi_period}) crossing 30`;
    case "rsi_cross_70":
      return `RSI(${a.rsi_period}) crossing 70`;
    case "macd_cross":
      return `MACD(${a.macd_fast}, ${a.macd_slow}, ${a.macd_signal}) crossing its signal line`;
    case "ema_cross":
      return `EMA(${a.ema_fast}) crossing EMA(${a.ema_slow})`;
  }
}

// The value an indicator alert watches, computed from the real
// candle closes with the alert's BOUND settings: the RSI reading
// itself for the RSI kinds; for the two line-cross kinds, the
// signed gap between the lines (positive = fast line above), whose
// sign change IS the cross.
function indicatorAlertValue(closes: number[], a: IndicatorAlert): number | null {
  if (a.kind === "rsi_cross_30" || a.kind === "rsi_cross_70") {
    return a.rsi_period != null ? lastNum(rsiSeries(closes, a.rsi_period)) : null;
  }
  if (a.kind === "macd_cross") {
    if (a.macd_fast == null || a.macd_slow == null || a.macd_signal == null) return null;
    const m = macdSeries(closes, a.macd_fast, a.macd_slow, a.macd_signal);
    for (let i = closes.length - 1; i >= 0; i--) {
      if (m.macd[i] != null && m.signal[i] != null) return m.macd[i]! - m.signal[i]!;
    }
    return null;
  }
  if (a.ema_fast == null || a.ema_slow == null) return null;
  const fast = emaSeries(closes, a.ema_fast);
  const slow = emaSeries(closes, a.ema_slow);
  for (let i = closes.length - 1; i >= 0; i--) {
    if (fast[i] != null && slow[i] != null) return fast[i]! - slow[i]!;
  }
  return null;
}

// Did the watched value cross the alert's line between the previous
// observed value and the current one? Same baseline discipline as
// crossedLevel: a value already sitting past the line never counts
// — the move has to actually cross, which is what keeps a fresh
// alert from firing the moment it's set.
function indicatorCrossed(
  prev: number,
  now: number,
  a: IndicatorAlert,
): "up" | "down" | null {
  if (a.kind === "rsi_cross_30" || a.kind === "rsi_cross_70") {
    const level = a.kind === "rsi_cross_30" ? 30 : 70;
    if (prev < level && now >= level) return "up";
    if (prev > level && now <= level) return "down";
    return null;
  }
  // Line crosses watch the signed gap: crossing zero IS the event.
  if (prev < 0 && now >= 0) return "up";
  if (prev > 0 && now <= 0) return "down";
  return null;
}

// One-shot BTC/USD limit orders (Trade chart). Same storage rule as
// alerts: a stored row is an active order; the server deletes the
// row when it fills, when the player deletes it, or when a fill-time
// check cancels it — so what this type describes is always live.
type LimitOrder = ApiResponse<typeof api, "getLimitOrders">["orders"][number];

// The active OCO bracket on the open BTC position (Trade chart), or
// null. Same storage rule as orders: a stored row is an active
// bracket; the server deletes the row when either leg fills (the
// other leg cancels in the same step) or when the player cancels.
type Bracket = NonNullable<ApiResponse<typeof api, "getBracket">["bracket"]>;

// A limit order touches when the live price crosses INTO its level
// between two consecutive live spot reads: a buy fills on a cross
// down to at-or-below the level, a sell on a cross up to at-or-above
// it. Same baseline rule as alerts — a price already sitting past
// the level never counts, the move has to actually cross.
function touchedLevel(
  prev: number,
  now: number,
  order: { level: number; side: "buy" | "sell" },
): boolean {
  return crossedLevel(prev, now, {
    level: order.level,
    direction: order.side === "buy" ? "down" : "up",
  });
}

function useCandles(range: CandleRange, limit?: number) {
  return useQuery({
    queryKey: ["candles", range, limit ?? 0],
    queryFn: () =>
      api.getBtcCandles(limit != null ? { range, limit } : { range }),
    staleTime: 60_000,
  });
}

// ---------- indicator settings (persisted server-side on the
// player card via updateIndicatorSettings; getState returns them) --
type IndicatorSettings = NonNullable<State["profile"]>["indicator_settings"];
type IndicatorSection = "ema" | "rsi" | "macd" | "bb" | "stoch";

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

// Labels ALWAYS carry the live settings — never a bare "RSI".
const fmtStdDev = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const emaLabel = (s: IndicatorSettings) => `EMA(${s.emaPeriod})`;
const rsiLabel = (s: IndicatorSettings) => `RSI(${s.rsiPeriod})`;
const macdLabel = (s: IndicatorSettings) =>
  `MACD(${s.macdFast}, ${s.macdSlow}, ${s.macdSignal})`;
const bbLabel = (s: IndicatorSettings) =>
  `BB(${s.bbPeriod}, ${fmtStdDev(s.bbStdDev)})`;
const stochLabel = (s: IndicatorSettings) =>
  `Stoch(${s.stochKPeriod}, ${s.stochDPeriod})`;

function BtcSparkline() {
  const q = useCandles("24H");
  const candles: Candle[] = q.data?.ok ? q.data.candles : [];
  // Chart scrubbing (60fps pattern): press / drag across the sparkline
  // and a crosshair snaps to the nearest candle; the readout chip is
  // clamped inside the chart at both edges; release restores live.
  const [scrubIdx, setScrubIdx] = useState<number | null>(null);
  const scrubbingRef = useRef(false);

  if (candles.length < 2) {
    return q.isPending ? (
      <div className="mt-4" role="status" aria-label="Loading live BTC chart">
        <div className="skeleton h-[74px] rounded-2xl" />
      </div>
    ) : (
      <p className="mono mt-4 text-[11px] text-[var(--dim)]">
        Live chart unavailable right now — your stored price still stands.
      </p>
    );
  }
  const closes = candles.map((c) => c.close);
  const min = Math.min(...closes);
  const max = Math.max(...closes);
  const yOf = (v: number) => 30 - ((v - min) / Math.max(max - min, 1)) * 26;
  const pts = closes
    .map((v, i) => `${(i / (closes.length - 1)) * 100},${yOf(v)}`)
    .join(" ");
  const up = closes[closes.length - 1]! >= closes[0]!;
  const scrubCandle = scrubIdx != null ? candles[scrubIdx] : undefined;
  const headPrice = scrubCandle ? scrubCandle.close : closes[closes.length - 1]!;

  const idxFromEvent = (e: ReactPointerEvent<HTMLDivElement>): number => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = clamp((e.clientX - rect.left) / Math.max(rect.width, 1), 0, 1);
    return Math.round(ratio * (candles.length - 1));
  };

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="mono min-w-0 text-[11px] font-bold tracking-widest text-[var(--dim)] uppercase">
          {scrubCandle ? `BTC/USD · ${fmtDetroitTime(scrubCandle.t)} ET` : "BTC/USD · 24H · Coinbase"}
        </p>
        <p className="mono shrink-0 text-sm font-bold whitespace-nowrap" style={{ color: up ? "var(--accent)" : "var(--red)" }}>
          ${fmtPrice(headPrice)}
        </p>
      </div>
      <div
        className="relative mt-1.5 touch-pan-y select-none"
        role="img"
        aria-label={`BTC/USD 24 hour line chart, last price ${fmtPrice(closes[closes.length - 1]!)} dollars. Press and drag to scrub the chart.`}
        onPointerDown={(e) => {
          scrubbingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          setScrubIdx(idxFromEvent(e));
        }}
        onPointerMove={(e) => {
          if (scrubbingRef.current) setScrubIdx(idxFromEvent(e));
        }}
        onPointerUp={() => {
          scrubbingRef.current = false;
          setScrubIdx(null);
        }}
        onPointerCancel={() => {
          scrubbingRef.current = false;
          setScrubIdx(null);
        }}
      >
        <svg viewBox="0 0 100 34" className="w-full" style={{ height: 56 }} preserveAspectRatio="none" aria-hidden>
          <polyline points={pts} fill="none" stroke={up ? "var(--accent)" : "var(--red)"} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
          {scrubIdx != null ? (
            <g>
              <line x1={(scrubIdx / (closes.length - 1)) * 100} x2={(scrubIdx / (closes.length - 1)) * 100} y1={1} y2={33} stroke="var(--text)" strokeWidth="1" vectorEffect="non-scaling-stroke" opacity="0.65" />
              <circle cx={(scrubIdx / (closes.length - 1)) * 100} cy={yOf(closes[scrubIdx]!)} r="2.6" fill="var(--bg)" stroke={up ? "var(--accent)" : "var(--red)"} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
            </g>
          ) : null}
        </svg>
        {scrubCandle ? (
          <span
            aria-hidden
            className="mono pointer-events-none absolute -top-1 z-10 -translate-x-1/2 rounded-full bg-[var(--text)] px-2.5 py-1 text-[10px] font-bold whitespace-nowrap text-[var(--ink)]"
            style={{
              left: `clamp(74px, ${(scrubIdx! / (closes.length - 1)) * 100}%, calc(100% - 74px))`,
              boxShadow: "var(--shadow-pop)",
            }}
          >
            {fmtDetroitTime(scrubCandle.t)} · ${fmtPrice(scrubCandle.close)}
          </span>
        ) : null}
      </div>
      <p className="mono mt-1 text-[10px] text-[var(--faint)]">Hold &amp; drag the chart to scrub</p>
    </div>
  );
}

// ---------- Home hero: YOUR COINS curve (replaces the BTC sparkline) ----------
// The hero charts the player's own money, not the market: total coins
// over the last 24H, rebuilt from the player's real record only.
// Free coins step at wallet-ledger events (starter grant, duel
// escrows/payouts, coin buys/sells); BTC quantity steps at trade
// events; between events the open BTC is marked at each real Coinbase
// candle close — the same candles the Trade chart uses. Before the
// player's first recorded event inside the window the curve simply
// starts at that event — no earlier history is drawn. The final point
// is the hero's live total (free + in-BTC at live spot), exactly.
function CoinSparkline({
  data,
  bankrollCoins,
}: {
  data: State;
  bankrollCoins: number;
}) {
  const q = useCandles("24H");
  const candles: Candle[] = q.data?.ok ? q.data.candles : [];
  const [scrubIdx, setScrubIdx] = useState<number | null>(null);
  const scrubbingRef = useRef(false);

  const btcPosition = data.positions.find(
    (p) => p.symbol.toUpperCase() === "BTC",
  );
  const qtyNow = btcPosition ? btcPosition.qty : 0;
  const freeNow = data.wallet.balance;

  const txnEvents = data.walletTxns
    .filter((t) => t.amount !== 0)
    .map((t) => ({ ms: new Date(t.created_at).getTime(), amount: t.amount }));
  const tradeEvents = data.trades
    .filter((t) => t.symbol.toUpperCase() === "BTC")
    .map((t) => ({
      ms: new Date(t.created_at).getTime(),
      dq: t.side === "buy" ? t.qty : -t.qty,
    }));
  const hasActivity =
    tradeEvents.length > 0 ||
    data.walletTxns.some((t) => t.amount !== 0 && t.type !== "starter_grant");

  // Balance / holdings at time x, walked backwards from the live state:
  // subtract every recorded step that happened after x.
  const freeAt = (xMs: number) =>
    freeNow - txnEvents.reduce((s, e) => (e.ms > xMs ? s + e.amount : s), 0);
  const qtyAt = (xMs: number) =>
    Math.max(
      0,
      qtyNow - tradeEvents.reduce((s, e) => (e.ms > xMs ? s + e.dq : s), 0),
    );

  type CoinPoint = { t: number; total: number };
  let points: CoinPoint[] = [];
  if (candles.length >= 2) {
    // One point per candle, valued at that candle's close (end of its
    // hour bucket): ledger/trade steps at their recorded times, open
    // BTC marked at the close.
    const raw: CoinPoint[] = candles.map((c) => {
      const xMs = (c.t + 3600) * 1000 - 1;
      return { t: c.t, total: freeAt(xMs) + qtyAt(xMs) * c.close };
    });
    const allMs = [
      ...txnEvents.map((e) => e.ms),
      ...tradeEvents.map((e) => e.ms),
    ];
    const firstEver = allMs.length ? Math.min(...allMs) : null;
    const windowStartMs = candles[0]!.t * 1000;
    if (firstEver != null && firstEver > windowStartMs) {
      const kept = raw.filter(
        (p) => (p.t + 3600) * 1000 - 1 >= firstEver,
      );
      const bucket =
        candles.find(
          (c) => firstEver >= c.t * 1000 && firstEver < (c.t + 3600) * 1000,
        ) ?? candles[candles.length - 1]!;
      points = [
        {
          t: Math.floor(firstEver / 1000),
          total: freeAt(firstEver) + qtyAt(firstEver) * bucket.close,
        },
        ...kept,
      ];
    } else {
      points = raw;
    }
    // Final point = the hero's live total, exactly.
    if (points.length > 0) {
      const lastPt = points[points.length - 1]!;
      points[points.length - 1] = { t: lastPt.t, total: bankrollCoins };
    }
  }

  // A player with no activity yet holds a flat line at their total —
  // true at every hour of the window, so it needs no market data.
  if (points.length < 2 && !hasActivity && qtyNow === 0) {
    const nowSec = Math.floor(Date.now() / 1000);
    points = Array.from({ length: 24 }, (_, i) => ({
      t: nowSec - (23 - i) * 3600,
      total: bankrollCoins,
    }));
  }

  if (points.length < 2) {
    return q.isPending ? (
      <div className="mt-4" role="status" aria-label="Loading your coin history">
        <div className="skeleton h-[74px] rounded-2xl" />
      </div>
    ) : (
      <p className="mono mt-4 text-[11px] text-[var(--dim)]">
        Coin history unavailable right now — your total above is current.
      </p>
    );
  }

  const totals = points.map((p) => p.total);
  const min = Math.min(...totals);
  const max = Math.max(...totals);
  const span = max - min;
  const yOf = (v: number) =>
    span === 0 ? 17 : 30 - ((v - min) / span) * 26;
  const pts = totals
    .map((v, i) => `${(i / (totals.length - 1)) * 100},${yOf(v)}`)
    .join(" ");
  const firstTotal = totals[0]!;
  const lastTotal = totals[totals.length - 1]!;
  const change = lastTotal - firstTotal;
  const pct = firstTotal > 0 ? (change / firstTotal) * 100 : null;
  const changeText = `${change > 0 ? "+" : change < 0 ? "−" : ""}${Math.abs(Math.round(change)).toLocaleString()} coins${
    pct != null
      ? ` (${pct > 0 ? "+" : pct < 0 ? "−" : ""}${Math.abs(pct).toFixed(1)}%)`
      : ""
  }`;
  const lineColor = change < 0 ? "var(--red)" : "var(--accent)";
  const scrubPoint = scrubIdx != null ? points[scrubIdx] : undefined;

  const idxFromEvent = (e: ReactPointerEvent<HTMLDivElement>): number => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = clamp((e.clientX - rect.left) / Math.max(rect.width, 1), 0, 1);
    return Math.round(ratio * (points.length - 1));
  };

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="mono min-w-0 text-[11px] font-bold tracking-widest text-[var(--dim)] uppercase">
          {scrubPoint ? `Your coins · ${fmtDetroitTime(scrubPoint.t)} ET` : "Your coins · 24H"}
        </p>
        <p className="mono shrink-0 text-sm font-bold whitespace-nowrap" style={{ color: lineColor }}>
          {scrubPoint
            ? `${Math.round(scrubPoint.total).toLocaleString()} coins`
            : changeText}
        </p>
      </div>
      <div
        className="relative mt-1.5 touch-pan-y select-none"
        role="img"
        aria-label={`Your total coins over the last 24 hours: started at ${Math.round(firstTotal).toLocaleString()} coins, now ${Math.round(lastTotal).toLocaleString()} coins (${changeText}). Press and drag to scrub the chart.`}
        onPointerDown={(e) => {
          scrubbingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          setScrubIdx(idxFromEvent(e));
        }}
        onPointerMove={(e) => {
          if (scrubbingRef.current) setScrubIdx(idxFromEvent(e));
        }}
        onPointerUp={() => {
          scrubbingRef.current = false;
          setScrubIdx(null);
        }}
        onPointerCancel={() => {
          scrubbingRef.current = false;
          setScrubIdx(null);
        }}
      >
        <svg viewBox="0 0 100 34" className="w-full" style={{ height: 56 }} preserveAspectRatio="none" aria-hidden>
          <polyline points={pts} fill="none" stroke={lineColor} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
          {scrubIdx != null && scrubPoint ? (
            <g>
              <line x1={(scrubIdx / (points.length - 1)) * 100} x2={(scrubIdx / (points.length - 1)) * 100} y1={1} y2={33} stroke="var(--text)" strokeWidth="1" vectorEffect="non-scaling-stroke" opacity="0.65" />
              <circle cx={(scrubIdx / (points.length - 1)) * 100} cy={yOf(scrubPoint.total)} r="2.6" fill="var(--bg)" stroke={lineColor} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
            </g>
          ) : null}
        </svg>
        {scrubPoint ? (
          <span
            aria-hidden
            className="mono pointer-events-none absolute -top-1 z-10 -translate-x-1/2 rounded-full bg-[var(--text)] px-2.5 py-1 text-[10px] font-bold whitespace-nowrap text-[var(--ink)]"
            style={{
              left: `clamp(80px, ${(scrubIdx! / (points.length - 1)) * 100}%, calc(100% - 80px))`,
              boxShadow: "var(--shadow-pop)",
            }}
          >
            {fmtDetroitTime(scrubPoint.t)} · {Math.round(scrubPoint.total).toLocaleString()} coins
          </span>
        ) : null}
      </div>
      {hasActivity ? (
        <p className="mono mt-1 text-[10px] text-[var(--faint)]">Hold &amp; drag to scrub your coins</p>
      ) : (
        <p className="mono mt-1 text-[10px] text-[var(--faint)]">Your coin history builds as you play.</p>
      )}
    </div>
  );
}

type ChartType = "candles" | "line" | "heikin";

function heikinAshi(src: Candle[]): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const close = (c.open + c.high + c.low + c.close) / 4;
    const prev = out[i - 1];
    const open = prev ? (prev.open + prev.close) / 2 : (c.open + c.close) / 2;
    out.push({
      t: c.t,
      open,
      close,
      high: Math.max(c.high, open, close),
      low: Math.min(c.low, open, close),
      volume: c.volume,
    });
  }
  return out;
}

function emaSeries(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = values.map(() => null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((s, v) => s + v, 0) / period;
  out[period - 1] = ema;
  for (let i = period; i < values.length; i++) {
    ema = values[i]! * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function rsiSeries(closes: number[], period = 14): Array<number | null> {
  const out: Array<number | null> = closes.map(() => null);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d >= 0) gain += d; else loss -= d;
  }
  gain /= period;
  loss /= period;
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

function macdSeries(closes: number[], fastP = 12, slowP = 26, signalP = 9) {
  const fast = emaSeries(closes, fastP);
  const slow = emaSeries(closes, slowP);
  const macd: Array<number | null> = closes.map((_, i) =>
    fast[i] != null && slow[i] != null ? fast[i]! - slow[i]! : null,
  );
  const macdVals = macd.filter((v): v is number => v != null);
  const sigVals = emaSeries(macdVals, signalP);
  const signal: Array<number | null> = closes.map(() => null);
  let j = 0;
  for (let i = 0; i < macd.length; i++) {
    if (macd[i] != null) {
      signal[i] = sigVals[j] ?? null;
      j++;
    }
  }
  const hist: Array<number | null> = closes.map((_, i) =>
    macd[i] != null && signal[i] != null ? macd[i]! - signal[i]! : null,
  );
  return { macd, signal, hist };
}

function lastNum(a: Array<number | null>): number | null {
  for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return a[i]!;
  return null;
}

// Bollinger Bands from the real closes: middle = SMA(period), bands
// at ± mult × population standard deviation of the same window.
function bollingerSeries(closes: number[], period: number, mult: number) {
  const upper: Array<number | null> = closes.map(() => null);
  const mid: Array<number | null> = closes.map(() => null);
  const lower: Array<number | null> = closes.map(() => null);
  for (let i = period - 1; i < closes.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j]!;
    const mean = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) sq += (closes[j]! - mean) ** 2;
    const sd = Math.sqrt(sq / period);
    mid[i] = mean;
    upper[i] = mean + mult * sd;
    lower[i] = mean - mult * sd;
  }
  return { upper, mid, lower };
}

// Stochastic oscillator from the real candles: %K = where the close
// sits inside the last kPeriod candles' high–low range (0–100);
// %D = simple moving average of %K over dPeriod.
function stochasticSeries(cs: Candle[], kPeriod: number, dPeriod: number) {
  const k: Array<number | null> = cs.map(() => null);
  for (let i = kPeriod - 1; i < cs.length; i++) {
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - kPeriod + 1; j <= i; j++) {
      hh = Math.max(hh, cs[j]!.high);
      ll = Math.min(ll, cs[j]!.low);
    }
    k[i] = hh === ll ? 50 : ((cs[i]!.close - ll) / (hh - ll)) * 100;
  }
  const d: Array<number | null> = cs.map(() => null);
  for (let i = 0; i < cs.length; i++) {
    if (i < dPeriod - 1) continue;
    let sum = 0;
    let ok = true;
    for (let j = i - dPeriod + 1; j <= i; j++) {
      const v = k[j];
      if (v == null) { ok = false; break; }
      sum += v;
    }
    if (ok) d[i] = sum / dPeriod;
  }
  return { k, d };
}

// ---------- Pattern Radar (Trade chart) ----------
// A live candlestick-pattern scanner over the REAL Coinbase candles
// in the chart's visible window. Nothing is stored: the scan is a
// pure function of the candles the chart is showing, recomputed on
// every render (and the candle query refetches when the sheet
// opens), so the list can never go stale and a pattern is listed
// only when the visible candles genuinely form it. Definitions are
// the standard textbook ones, expressed in real-body vs wick
// proportions, body containment, and multi-candle order:
//   body      = close − open;  range = high − low
//   long body = |body| ≥ 50% of the candle's range
//   doji      = |body| ≤ 10% of the range
//   engulfing = the second body fully contains the first body
//               (at least one side strictly)
//   harami    = the second, smaller body sits fully inside a prior
//               long body
//   hammer / shooting star = one wick ≥ 2× the body, the other
//               wick ≤ 10% of the range, against the prior 5-candle
//               trend (net close change strictly before the pattern)
//   morning / evening star = long first candle, small star body
//               (≤ 30% of the first body) held at/past the first
//               close, third candle closing back past the first
//               body's midpoint, against the prior trend
//   three soldiers / crows = three long bodies in a row, each
//               opening inside the prior body and closing further
//               the same way, extreme wick ≤ 30% of the range
// The still-forming final candle is never scanned (its shape is
// not final), so every hit ends on a closed candle.
type PatternBias = "bullish" | "bearish" | "neutral";
type PatternHit = {
  kind: string;
  name: string;
  bias: PatternBias;
  tier: 1 | 2 | 3; // 3 = three-candle, 2 = two-candle, 1 = single-candle
  sub: number; // strength order inside the tier (lower = stronger)
  start: number; // index of the first pattern candle in the scanned window
  end: number; // index of the last pattern candle in the scanned window
  explainer: string;
};

function scanPatterns(cs: Candle[], skipOpenLast: boolean): PatternHit[] {
  const pBody = (c: Candle) => c.close - c.open;
  const pBodyAbs = (c: Candle) => Math.abs(pBody(c));
  const pRange = (c: Candle) => c.high - c.low;
  const pUpper = (c: Candle) => c.high - Math.max(c.open, c.close);
  const pLower = (c: Candle) => Math.min(c.open, c.close) - c.low;
  const pBull = (c: Candle) => c.close > c.open;
  const pBear = (c: Candle) => c.close < c.open;
  const pLong = (c: Candle) => pRange(c) > 0 && pBodyAbs(c) >= 0.5 * pRange(c);
  // Net close change across the `look` candles strictly before
  // index i — the trend a reversal pattern fires against. 0 when
  // the window doesn't reach back far enough (no trend, no fire).
  const trendBefore = (i: number, look = 5): number => {
    if (i - look < 0 || i - 1 < 0) return 0;
    return cs[i - 1]!.close - cs[i - look]!.close;
  };
  const hits: PatternHit[] = [];
  const push = (
    kind: string,
    name: string,
    bias: PatternBias,
    tier: 1 | 2 | 3,
    sub: number,
    start: number,
    end: number,
    explainer: string,
  ) => hits.push({ kind, name, bias, tier, sub, start, end, explainer });
  const lastEnd = cs.length - 1 - (skipOpenLast ? 1 : 0);
  for (let i = 0; i <= lastEnd; i++) {
    const c = cs[i]!;
    if (i >= 2) {
      const a = cs[i - 2]!;
      const b = cs[i - 1]!;
      if (
        pBear(a) && pLong(a) && pBodyAbs(b) <= 0.3 * pBodyAbs(a) &&
        Math.max(b.open, b.close) <= a.close &&
        pBull(c) && c.close >= (a.open + a.close) / 2 && trendBefore(i - 2) < 0
      )
        push("morning_star", "Morning Star", "bullish", 3, 0, i - 2, i,
          "Morning star: a long red candle, a small hesitant candle, then a green close back past the first candle's midpoint — a classic bottom reversal.");
      if (
        pBull(a) && pLong(a) && pBodyAbs(b) <= 0.3 * pBodyAbs(a) &&
        Math.min(b.open, b.close) >= a.close &&
        pBear(c) && c.close <= (a.open + a.close) / 2 && trendBefore(i - 2) > 0
      )
        push("evening_star", "Evening Star", "bearish", 3, 0, i - 2, i,
          "Evening star: a long green candle, a small hesitant candle, then a red close back past the first candle's midpoint — a classic top reversal.");
      if (
        pBull(a) && pBull(b) && pBull(c) && pLong(a) && pLong(b) && pLong(c) &&
        b.close > a.close && c.close > b.close &&
        b.open >= a.open && b.open <= a.close &&
        c.open >= b.open && c.open <= b.close &&
        pUpper(a) <= 0.3 * pRange(a) && pUpper(b) <= 0.3 * pRange(b) && pUpper(c) <= 0.3 * pRange(c)
      )
        push("three_white_soldiers", "Three White Soldiers", "bullish", 3, 1, i - 2, i,
          "Three white soldiers: three strong green candles in a row, each opening inside the last body and closing higher — buyers in control.");
      if (
        pBear(a) && pBear(b) && pBear(c) && pLong(a) && pLong(b) && pLong(c) &&
        b.close < a.close && c.close < b.close &&
        b.open <= a.open && b.open >= a.close &&
        c.open <= b.open && c.open >= b.close &&
        pLower(a) <= 0.3 * pRange(a) && pLower(b) <= 0.3 * pRange(b) && pLower(c) <= 0.3 * pRange(c)
      )
        push("three_black_crows", "Three Black Crows", "bearish", 3, 1, i - 2, i,
          "Three black crows: three strong red candles in a row, each opening inside the last body and closing lower — sellers in control.");
    }
    if (i >= 1) {
      const p = cs[i - 1]!;
      if (
        pBear(p) && pBull(c) && c.open <= p.close && c.close >= p.open &&
        (c.open < p.close || c.close > p.open)
      )
        push("bullish_engulfing", "Bullish Engulfing", "bullish", 2, 0, i - 1, i,
          "Bullish engulfing: buyers took control after a down move — often a reversal signal.");
      if (
        pBull(p) && pBear(c) && c.open >= p.close && c.close <= p.open &&
        (c.open > p.close || c.close < p.open)
      )
        push("bearish_engulfing", "Bearish Engulfing", "bearish", 2, 0, i - 1, i,
          "Bearish engulfing: sellers took control after an up move — often a reversal signal.");
      if (
        pBear(p) && pLong(p) && pBull(c) &&
        c.open >= p.close && c.close <= p.open && pBodyAbs(c) < pBodyAbs(p)
      )
        push("bullish_harami", "Bullish Harami", "bullish", 2, 1, i - 1, i,
          "Bullish harami: a small green body held inside the prior long red body — the sell-off stalled.");
      if (
        pBull(p) && pLong(p) && pBear(c) &&
        c.open <= p.close && c.close >= p.open && pBodyAbs(c) < pBodyAbs(p)
      )
        push("bearish_harami", "Bearish Harami", "bearish", 2, 1, i - 1, i,
          "Bearish harami: a small red body held inside the prior long green body — the rally stalled.");
    }
    if (
      pRange(c) > 0 && pBodyAbs(c) > 0 &&
      pLower(c) >= 2 * pBodyAbs(c) && pUpper(c) <= 0.1 * pRange(c) &&
      trendBefore(i) < 0
    )
      push("hammer", "Hammer", "bullish", 1, 0, i, i,
        "Hammer: sellers pushed down after a slide and buyers pushed right back — the long lower wick marks the rejection.");
    if (
      pRange(c) > 0 && pBodyAbs(c) > 0 &&
      pUpper(c) >= 2 * pBodyAbs(c) && pLower(c) <= 0.1 * pRange(c) &&
      trendBefore(i) > 0
    )
      push("shooting_star", "Shooting Star", "bearish", 1, 0, i, i,
        "Shooting star: buyers pushed up after a climb and sellers pushed right back — the long upper wick marks the rejection.");
    if (pRange(c) > 0 && pBodyAbs(c) <= 0.1 * pRange(c))
      push("doji", "Doji", "neutral", 1, 1, i, i,
        "Doji: open and close nearly equal — buyers and sellers fought to a standstill; indecision at this candle.");
  }
  // Strongest first: three-candle signals, then two-candle, then
  // single-candle; inside a tier the stronger family first, then
  // the most recent.
  hits.sort((x, y) => y.tier - x.tier || x.sub - y.sub || y.end - x.end);
  return hits;
}

// Patterns that end on the same candle collapse into one row: the
// strongest is the row, the rest sit behind its "+N" chip.
function groupPatternHits(hits: PatternHit[]): Array<{ end: number; hits: PatternHit[] }> {
  const byEnd = new Map<number, PatternHit[]>();
  for (const h of hits) {
    const list = byEnd.get(h.end);
    if (list) list.push(h);
    else byEnd.set(h.end, [h]);
  }
  return [...byEnd.entries()]
    .map(([end, list]) => ({ end, hits: list }))
    .sort((g1, g2) => {
      const a = g1.hits[0]!;
      const b = g2.hits[0]!;
      return b.tier - a.tier || a.sub - b.sub || b.end - a.end;
    });
}

// ---------- Chart Intelligence — "Read My Chart" (Trade chart) ---
// A pre-trade read computed ENTIRELY from the real Coinbase candles
// in view and the player's LIVE indicator settings — nothing is
// stored, fetched from anywhere else, or invented. Every number
// below is a deterministic function of the candles the chart is
// drawing and the settings the player owns:
//   trend    — the visible window's net move plus price vs the
//              player's EMA and the EMA's own slope: uptrend needs
//              a ≥ +1% window move with price at/above the EMA,
//              downtrend a ≤ −1% move with price at/below it;
//              anything mixed or smaller reads as ranging.
//   levels   — nearest swing support / resistance in the visible
//              window: a swing high/low is a candle whose high/low
//              is the extreme of its 5-candle neighbourhood;
//              resistance is the nearest swing high above price,
//              support the nearest swing low below it, each falling
//              back to the window's high/low when no swing sits on
//              that side.
//   verdict  — a points tally over five real signals: trend ±2,
//              price vs EMA ±1, MACD histogram sign ±1, RSI zone
//              (≥70 −1 / ≤30 +1 — extremes argue against chasing),
//              strongest Pattern Radar pattern (tier-3 ±2, else ±1,
//              doji/neutral 0). ≥ +3 = buy read, ≤ −3 = sell read,
//              between = wait. Confidence counts agreement:
//              45 + 7 per net point for a directional read (max 92),
//              and for a wait read it falls as the tally nears a
//              flip (60 − 5 per net point, min 45) — a wait with
//              signals pulling both ways is stated less sure.
//   flip     — the level whose close-through reverses the call:
//              the support under a buy, the resistance over a sell,
//              both bounds for a wait (nearer first).
// The sheet labels all of this as a computed read that can be
// wrong; opening it changes no coins, positions, or orders.

type ChartRead = {
  trend: "uptrend" | "downtrend" | "ranging";
  trendLine: string;
  windowMovePct: number;
  support: number;
  resistance: number;
  supportDistPct: number;
  resistanceDistPct: number;
  rsi: number | null;
  ema: number | null;
  priceVsEmaPct: number | null;
  macdHist: number | null;
  stochK: number | null;
  pattern: PatternHit | null;
  verdict: "buy" | "sell" | "wait";
  confidence: number;
  score: number;
  reasons: string[];
  flipLine: string;
  lastPrice: number;
};

function computeChartRead(
  visible: Candle[],
  full: Candle[],
  settings: IndicatorSettings,
  hits: PatternHit[],
): ChartRead | null {
  if (visible.length < 6 || full.length < 6) return null;
  const last = visible[visible.length - 1]!;
  const first = visible[0]!;
  const lastPrice = last.close;
  const windowMovePct =
    first.open > 0 ? ((lastPrice - first.open) / first.open) * 100 : 0;
  const closes = full.map((c) => c.close);
  const emaArr = emaSeries(closes, settings.emaPeriod);
  const rsiArr = rsiSeries(closes, settings.rsiPeriod);
  const macd = macdSeries(
    closes,
    settings.macdFast,
    settings.macdSlow,
    settings.macdSignal,
  );
  const stoch = stochasticSeries(full, settings.stochKPeriod, settings.stochDPeriod);
  const ema = lastNum(emaArr);
  const emaPrevIdx = Math.max(0, emaArr.length - 6);
  const emaPrev = emaArr[emaPrevIdx] ?? null;
  const rsi = lastNum(rsiArr);
  const macdHist = lastNum(macd.hist);
  const stochK = lastNum(stoch.k);
  const priceVsEmaPct =
    ema != null && ema > 0 ? ((lastPrice - ema) / ema) * 100 : null;
  const emaRising = ema != null && emaPrev != null ? ema >= emaPrev : null;

  let trend: ChartRead["trend"];
  if (windowMovePct >= 1 && (ema == null || lastPrice >= ema)) trend = "uptrend";
  else if (windowMovePct <= -1 && (ema == null || lastPrice <= ema)) trend = "downtrend";
  else trend = "ranging";
  const trendLine =
    trend === "uptrend"
      ? `Uptrend — BTC gained ${windowMovePct.toFixed(1)}% across the ${visible.length} candles in view${ema != null ? ` and is holding ${priceVsEmaPct != null && priceVsEmaPct >= 0 ? "above" : "near"} your ${emaLabel(settings)}` : ""}.`
      : trend === "downtrend"
        ? `Downtrend — BTC lost ${Math.abs(windowMovePct).toFixed(1)}% across the ${visible.length} candles in view${ema != null ? ` and is trading ${priceVsEmaPct != null && priceVsEmaPct <= 0 ? "below" : "near"} your ${emaLabel(settings)}` : ""}.`
        : `Ranging — BTC moved ${windowMovePct >= 0 ? "+" : "−"}${Math.abs(windowMovePct).toFixed(1)}% across the ${visible.length} candles in view with no clean direction${ema != null ? `, hugging your ${emaLabel(settings)}` : ""}.`;

  // Swing levels from the visible candles (5-candle neighbourhoods).
  const swingHighs: number[] = [];
  const swingLows: number[] = [];
  for (let i = 2; i < visible.length - 2; i++) {
    const c = visible[i]!;
    const win = visible.slice(i - 2, i + 3);
    if (win.every((w) => c.high >= w.high)) swingHighs.push(c.high);
    if (win.every((w) => c.low <= w.low)) swingLows.push(c.low);
  }
  const windowHigh = Math.max(...visible.map((c) => c.high));
  const windowLow = Math.min(...visible.map((c) => c.low));
  const above = swingHighs.filter((h) => h > lastPrice * 1.0005);
  const below = swingLows.filter((l) => l < lastPrice * 0.9995);
  const resistance = above.length > 0 ? Math.min(...above) : windowHigh;
  const support = below.length > 0 ? Math.max(...below) : windowLow;
  const resistanceDistPct = ((resistance - lastPrice) / lastPrice) * 100;
  const supportDistPct = ((lastPrice - support) / lastPrice) * 100;

  const pattern = hits[0] ?? null;
  let score = 0;
  const reasons: string[] = [];
  if (trend === "uptrend") { score += 2; reasons.push("Trend is up (+2)"); }
  else if (trend === "downtrend") { score -= 2; reasons.push("Trend is down (−2)"); }
  else reasons.push("Trend is ranging (0)");
  if (priceVsEmaPct != null) {
    if (lastPrice >= (ema ?? lastPrice)) { score += 1; reasons.push(`Price is above your ${emaLabel(settings)} (+1)`); }
    else { score -= 1; reasons.push(`Price is below your ${emaLabel(settings)} (−1)`); }
  }
  if (emaRising != null) reasons.push(`Your ${emaLabel(settings)} is ${emaRising ? "rising" : "falling"} over the last 5 candles`);
  if (macdHist != null) {
    if (macdHist > 0) { score += 1; reasons.push(`MACD histogram is positive (+1)`); }
    else if (macdHist < 0) { score -= 1; reasons.push(`MACD histogram is negative (−1)`); }
  }
  if (rsi != null) {
    if (rsi >= 70) { score -= 1; reasons.push(`${rsiLabel(settings)} at ${rsi.toFixed(1)} is overbought — chasing here is risky (−1)`); }
    else if (rsi <= 30) { score += 1; reasons.push(`${rsiLabel(settings)} at ${rsi.toFixed(1)} is oversold — sellers look stretched (+1)`); }
    else reasons.push(`${rsiLabel(settings)} at ${rsi.toFixed(1)} is mid-range (0)`);
  }
  if (pattern) {
    const pts = pattern.bias === "neutral" ? 0 : pattern.tier === 3 ? 2 : 1;
    if (pattern.bias === "bullish") { score += pts; reasons.push(`Strongest pattern: ${pattern.name}, bullish (+${pts})`); }
    else if (pattern.bias === "bearish") { score -= pts; reasons.push(`Strongest pattern: ${pattern.name}, bearish (−${pts})`); }
    else reasons.push(`Strongest pattern: ${pattern.name}, neutral (0)`);
  } else {
    reasons.push("No classic pattern in these candles (0)");
  }
  const verdict: ChartRead["verdict"] =
    score >= 3 ? "buy" : score <= -3 ? "sell" : "wait";
  const confidence =
    verdict === "wait"
      ? clamp(60 - Math.abs(score) * 5, 45, 60)
      : clamp(45 + Math.abs(score) * 7, 52, 92);
  const flipLine =
    verdict === "buy"
      ? `A close below $${fmtPrice(support)} (support) flips this read to wait.`
      : verdict === "sell"
        ? `A close above $${fmtPrice(resistance)} (resistance) flips this read to wait.`
        : resistanceDistPct <= supportDistPct
          ? `A close above $${fmtPrice(resistance)} (resistance) flips this to a buy read; a close below $${fmtPrice(support)} (support) flips it to sell.`
          : `A close below $${fmtPrice(support)} (support) flips this to a sell read; a close above $${fmtPrice(resistance)} (resistance) flips it to buy.`;
  return {
    trend,
    trendLine,
    windowMovePct,
    support,
    resistance,
    supportDistPct,
    resistanceDistPct,
    rsi,
    ema,
    priceVsEmaPct,
    macdHist,
    stochK,
    pattern,
    verdict,
    confidence,
    score,
    reasons,
    flipLine,
    lastPrice,
  };
}

// Miniature of a pattern's ACTUAL candles, drawn from their real
// OHLC on their own scale — green when the candle closed up, red
// when it closed down, exactly as the chart draws them.
function PatternMini({ candles }: { candles: Candle[] }) {
  if (candles.length === 0) return null;
  const W = 48;
  const H = 40;
  const PAD = 3;
  const min = Math.min(...candles.map((c) => c.low));
  const max = Math.max(...candles.map((c) => c.high));
  const span = max - min || 1;
  const step = (W - PAD * 2) / candles.length;
  const x = (i: number) => PAD + (i + 0.5) * step;
  const y = (v: number) => PAD + (1 - (v - min) / span) * (H - PAD * 2);
  const bw = Math.max(3, step * 0.6);
  const first = candles[0]!;
  const lastC = candles[candles.length - 1]!;
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="h-10 w-12 shrink-0"
      role="img"
      aria-label={`Miniature of the actual ${candles.length === 1 ? "candle" : `${candles.length} candles`}, ${fmtDetroitTime(first.t)} to ${fmtDetroitTime(lastC.t)} ET`}
    >
      {candles.map((c, i) => {
        const up = c.close >= c.open;
        const col = up ? "var(--accent)" : "var(--red)";
        return (
          <g key={c.t}>
            <line x1={x(i)} x2={x(i)} y1={y(c.high)} y2={y(c.low)} stroke={col} strokeWidth={1.1} />
            <rect
              x={x(i) - bw / 2}
              y={y(Math.max(c.open, c.close))}
              width={bw}
              height={Math.max(1.4, Math.abs(y(c.open) - y(c.close)))}
              fill={col}
              rx={0.8}
            />
          </g>
        );
      })}
    </svg>
  );
}

function PatternBiasChip({ bias }: { bias: PatternBias }) {
  return (
    <span
      className="mono rounded-full px-2 py-0.5 text-[9px] font-bold tracking-widest uppercase"
      style={
        bias === "bullish"
          ? { background: "rgba(198,241,53,0.16)", color: "var(--accent)" }
          : bias === "bearish"
            ? { background: "rgba(255,82,82,0.16)", color: "var(--red)" }
            : { background: "rgba(255,201,60,0.16)", color: "var(--gold)" }
      }
    >
      {bias}
    </span>
  );
}

// Market chart with a reserved right gutter: candles/line live ONLY in
// the plot area; the dashed last-price line runs across the plot and
// its price tag sits in the gutter, so the tag can never cover a candle.
function MarketChart({
  candles,
  displayCount,
  chartType,
  settings,
  onScrub,
  alerts,
  onSetAlert,
  limitOrders,
  onSetLimitOrder,
  bracket,
  onSetBracketLeg,
  highlightTs,
  readLevels,
  setupLevels,
  onMoveSetupLine,
}: {
  // Full fetched history (up to 300 real Coinbase candles): the
  // indicators compute over ALL of it so long periods (RSI(100),
  // EMA(200)) have real candles to warm up on; only the last
  // `displayCount` candles are drawn.
  candles: Candle[];
  displayCount: number;
  chartType: ChartType;
  settings: IndicatorSettings;
  onScrub?: (c: Candle | null) => void;
  // Active one-shot price alerts: drawn as gold level lines with a
  // gutter tag. onSetAlert fires when the player picks a direction
  // on the "+ Alert" chip that scrubbing pins to a price level.
  alerts?: PriceAlert[];
  onSetAlert?: (level: number, direction: "up" | "down") => void;
  // Active one-shot limit orders: drawn as lime (buy) / red (sell)
  // level lines with a gutter tag. onSetLimitOrder fires when the
  // player picks a whole-coin amount on the Buy / Sell chips the
  // same scrub pin shows at a price level.
  limitOrders?: LimitOrder[];
  onSetLimitOrder?: (level: number, side: "buy" | "sell", coins: number) => void;
  // The active OCO bracket: drawn as a lime take-profit / red
  // stop-loss dashed level line with a gutter tag. onSetBracketLeg
  // fires when the player pins a level as one bracket leg from the
  // scrub pin ("TP at $X" / "SL at $X"); the parent collects both
  // legs and sets the bracket through the server.
  bracket?: Bracket | null;
  onSetBracketLeg?: (leg: "take_profit" | "stop_loss", level: number) => void;
  // Pattern Radar highlight: the timestamps (epoch seconds) of the
  // selected pattern's candles. Those candle slots get a gold band
  // behind them so the player can see exactly which real candles
  // the radar flagged. Matched by timestamp, so a candle refresh
  // can never shift the highlight onto the wrong candles.
  highlightTs?: number[];
  // Chart Intelligence levels: the read sheet's support /
  // resistance, drawn ONLY while that sheet is open (the parent
  // passes null the moment it closes — same overlay discipline as
  // the Pattern Radar highlight).
  readLevels?: { support: number; resistance: number } | null;
  // Setup of the Day levels copied onto the chart: the entry zone
  // (violet band), stop (red dashed) and target (lime dashed), with
  // gutter tags. Purely drawn state — the lines place no order and
  // move no coins. onMoveSetupLine fires when the player re-pins
  // one of the four lines from the scrub pin menu ("move the
  // lines"); the parent updates the copied levels.
  setupLevels?: ChartSetupLevels | null;
  onMoveSetupLine?: (
    which: "entryLow" | "entryHigh" | "stop" | "target",
    level: number,
  ) => void;
}) {
  // Scrubbing (Robinhood grammar via 60fps): finger tracks 1:1, the
  // crosshair snaps to the nearest candle, and the parent swaps its
  // big price readout in place until release restores the live price.
  const [scrubIdx, setScrubIdx] = useState<number | null>(null);
  const scrubbingRef = useRef(false);
  // Chart pin: releasing a scrub PINS the crosshair to that candle
  // and shows the action chips at the level — "Buy at $X" / "Sell
  // at $X" (limit orders) and "+ Alert at $X" (price alert). Tapping
  // one swaps in its pick right there: a whole-coin amount for an
  // order, a crossing direction for an alert. A fresh press on the
  // chart clears the pin.
  const [pinIdx, setPinIdx] = useState<number | null>(null);
  const [pinMode, setPinMode] = useState<"menu" | "alert" | "buy" | "sell">("menu");
  useEffect(() => {
    setPinIdx(null);
    setPinMode("menu");
  }, [displayCount, chartType]);
  useEffect(() => {
    // scrubIdx indexes the DISPLAY window; the reported candle must
    // come from that same window (display = full.slice(start)), not
    // from the full history array.
    onScrub?.(scrubIdx != null ? (display[scrubIdx] ?? null) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrubIdx]);
  const full = chartType === "heikin" ? heikinAshi(candles) : candles;
  const start = Math.max(0, full.length - displayCount);
  const display = full.slice(start);
  const closes = full.map((c) => c.close);
  const ema = emaSeries(closes, settings.emaPeriod);
  const rsi = rsiSeries(closes, settings.rsiPeriod);
  const macd = macdSeries(closes, settings.macdFast, settings.macdSlow, settings.macdSignal);
  const bb = bollingerSeries(closes, settings.bbPeriod, settings.bbStdDev);
  const stoch = stochasticSeries(full, settings.stochKPeriod, settings.stochDPeriod);
  const emaNow = lastNum(ema);
  const rsiNow = lastNum(rsi);
  const macdNow = lastNum(macd.macd);
  const stochNow = lastNum(stoch.k);
  const bbUpperNow = lastNum(bb.upper);
  const bbLowerNow = lastNum(bb.lower);
  const lastClose = display[display.length - 1]!.close;
  const highlightSet = new Set(highlightTs ?? []);
  const highlightCount = display.filter((c) => highlightSet.has(c.t)).length;

  const W = 360;
  const GUTTER = 62;
  const PLOT = W - GUTTER;
  const H = 190;
  const highs = display.map((c) => c.high);
  const lows = display.map((c) => c.low);
  if (settings.emaOn) ema.forEach((v, i) => { if (v != null && i >= start) { highs.push(v); lows.push(v); } });
  if (settings.bbOn) {
    bb.upper.forEach((v, i) => { if (v != null && i >= start) highs.push(v); });
    bb.lower.forEach((v, i) => { if (v != null && i >= start) lows.push(v); });
  }
  // Alert levels join the scale only when they sit within one chart
  // span of the visible candles — a level set on another range stays
  // in the bell list but never squashes this chart flat.
  const candleMax = Math.max(...highs);
  const candleMin = Math.min(...lows);
  const candleSpan = Math.max(candleMax - candleMin, 1);
  for (const a of alerts ?? []) {
    if (a.level >= candleMin - candleSpan && a.level <= candleMax + candleSpan) {
      highs.push(a.level);
      lows.push(a.level);
    }
  }
  for (const o of limitOrders ?? []) {
    if (o.level >= candleMin - candleSpan && o.level <= candleMax + candleSpan) {
      highs.push(o.level);
      lows.push(o.level);
    }
  }
  if (bracket) {
    for (const lvl of [bracket.take_profit, bracket.stop_loss]) {
      if (lvl >= candleMin - candleSpan && lvl <= candleMax + candleSpan) {
        highs.push(lvl);
        lows.push(lvl);
      }
    }
  }
  if (readLevels) {
    for (const lvl of [readLevels.support, readLevels.resistance]) {
      if (lvl >= candleMin - candleSpan && lvl <= candleMax + candleSpan) {
        highs.push(lvl);
        lows.push(lvl);
      }
    }
  }
  if (setupLevels) {
    for (const lvl of [
      setupLevels.entryLow,
      setupLevels.entryHigh,
      setupLevels.stop,
      setupLevels.target,
    ]) {
      if (lvl >= candleMin - candleSpan && lvl <= candleMax + candleSpan) {
        highs.push(lvl);
        lows.push(lvl);
      }
    }
  }
  const max = Math.max(...highs);
  const min = Math.min(...lows);
  const span = Math.max(max - min, 1);
  const y = (v: number) => 8 + ((max - v) / span) * (H - 24);
  const step = PLOT / display.length;
  const bw = Math.max(3, step * 0.55);
  const linePts = display
    .map((c, i) => `${(i * step + step / 2).toFixed(1)},${y(c.close).toFixed(1)}`)
    .join(" ");
  // Overlay points: series index = start + display index.
  const overlayPts = (series: Array<number | null>) =>
    series
      .map((v, i) =>
        v == null || i < start
          ? null
          : `${((i - start) * step + step / 2).toFixed(1)},${y(v).toFixed(1)}`,
      )
      .filter(Boolean)
      .join(" ");
  const emaPts = overlayPts(ema);
  const bbUpperPts = overlayPts(bb.upper);
  const bbMidPts = overlayPts(bb.mid);
  const bbLowerPts = overlayPts(bb.lower);
  const typeLabel = chartType === "candles" ? "candlestick" : chartType === "line" ? "line" : "Heikin-Ashi";

  // Oscillator sub-panel geometry — exactly ONE pane is drawn, the
  // one settings.oscillator names. Series index = start + display idx.
  const RH = 54;
  const pctY = (v: number) => 6 + ((100 - v) / 100) * (RH - 12);
  const pctPts = (series: Array<number | null>) =>
    series
      .map((v, i) =>
        v == null || i < start
          ? null
          : `${((i - start) * step + step / 2).toFixed(1)},${pctY(v).toFixed(1)}`,
      )
      .filter(Boolean)
      .join(" ");
  const rsiPts = pctPts(rsi);
  const stochKPts = pctPts(stoch.k);
  const stochDPts = pctPts(stoch.d);
  // MACD sub-panel geometry
  const MH = 62;
  const allMacd = [...macd.macd, ...macd.signal, ...macd.hist].filter((v): v is number => v != null);
  const mMax = allMacd.length ? Math.max(...allMacd.map(Math.abs), 1) : 1;
  const macdY = (v: number) => MH / 2 - (v / mMax) * (MH / 2 - 5);
  const macdPts = macd.macd
    .map((v, i) => (v == null || i < start ? null : `${((i - start) * step + step / 2).toFixed(1)},${macdY(v).toFixed(1)}`))
    .filter(Boolean)
    .join(" ");
  const sigPts = macd.signal
    .map((v, i) => (v == null || i < start ? null : `${((i - start) * step + step / 2).toFixed(1)},${macdY(v).toFixed(1)}`))
    .filter(Boolean)
    .join(" ");

  // While scrubbing, the crosshair follows the finger; once the
  // scrub is released the pin (if any) holds it on the same candle
  // so the action chips stay put long enough to tap.
  const activeIdx = scrubIdx ?? pinIdx;
  const activeCandle = activeIdx != null ? display[activeIdx] : undefined;
  const activeX = activeIdx != null ? activeIdx * step + step / 2 : 0;
  const pinCandle = pinIdx != null && scrubIdx == null ? display[pinIdx] : undefined;
  const pinLevel = pinCandle ? Math.round(pinCandle.close * 100) / 100 : null;

  // Bracket gutter-tag placement with de-collision: the dashed LINE
  // always sits at the leg's true level, but a leg tag that would
  // land under the last-price tag (or the other leg's tag) shifts
  // just enough to clear it, so TP / SL tags are never clipped by a
  // neighbouring tag when levels sit close together.
  const priceTagTop = Math.max(0, Math.min(H - 18, y(lastClose) - 9));
  const priceTagBot = priceTagTop + 18;
  const legTagTop = (level: number) => {
    let top = Math.max(0, Math.min(H - 15, y(level) - 7.5));
    if (top < priceTagBot && top + 15 > priceTagTop) {
      top =
        level >= lastClose
          ? Math.max(0, priceTagTop - 16)
          : Math.min(H - 15, priceTagBot + 1);
    }
    return top;
  };
  let tpTagTop = bracket ? legTagTop(bracket.take_profit) : 0;
  let slTagTop = bracket ? legTagTop(bracket.stop_loss) : 0;
  if (bracket && Math.abs(tpTagTop - slTagTop) < 16) {
    if (slTagTop >= tpTagTop) slTagTop = Math.min(H - 15, tpTagTop + 16);
    else tpTagTop = Math.max(0, slTagTop - 16);
  }

  // Setup-line gutter tags: same de-collision discipline — each tag
  // starts at its line's true height (shifted only to clear the
  // last-price tag, via legTagTop), then the three tags are spread
  // at least 16px apart so ENTRY / STOP / TARGET never stack.
  const setupTagTops: Record<"entry" | "stop" | "target", number> = {
    entry: 0,
    stop: 0,
    target: 0,
  };
  if (setupLevels) {
    const placed: Array<{ key: "entry" | "stop" | "target"; top: number }> = [
      { key: "entry" as const, top: legTagTop(setupLevels.entryHigh) },
      { key: "stop" as const, top: legTagTop(setupLevels.stop) },
      { key: "target" as const, top: legTagTop(setupLevels.target) },
    ].sort((a, b) => a.top - b.top);
    for (let i = 1; i < placed.length; i++) {
      const prev = placed[i - 1]!;
      const cur = placed[i]!;
      if (cur.top < prev.top + 16) cur.top = Math.min(H - 15, prev.top + 16);
    }
    for (const p of placed) setupTagTops[p.key] = p.top;
  }

  const idxFromEvent = (e: ReactPointerEvent<HTMLDivElement>): number => {
    const rect = e.currentTarget.getBoundingClientRect();
    // The plot occupies the left PLOT/W of the svg; the gutter is inert.
    const plotWidth = (rect.width * PLOT) / W;
    const ratio = clamp((e.clientX - rect.left) / Math.max(plotWidth, 1), 0, 1);
    return clamp(Math.round(ratio * display.length - 0.5), 0, display.length - 1);
  };

  return (
    <div className="chart-enter">
      <div
        className="relative touch-pan-y select-none"
        onPointerDown={(e) => {
          // A fresh press starts a new scrub and drops any chart pin.
          setPinIdx(null);
          setPinMode("menu");
          scrubbingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          setScrubIdx(idxFromEvent(e));
        }}
        onPointerMove={(e) => {
          if (scrubbingRef.current) setScrubIdx(idxFromEvent(e));
        }}
        onPointerUp={() => {
          scrubbingRef.current = false;
          // Releasing pins the crosshair to the scrubbed candle: the
          // Buy / Sell / + Alert chips appear at that level and stay
          // tappable until the next press or a pick is made.
          setPinIdx(scrubIdx);
          setScrubIdx(null);
        }}
        onPointerCancel={() => {
          scrubbingRef.current = false;
          setScrubIdx(null);
        }}
      >
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`BTC/USD ${typeLabel} chart, high ${fmtPrice(max)}, low ${fmtPrice(min)}, last ${fmtPrice(lastClose)}${emaNow != null && settings.emaOn ? `, ${emaLabel(settings)} at ${fmtPrice(emaNow)}` : ""}${settings.bbOn ? `, ${bbLabel(settings)} overlay on` : ""}${alerts && alerts.length ? `, ${alerts.length} active price ${alerts.length === 1 ? "alert" : "alerts"}: ${alerts.map((a) => `crossing ${a.direction} at ${fmtPrice(a.level)} dollars`).join("; ")}` : ""}${limitOrders && limitOrders.length ? `, ${limitOrders.length} active limit ${limitOrders.length === 1 ? "order" : "orders"}: ${limitOrders.map((o) => `${o.side} ${o.coins} coins at ${fmtPrice(o.level)} dollars`).join("; ")}` : ""}${bracket ? `, active bracket: take-profit at ${fmtPrice(bracket.take_profit)} dollars, stop-loss at ${fmtPrice(bracket.stop_loss)} dollars` : ""}${readLevels ? `, chart read levels: support at ${fmtPrice(readLevels.support)} dollars, resistance at ${fmtPrice(readLevels.resistance)} dollars` : ""}${setupLevels ? `, today's setup copied onto the chart: ${setupLevels.bias} idea, entry zone ${fmtPrice(setupLevels.entryLow)} to ${fmtPrice(setupLevels.entryHigh)} dollars, stop at ${fmtPrice(setupLevels.stop)} dollars, target at ${fmtPrice(setupLevels.target)} dollars` : ""}${highlightCount > 0 ? `, ${highlightCount} pattern ${highlightCount === 1 ? "candle" : "candles"} highlighted in gold by Pattern Radar` : ""}. Press and drag to scrub; release to pin Buy, Sell and Alert chips at a price.`}>
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={0} x2={PLOT} y1={H * f} y2={H * f} stroke="var(--border)" strokeWidth="0.6" strokeDasharray="3 4" />
        ))}
        {/* Pattern Radar highlight: a gold band behind each flagged
            candle slot, drawn under the candles so the real candle
            shapes stay fully readable on top of it. */}
        {highlightCount > 0
          ? display.map((c, i) =>
              highlightSet.has(c.t) ? (
                <g key={`hl-${c.t}`} aria-hidden>
                  <rect x={i * step} y={2} width={step} height={H - 4} fill="rgba(255,201,60,0.13)" />
                  <line x1={i * step} x2={(i + 1) * step} y1={2.5} y2={2.5} stroke="var(--gold)" strokeWidth="1.6" />
                  <line x1={i * step} x2={(i + 1) * step} y1={H - 2.5} y2={H - 2.5} stroke="var(--gold)" strokeWidth="1.6" />
                </g>
              ) : null,
            )
          : null}
        {chartType === "line" ? (
          <polyline points={linePts} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinejoin="round" />
        ) : (
          display.map((c, i) => {
            const cx = i * step + step / 2;
            const up = c.close >= c.open;
            const col = up ? "var(--accent)" : "var(--red)";
            const top = y(Math.max(c.open, c.close));
            const bot = y(Math.min(c.open, c.close));
            return (
              <g key={c.t}>
                <line x1={cx} x2={cx} y1={y(c.high)} y2={y(c.low)} stroke={col} strokeWidth="1.1" />
                <rect x={cx - bw / 2} y={top} width={bw} height={Math.max(bot - top, 1.6)} fill={col} rx="1" />
              </g>
            );
          })
        )}
        {settings.bbOn && bbUpperPts ? (
          <g aria-hidden>
            <polyline points={bbUpperPts} fill="none" stroke="var(--teal)" strokeWidth="1.1" strokeLinejoin="round" opacity="0.75" />
            <polyline points={bbMidPts} fill="none" stroke="var(--teal)" strokeWidth="1" strokeDasharray="4 3" strokeLinejoin="round" opacity="0.55" />
            <polyline points={bbLowerPts} fill="none" stroke="var(--teal)" strokeWidth="1.1" strokeLinejoin="round" opacity="0.75" />
          </g>
        ) : null}
        {settings.emaOn && emaPts ? (
          <polyline points={emaPts} fill="none" stroke="#38bdf8" strokeWidth="1.4" strokeLinejoin="round" opacity="0.9" />
        ) : null}
        {activeCandle ? (
          <g aria-hidden>
            <line x1={activeX} x2={activeX} y1={4} y2={H - 4} stroke="var(--text)" strokeWidth="1" opacity="0.7" />
            <circle cx={activeX} cy={y(activeCandle.close)} r="4.5" fill="var(--bg)" stroke="var(--accent)" strokeWidth="2" />
          </g>
        ) : null}
        {/* Active alert levels: gold dashed line across the plot,
            direction + price tag in the gutter. Only levels inside
            the drawn scale render (the scale already stretched to
            include near ones above). */}
        {(alerts ?? []).map((a) =>
          a.level >= min && a.level <= max ? (
            <g key={a.id} aria-hidden>
              <line x1={0} x2={W - 2} y1={y(a.level)} y2={y(a.level)} stroke="var(--gold)" strokeWidth="1" strokeDasharray="2 3" opacity="0.9" />
              <rect x={PLOT + 3} y={Math.max(0, Math.min(H - 15, y(a.level) - 7.5))} width={GUTTER - 5} height={15} rx={4} fill="var(--gold)" />
              <text x={PLOT + 3 + (GUTTER - 5) / 2} y={Math.max(8, Math.min(H - 4, y(a.level) + 3))} textAnchor="middle" fontSize="8.5" fontWeight="700" fill="#1a1200" fontFamily="var(--font-mono)">
                {a.direction === "up" ? "▲" : "▼"} {fmtPrice(a.level)}
              </text>
            </g>
          ) : null,
        )}
        {/* Active limit-order levels: dashed line across the plot in
            the side's color (lime buy / red sell), side letter +
            price tag in the gutter. Same scale rule as alerts. */}
        {(limitOrders ?? []).map((o) =>
          o.level >= min && o.level <= max ? (
            <g key={`lo-${o.id}`} aria-hidden>
              <line x1={0} x2={W - 2} y1={y(o.level)} y2={y(o.level)} stroke={o.side === "buy" ? "var(--accent)" : "var(--red)"} strokeWidth="1" strokeDasharray="2 3" opacity="0.9" />
              <rect x={PLOT + 3} y={Math.max(0, Math.min(H - 15, y(o.level) - 7.5))} width={GUTTER - 5} height={15} rx={4} fill={o.side === "buy" ? "var(--accent)" : "var(--red)"} />
              <text x={PLOT + 3 + (GUTTER - 5) / 2} y={Math.max(8, Math.min(H - 4, y(o.level) + 3))} textAnchor="middle" fontSize="8.5" fontWeight="700" fill={o.side === "buy" ? "var(--accent-ink)" : "#ffffff"} fontFamily="var(--font-mono)">
                {o.side === "buy" ? "B " : "S "}{fmtPrice(o.level)}
              </text>
            </g>
          ) : null,
        )}
        {/* Active bracket legs: dashed lines across the plot — lime
            take-profit, red stop-loss — with a TP / SL gutter tag
            (whole dollars, so the tag never clips). Same scale rule
            as orders: only legs inside the drawn scale render. */}
        {bracket && bracket.take_profit >= min && bracket.take_profit <= max ? (
          <g aria-hidden>
            <line x1={0} x2={W - 2} y1={y(bracket.take_profit)} y2={y(bracket.take_profit)} stroke="var(--accent)" strokeWidth="1.2" strokeDasharray="6 3" opacity="0.95" />
            <rect x={PLOT + 3} y={tpTagTop} width={GUTTER - 5} height={15} rx={4} fill="var(--accent)" />
            <text x={PLOT + 3 + (GUTTER - 5) / 2} y={tpTagTop + 10.5} textAnchor="middle" fontSize="8.5" fontWeight="700" fill="var(--accent-ink)" fontFamily="var(--font-mono)">
              TP {Math.round(bracket.take_profit).toLocaleString("en-US")}
            </text>
          </g>
        ) : null}
        {bracket && bracket.stop_loss >= min && bracket.stop_loss <= max ? (
          <g aria-hidden>
            <line x1={0} x2={W - 2} y1={y(bracket.stop_loss)} y2={y(bracket.stop_loss)} stroke="var(--red)" strokeWidth="1.2" strokeDasharray="6 3" opacity="0.95" />
            <rect x={PLOT + 3} y={slTagTop} width={GUTTER - 5} height={15} rx={4} fill="var(--red)" />
            <text x={PLOT + 3 + (GUTTER - 5) / 2} y={slTagTop + 10.5} textAnchor="middle" fontSize="8.5" fontWeight="700" fill="#ffffff" fontFamily="var(--font-mono)">
              SL {Math.round(bracket.stop_loss).toLocaleString("en-US")}
            </text>
          </g>
        ) : null}
        {/* Chart Intelligence levels — drawn only while the Read
            sheet is open: teal dashed support, gold dashed
            resistance, with S / R gutter tags. Same scale rule as
            the bracket legs. */}
        {readLevels && readLevels.resistance >= min && readLevels.resistance <= max ? (
          <g aria-hidden>
            <line x1={0} x2={W - 2} y1={y(readLevels.resistance)} y2={y(readLevels.resistance)} stroke="var(--gold)" strokeWidth="1.2" strokeDasharray="6 3" opacity="0.95" />
            <rect x={PLOT + 3} y={Math.max(0, Math.min(H - 15, y(readLevels.resistance) - 7.5))} width={GUTTER - 5} height={15} rx={4} fill="var(--gold)" />
            <text x={PLOT + 3 + (GUTTER - 5) / 2} y={Math.max(8, Math.min(H - 4, y(readLevels.resistance) + 3))} textAnchor="middle" fontSize="8.5" fontWeight="700" fill="#1a1200" fontFamily="var(--font-mono)">
              R {Math.round(readLevels.resistance).toLocaleString("en-US")}
            </text>
          </g>
        ) : null}
        {readLevels && readLevels.support >= min && readLevels.support <= max ? (
          <g aria-hidden>
            <line x1={0} x2={W - 2} y1={y(readLevels.support)} y2={y(readLevels.support)} stroke="var(--teal)" strokeWidth="1.2" strokeDasharray="6 3" opacity="0.95" />
            <rect x={PLOT + 3} y={Math.max(0, Math.min(H - 15, y(readLevels.support) - 7.5))} width={GUTTER - 5} height={15} rx={4} fill="var(--teal)" />
            <text x={PLOT + 3 + (GUTTER - 5) / 2} y={Math.max(8, Math.min(H - 4, y(readLevels.support) + 3))} textAnchor="middle" fontSize="8.5" fontWeight="700" fill="#03211c" fontFamily="var(--font-mono)">
              S {Math.round(readLevels.support).toLocaleString("en-US")}
            </text>
          </g>
        ) : null}
        {/* Setup of the Day levels copied onto the chart: the entry
            zone as a violet band between its two edges, the stop as
            a red dashed line, the target as a lime dashed line, each
            with a whole-dollar gutter tag. Lines sit at their true
            levels; only the tags shift to stay readable. Same scale
            rule as the other level families. */}
        {setupLevels ? (
          <g aria-hidden>
            {setupLevels.entryLow >= min && setupLevels.entryHigh <= max ? (
              <rect
                x={0}
                y={y(setupLevels.entryHigh)}
                width={PLOT}
                height={Math.max(y(setupLevels.entryLow) - y(setupLevels.entryHigh), 1)}
                fill="rgba(124,92,255,0.14)"
              />
            ) : null}
            {setupLevels.entryHigh >= min && setupLevels.entryHigh <= max ? (
              <line x1={0} x2={W - 2} y1={y(setupLevels.entryHigh)} y2={y(setupLevels.entryHigh)} stroke="var(--violet)" strokeWidth="1.1" strokeDasharray="6 3" opacity="0.95" />
            ) : null}
            {setupLevels.entryLow >= min && setupLevels.entryLow <= max ? (
              <line x1={0} x2={W - 2} y1={y(setupLevels.entryLow)} y2={y(setupLevels.entryLow)} stroke="var(--violet)" strokeWidth="1.1" strokeDasharray="6 3" opacity="0.95" />
            ) : null}
            {setupLevels.target >= min && setupLevels.target <= max ? (
              <>
                <line x1={0} x2={W - 2} y1={y(setupLevels.target)} y2={y(setupLevels.target)} stroke="var(--accent)" strokeWidth="1.2" strokeDasharray="6 3" opacity="0.95" />
                <rect x={PLOT + 3} y={setupTagTops.target} width={GUTTER - 5} height={15} rx={4} fill="var(--accent)" />
                <text x={PLOT + 3 + (GUTTER - 5) / 2} y={setupTagTops.target + 10.5} textAnchor="middle" fontSize="8" fontWeight="700" fill="var(--accent-ink)" fontFamily="var(--font-mono)">
                  TGT {Math.round(setupLevels.target).toLocaleString("en-US")}
                </text>
              </>
            ) : null}
            {setupLevels.stop >= min && setupLevels.stop <= max ? (
              <>
                <line x1={0} x2={W - 2} y1={y(setupLevels.stop)} y2={y(setupLevels.stop)} stroke="var(--red)" strokeWidth="1.2" strokeDasharray="6 3" opacity="0.95" />
                <rect x={PLOT + 3} y={setupTagTops.stop} width={GUTTER - 5} height={15} rx={4} fill="var(--red)" />
                <text x={PLOT + 3 + (GUTTER - 5) / 2} y={setupTagTops.stop + 10.5} textAnchor="middle" fontSize="8" fontWeight="700" fill="#ffffff" fontFamily="var(--font-mono)">
                  STP {Math.round(setupLevels.stop).toLocaleString("en-US")}
                </text>
              </>
            ) : null}
            {setupLevels.entryHigh >= min && setupLevels.entryHigh <= max ? (
              <>
                <rect x={PLOT + 3} y={setupTagTops.entry} width={GUTTER - 5} height={15} rx={4} fill="var(--violet)" />
                <text x={PLOT + 3 + (GUTTER - 5) / 2} y={setupTagTops.entry + 10.5} textAnchor="middle" fontSize="8" fontWeight="700" fill="#ffffff" fontFamily="var(--font-mono)">
                  ENT {Math.round(setupLevels.entryHigh).toLocaleString("en-US")}
                </text>
              </>
            ) : null}
          </g>
        ) : null}
        {/* Dashed last-price level across the plot, tag in the gutter */}
        <line x1={0} x2={W - 2} y1={y(lastClose)} y2={y(lastClose)} stroke="var(--accent)" strokeWidth="1" strokeDasharray="5 4" opacity="0.85" />
        <rect x={PLOT + 3} y={Math.max(0, Math.min(H - 18, y(lastClose) - 9))} width={GUTTER - 5} height={18} rx={5} fill="var(--accent)" />
        <text x={PLOT + 3 + (GUTTER - 5) / 2} y={Math.max(9, Math.min(H - 5, y(lastClose) + 3.5))} textAnchor="middle" fontSize="9.5" fontWeight="700" fill="var(--accent-ink)" fontFamily="var(--font-mono)">
          {fmtPrice(lastClose)}
        </text>
      </svg>
      {activeCandle ? (
        <span
          aria-hidden
          className="mono pointer-events-none absolute top-0 z-10 -translate-x-1/2 rounded-full bg-[var(--text)] px-2.5 py-1 text-[10px] font-bold whitespace-nowrap text-[var(--ink)]"
          style={{
            left: `clamp(78px, ${(activeX / W) * 100}%, calc(100% - 78px))`,
            boxShadow: "var(--shadow-pop)",
          }}
        >
          {fmtDetroitTime(activeCandle.t)} · ${fmtPrice(activeCandle.close)}
        </span>
      ) : null}
      {/* Action chips pinned at the scrubbed level (TradingView /
          Robinhood pattern): shows once a scrub is released. "Buy at
          $X" / "Sell at $X" set a one-shot limit order — tapping one
          swaps in the whole-coin amount pick; "+ Alert at $X" swaps
          in the crossing-direction pick for a one-shot price alert. */}
      {pinCandle && pinLevel != null && (onSetAlert || onSetLimitOrder || onSetBracketLeg || onMoveSetupLine) ? (
        <div
          className="absolute z-20 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-1.5"
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
          style={{
            left: `clamp(126px, ${(activeX / W) * 100}%, calc(100% - 126px))`,
            top: `${(y(pinCandle.close) / H) * 100}%`,
          }}
        >
          {pinMode === "menu" ? (
            <>
              <div className="flex items-center gap-1.5">
                {onSetLimitOrder ? (
                  <>
                    <button
                      type="button"
                      aria-label={`Set a limit buy at $${fmtPrice(pinLevel)} — choose how many coins`}
                      onClick={() => setPinMode("buy")}
                      className="mono rounded-full bg-[var(--accent)] px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[var(--accent-ink)]"
                      style={{ boxShadow: "var(--shadow-pop)" }}
                    >
                      Buy at ${fmtPrice(pinLevel)}
                    </button>
                    <button
                      type="button"
                      aria-label={`Set a limit sell at $${fmtPrice(pinLevel)} — choose how many coins`}
                      onClick={() => setPinMode("sell")}
                      className="mono rounded-full bg-[var(--red)] px-3 py-2 text-[11px] font-bold whitespace-nowrap text-white"
                      style={{ boxShadow: "var(--shadow-pop)" }}
                    >
                      Sell at ${fmtPrice(pinLevel)}
                    </button>
                  </>
                ) : null}
              </div>
              {onSetBracketLeg ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label={`Pin $${fmtPrice(pinLevel)} as the bracket take-profit level`}
                    onClick={() => {
                      onSetBracketLeg("take_profit", pinLevel);
                      setPinIdx(null);
                      setPinMode("menu");
                    }}
                    className="mono rounded-full px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[var(--accent)]"
                    style={{ background: "var(--surface)", boxShadow: "inset 0 0 0 1.5px var(--accent), var(--shadow-pop)" }}
                  >
                    TP at ${fmtPrice(pinLevel)}
                  </button>
                  <button
                    type="button"
                    aria-label={`Pin $${fmtPrice(pinLevel)} as the bracket stop-loss level`}
                    onClick={() => {
                      onSetBracketLeg("stop_loss", pinLevel);
                      setPinIdx(null);
                      setPinMode("menu");
                    }}
                    className="mono rounded-full px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[var(--red)]"
                    style={{ background: "var(--surface)", boxShadow: "inset 0 0 0 1.5px var(--red), var(--shadow-pop)" }}
                  >
                    SL at ${fmtPrice(pinLevel)}
                  </button>
                </div>
              ) : null}
              {setupLevels && onMoveSetupLine ? (
                <>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={`Move the copied setup's entry zone top edge to $${fmtPrice(pinLevel)}`}
                      onClick={() => {
                        onMoveSetupLine("entryHigh", pinLevel);
                        setPinIdx(null);
                        setPinMode("menu");
                      }}
                      className="mono rounded-full px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[#c9bdf5]"
                      style={{ background: "var(--surface)", boxShadow: "inset 0 0 0 1.5px var(--violet), var(--shadow-pop)" }}
                    >
                      Entry top ${fmtPrice(pinLevel)}
                    </button>
                    <button
                      type="button"
                      aria-label={`Move the copied setup's entry zone bottom edge to $${fmtPrice(pinLevel)}`}
                      onClick={() => {
                        onMoveSetupLine("entryLow", pinLevel);
                        setPinIdx(null);
                        setPinMode("menu");
                      }}
                      className="mono rounded-full px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[#c9bdf5]"
                      style={{ background: "var(--surface)", boxShadow: "inset 0 0 0 1.5px var(--violet), var(--shadow-pop)" }}
                    >
                      Entry bottom ${fmtPrice(pinLevel)}
                    </button>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={`Move the copied setup's stop line to $${fmtPrice(pinLevel)}`}
                      onClick={() => {
                        onMoveSetupLine("stop", pinLevel);
                        setPinIdx(null);
                        setPinMode("menu");
                      }}
                      className="mono rounded-full px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[var(--red)]"
                      style={{ background: "var(--surface)", boxShadow: "inset 0 0 0 1.5px var(--red), var(--shadow-pop)" }}
                    >
                      Stop ${fmtPrice(pinLevel)}
                    </button>
                    <button
                      type="button"
                      aria-label={`Move the copied setup's target line to $${fmtPrice(pinLevel)}`}
                      onClick={() => {
                        onMoveSetupLine("target", pinLevel);
                        setPinIdx(null);
                        setPinMode("menu");
                      }}
                      className="mono rounded-full px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[var(--accent)]"
                      style={{ background: "var(--surface)", boxShadow: "inset 0 0 0 1.5px var(--accent), var(--shadow-pop)" }}
                    >
                      Target ${fmtPrice(pinLevel)}
                    </button>
                  </div>
                </>
              ) : null}
              {onSetAlert ? (
                <button
                  type="button"
                  aria-label={`Set a price alert at $${fmtPrice(pinLevel)} — choose crossing up or crossing down`}
                  onClick={() => setPinMode("alert")}
                  className="mono flex items-center gap-1 rounded-full bg-[var(--gold)] px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[#1a1200]"
                  style={{ boxShadow: "var(--shadow-pop)" }}
                >
                  <Icon name="bell" size={12} strokeWidth={2.2} />+ Alert at ${fmtPrice(pinLevel)}
                </button>
              ) : null}
            </>
          ) : pinMode === "alert" && onSetAlert ? (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                aria-label={`Set alert: BTC crossing up through $${fmtPrice(pinLevel)}`}
                onClick={() => {
                  onSetAlert(pinLevel, "up");
                  setPinIdx(null);
                  setPinMode("menu");
                }}
                className="mono rounded-full bg-[var(--gold)] px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[#1a1200]"
                style={{ boxShadow: "var(--shadow-pop)" }}
              >
                ▲ Crossing up
              </button>
              <button
                type="button"
                aria-label={`Set alert: BTC crossing down through $${fmtPrice(pinLevel)}`}
                onClick={() => {
                  onSetAlert(pinLevel, "down");
                  setPinIdx(null);
                  setPinMode("menu");
                }}
                className="mono rounded-full bg-[var(--gold)] px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[#1a1200]"
                style={{ boxShadow: "var(--shadow-pop)" }}
              >
                ▼ Crossing down
              </button>
            </div>
          ) : pinMode === "buy" || pinMode === "sell" ? (
            <div className="flex flex-col items-center gap-1.5">
              <span
                className="mono rounded-full px-3 py-1.5 text-[10px] font-bold whitespace-nowrap"
                style={{
                  background: "var(--surface)",
                  color: pinMode === "buy" ? "var(--accent)" : "var(--red)",
                  boxShadow: "var(--shadow-pop)",
                }}
              >
                {pinMode === "buy" ? "Buy" : "Sell"} at ${fmtPrice(pinLevel)} — how many coins?
              </span>
              <div className="flex items-center gap-1.5">
                {[10, 25, 50, 100].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    aria-label={
                      pinMode === "buy"
                        ? `Set limit buy: spend ${amt} coins if BTC touches $${fmtPrice(pinLevel)}`
                        : `Set limit sell: sell ${amt} coins' worth of BTC if BTC touches $${fmtPrice(pinLevel)}`
                    }
                    onClick={() => {
                      onSetLimitOrder?.(pinLevel, pinMode === "buy" ? "buy" : "sell", amt);
                      setPinIdx(null);
                      setPinMode("menu");
                    }}
                    className="mono rounded-full px-3 py-2 text-[11px] font-bold whitespace-nowrap"
                    style={{
                      background: pinMode === "buy" ? "var(--accent)" : "var(--red)",
                      color: pinMode === "buy" ? "var(--accent-ink)" : "#ffffff",
                      boxShadow: "var(--shadow-pop)",
                    }}
                  >
                    {amt}
                  </button>
                ))}
                <button
                  type="button"
                  aria-label="Back to the Buy, Sell and Alert options"
                  onClick={() => setPinMode("menu")}
                  className="mono rounded-full bg-[var(--surface3)] px-3 py-2 text-[11px] font-bold whitespace-nowrap text-[var(--dim)]"
                  style={{ boxShadow: "var(--shadow-pop)" }}
                >
                  Back
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      </div>
      <p className="mono mt-1 text-[10px] text-[var(--faint)]">Hold &amp; drag the chart to scrub · release pins Buy / Sell / TP / SL / + Alert chips at that level</p>
      <div className="mono mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-[var(--dim)]">
        <span>Last <span className="font-bold text-[var(--text)]">${fmtPrice(lastClose)}</span> · dashed level line, tag in the side gutter</span>
        {settings.emaOn ? <span style={{ color: "#38bdf8" }}>— {emaLabel(settings)} {emaNow != null ? `$${fmtPrice(emaNow)}` : "warming up"}</span> : null}
        {settings.bbOn ? <span style={{ color: "var(--teal)" }}>— {bbLabel(settings)} {bbUpperNow != null && bbLowerNow != null ? `$${fmtPrice(bbLowerNow)} – $${fmtPrice(bbUpperNow)}` : "warming up"}</span> : null}
      </div>

      {/* Exactly ONE oscillator pane — settings.oscillator picks it. */}
      {settings.oscillator === "rsi" ? (
        <div className="mt-3 rounded-2xl bg-[var(--surface2)] px-3 py-2">
          <div className="flex items-baseline justify-between">
            <p className="mono text-[10px] font-bold tracking-widest uppercase" style={{ color: "var(--family-pane-text)" }}>{rsiLabel(settings)} · sub-chart</p>
            <p className="mono text-xs font-bold">{rsiNow != null ? rsiNow.toFixed(1) : "warming up"}</p>
          </div>
          <svg viewBox={`0 0 ${W} ${RH}`} className="mt-1 w-full" role="img" aria-label={`${rsiLabel(settings)} sub-panel, current value ${rsiNow != null ? rsiNow.toFixed(1) : "not enough candles yet"}`}>
            <line x1={0} x2={PLOT} y1={pctY(70)} y2={pctY(70)} stroke="var(--border)" strokeWidth="0.6" strokeDasharray="3 4" />
            <line x1={0} x2={PLOT} y1={pctY(50)} y2={pctY(50)} stroke="var(--border-strong)" strokeWidth="0.6" />
            <line x1={0} x2={PLOT} y1={pctY(30)} y2={pctY(30)} stroke="var(--border)" strokeWidth="0.6" strokeDasharray="3 4" />
            {rsiPts ? <polyline points={rsiPts} fill="none" stroke="#c084fc" strokeWidth="1.6" strokeLinejoin="round" /> : null}
            <text x={PLOT + 6} y={pctY(70) + 3} fontSize="8.5" fill="var(--faint)" fontFamily="var(--font-mono)">70</text>
            <text x={PLOT + 6} y={pctY(30) + 3} fontSize="8.5" fill="var(--faint)" fontFamily="var(--font-mono)">30</text>
          </svg>
        </div>
      ) : settings.oscillator === "macd" ? (
        <div className="mt-3 rounded-2xl bg-[var(--surface2)] px-3 py-2">
          <div className="flex items-baseline justify-between">
            <p className="mono text-[10px] font-bold tracking-widest uppercase" style={{ color: "var(--family-pane-text)" }}>{macdLabel(settings)} · sub-chart</p>
            <p className="mono text-xs font-bold">{macdNow != null ? macdNow.toFixed(1) : "warming up"}</p>
          </div>
          <svg viewBox={`0 0 ${W} ${MH}`} className="mt-1 w-full" role="img" aria-label={`${macdLabel(settings)} sub-panel, current value ${macdNow != null ? macdNow.toFixed(1) : "not enough candles yet"}`}>
            <line x1={0} x2={PLOT} y1={MH / 2} y2={MH / 2} stroke="var(--border-strong)" strokeWidth="0.6" />
            {macd.hist.map((v, i) =>
              v == null || i < start ? null : (
                <rect key={i} x={(i - start) * step + step / 2 - bw / 2} y={Math.min(macdY(v), MH / 2)} width={bw} height={Math.max(Math.abs(macdY(v) - MH / 2), 0.8)} fill={v >= 0 ? "var(--accent)" : "var(--red)"} opacity="0.45" />
              ),
            )}
            {macdPts ? <polyline points={macdPts} fill="none" stroke="#38bdf8" strokeWidth="1.5" strokeLinejoin="round" /> : null}
            {sigPts ? <polyline points={sigPts} fill="none" stroke="#ffc93c" strokeWidth="1.2" strokeLinejoin="round" /> : null}
          </svg>
          <p className="mono text-[10px] text-[var(--dim)]"><span style={{ color: "#38bdf8" }}>— MACD</span> · <span style={{ color: "var(--gold)" }}>— Signal</span> · bars = histogram</p>
        </div>
      ) : (
        <div className="mt-3 rounded-2xl bg-[var(--surface2)] px-3 py-2">
          <div className="flex items-baseline justify-between">
            <p className="mono text-[10px] font-bold tracking-widest uppercase" style={{ color: "var(--family-pane-text)" }}>{stochLabel(settings)} · sub-chart</p>
            <p className="mono text-xs font-bold">{stochNow != null ? stochNow.toFixed(1) : "warming up"}</p>
          </div>
          <svg viewBox={`0 0 ${W} ${RH}`} className="mt-1 w-full" role="img" aria-label={`${stochLabel(settings)} sub-panel, current %K value ${stochNow != null ? stochNow.toFixed(1) : "not enough candles yet"}`}>
            <line x1={0} x2={PLOT} y1={pctY(80)} y2={pctY(80)} stroke="var(--border)" strokeWidth="0.6" strokeDasharray="3 4" />
            <line x1={0} x2={PLOT} y1={pctY(50)} y2={pctY(50)} stroke="var(--border-strong)" strokeWidth="0.6" />
            <line x1={0} x2={PLOT} y1={pctY(20)} y2={pctY(20)} stroke="var(--border)" strokeWidth="0.6" strokeDasharray="3 4" />
            {stochDPts ? <polyline points={stochDPts} fill="none" stroke="#ffc93c" strokeWidth="1.2" strokeLinejoin="round" /> : null}
            {stochKPts ? <polyline points={stochKPts} fill="none" stroke="var(--teal)" strokeWidth="1.6" strokeLinejoin="round" /> : null}
            <text x={PLOT + 6} y={pctY(80) + 3} fontSize="8.5" fill="var(--faint)" fontFamily="var(--font-mono)">80</text>
            <text x={PLOT + 6} y={pctY(20) + 3} fontSize="8.5" fill="var(--faint)" fontFamily="var(--font-mono)">20</text>
          </svg>
          <p className="mono text-[10px] text-[var(--dim)]"><span style={{ color: "var(--teal)" }}>— %K</span> · <span style={{ color: "var(--gold)" }}>— %D</span></p>
        </div>
      )}
    </div>
  );
}

// ---------- pick a room (Battle) ----------
// ONE room picker for the whole tab: the standing 24/7 cups and the
// stakes ladder were two pickers for the same act, so they are one
// list now. Every room is a duel: wager the entry, the bot rival
// matches it, pot is the real 2× escrow. Enter sets the wager in
// the duel creator below (My duels) — name your rival there and open
// the room. In this edition a cup entry plays out as a duel room
// against the bot field; full multiplayer brackets ship with the
// multiplayer build.

// The standing rooms. Duration is the duel length a Join from that
// room creates (the same duration labels the duel creator offers).
type RoomDef = {
  name: string;
  tag: string;
  wager: number;
  duration: string;
  note: string;
  glow: string;
};

const ROOMS: RoomDef[] = [
  {
    name: "Rookie Rumble",
    tag: "Cup · runs 24/7",
    wager: 50,
    duration: "30 min",
    note: "The new-player cup — learn the room, full scoring, small pot.",
    glow: "glow-teal",
  },
  {
    name: "BTC/USD Cup",
    tag: "Cup · new field hourly",
    wager: 100,
    duration: "4 hours",
    note: "The league's headline cup — the standard room, standard stakes.",
    glow: "glow-violet",
  },
  {
    name: "High Roller Open",
    tag: "Cup · runs 24/7",
    wager: 250,
    duration: "24 hours",
    note: "The deep end — biggest pot on the board this season.",
    glow: "glow-violet",
  },
];

function RoomPicker({ onPick, onOpenRoom }: {
  onPick: (wager: number) => void;
  onOpenRoom: (room: RoomDef) => void;
}) {
  return (
    <section className="mt-5">
      <SectionTitle right="hosted by the bot rivals · winner takes the pot · tap a room for details">Pick a room</SectionTitle>
      <div className="space-y-3">
        {ROOMS.map((r) => (
          <div
            key={r.name}
            role="button"
            tabIndex={0}
            aria-label={`${r.name} room details — wager ${r.wager} coins, ${r.duration} duels, pot ${r.wager * 2} coins`}
            onClick={() => onOpenRoom(r)}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                onOpenRoom(r);
              }
            }}
            className={`cursor-pointer rounded-[var(--radius)] bg-[var(--surface)] p-4 ${r.glow}`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-display flex items-center gap-2 text-lg leading-tight font-black">
                  <Icon name="trophy" size={18} className="shrink-0 text-[var(--gold)]" />
                  {r.name}
                </p>
                <p className="mono mt-1 flex items-center gap-1.5 text-[11px] font-bold tracking-wide text-[var(--accent)] uppercase">
                  <span className="live-dot h-1.5 w-1.5 rounded-full bg-[var(--accent)]" aria-hidden />
                  {r.tag}
                </p>
                <p className="mt-1 text-xs text-[var(--dim)]">{r.note}</p>
              </div>
              <div className="shrink-0 text-right">
                <p className="mono text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Pot</p>
                <p className="mono font-display text-2xl leading-none font-black text-[var(--accent)]">
                  {r.wager * 2}
                </p>
                <p className="mono mt-0.5 text-[10px] text-[var(--dim)]">coins · wager {r.wager}</p>
              </div>
            </div>
            <button
              type="button"
              className="mt-3 w-full rounded-full border border-[var(--border-strong)] bg-[var(--surface2)] py-3 font-display text-sm font-black tracking-wide text-[var(--text)] uppercase"
              onClick={(e) => {
                e.stopPropagation();
                onPick(r.wager);
              }}
              aria-label={`Enter ${r.name}: set the duel wager to ${r.wager} coins in the creator below`}
            >
              Enter — {r.wager} coins
            </button>
          </div>
        ))}
      </div>
      <p className="mt-2 text-xs text-[var(--dim)]">
        Entering sets your wager in the creator below — name your rival and open the room.
        Cup entries play out as duel rooms against the bot field in this edition.
      </p>
    </section>
  );
}



// ---------- featured rooms (the bot rivals, presented as duel rooms) ----------

function FeaturedRooms({ onChallenge }: { onChallenge: (name: string) => void }) {
  return (
    <section className="mt-5">
      <SectionTitle right="bot rooms · BTC/USD">Featured rooms</SectionTitle>
      <div className="space-y-2.5">
        {RIVALS.map((r, i) => (
          <div key={r.name} className={`${cardCls} flex items-center gap-3 p-3.5 ${i % 2 === 0 ? "glow-teal" : "glow-violet"}`}>
            <AvatarFace avatarId={botAvatarId(r.name)} ring={botRingHex(r.name)} size={48} />
            <div className="min-w-0 flex-1">
              <p className="font-display break-words font-extrabold">
                {r.name}'s Room
                <span className="mono ml-2 rounded-full bg-[var(--surface2)] px-1.5 py-0.5 align-middle text-[10px] font-bold text-[var(--dim)] uppercase">
                  bot rival
                </span>
              </p>
              <p className="break-words text-xs text-[var(--dim)]">
                {r.style} — {r.tagline}
              </p>
              <p className="mono mt-1 text-[11px] text-[var(--dim)]">
                MMR {r.mmr} · win rate {r.winRate}% · entry from 50 · winner takes 2× pot
              </p>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--surface2)]">
                <div className="bar-anim h-full" style={{ width: `${r.winRate}%`, background: "var(--text)" }} />
              </div>
            </div>
            <button
              type="button"
              className={`${primaryBtn} shrink-0 px-3.5`}
              onClick={() => onChallenge(r.name)}
              aria-label={`Enter ${r.name}'s room — opens the duel creator in the Battle tab with ${r.name} filled in`}
            >
              Enter
            </button>
          </div>
        ))}
      </div>
      <p className="mono mt-2 text-xs text-[var(--dim)]">
        Every room is hosted by a bot rival in this single-user edition — there is no human invite
        link. Your wager escrows when you create the duel; the bot's matched escrow is recorded
        when it accepts, and the pot becomes a real 2× your wager.
      </p>
    </section>
  );
}

// ---------- player identity helpers ----------

// Avatar initials come from the player's stored handle — the same
// monogram treatment the app bar, player card, battle screen and
// standings all share.
function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "K";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
}

const HOME_MARKETS = [
  "Detroit",
  "Chicago",
  "New York",
  "Los Angeles",
  "Houston",
  "London",
  "Tokyo",
  "Somewhere else",
];

// ---------- how the league works (3-card tour) ----------
// Shown as the last step of onboarding and replayable any time from
// Profile settings. Every claim in it is a rule the app actually
// enforces server-side (escrow, 2× pot, §6 weights, min-3-trades).

function HowItWorks({
  onDone,
  doneLabel,
}: {
  onDone: () => void;
  doneLabel: string;
}) {
  const [step, setStep] = useState(0);
  const steps: Array<{ icon: IconName; title: string; body: string }> = [
    {
      icon: "chart",
      title: "Trade BTC/USD",
      body: "One market, priced live from Coinbase around the clock. Coins are the only money: everyone starts with 500, you spend coins to buy BTC in Trade and the same coins escrow your duel wagers. Sell and the coins — plus or minus your P/L — land back in your wallet.",
    },
    {
      icon: "swords",
      title: "Duel for the pot",
      body: "Pick a room and escrow your wager; the bot rival matches it, so the pot is a real 2× your wager and the winner takes it. Scores are five parts: Returns 40 · Risk control 25 · Consistency 15 · Activity 10 · Winner bonus 10. A duel needs at least 3 trades on your record to score — under that it voids and refunds you.",
    },
    {
      icon: "trophy",
      title: "Climb the league",
      body: "Wins pay the pot plus +25 MMR; losses cost −15. Light up badges, fill the trophy shelf, and chase Nova at the top of the standings. Duel rooms and cups run 24/7 — the arena never closes.",
    },
  ];
  const s = steps[step]!;
  const last = step === steps.length - 1;
  return (
    <div>
      <div className="purple-card rounded-[var(--radius)] p-6 text-center">
        <span
          className="mx-auto grid h-16 w-16 place-items-center rounded-full bg-[var(--accent)] text-[var(--accent-ink)]"
          style={{ boxShadow: "0 0 26px rgba(198,241,53,0.35)" }}
          aria-hidden
        >
          <Icon name={s.icon} size={30} strokeWidth={2} />
        </span>
        <p className="font-display mt-4 text-[26px] leading-tight font-black">
          {s.title}
        </p>
        <p className="mx-auto mt-2 max-w-[320px] text-sm leading-relaxed text-[#d8cff7]">
          {s.body}
        </p>
      </div>
      <div className="mt-4 flex items-center justify-center gap-1.5" aria-hidden>
        {steps.map((x, i) => (
          <span
            key={x.title}
            className="h-2 rounded-full"
            style={{
              width: i === step ? 22 : 8,
              background: i === step ? "var(--accent)" : "var(--surface3)",
            }}
          />
        ))}
      </div>
      <p className="mono mt-2 text-center text-[11px] text-[var(--dim)]">
        Step {step + 1} of {steps.length} — how the league works
      </p>
      <div className="mt-4 flex gap-2">
        {step > 0 ? (
          <button
            type="button"
            className={`${ghostBtn} flex-1 py-3`}
            onClick={() => setStep(step - 1)}
          >
            Back
          </button>
        ) : null}
        {last ? (
          <button
            type="button"
            className="flex-1 rounded-full bg-[var(--accent)] py-3.5 font-display text-sm font-black tracking-wide text-[var(--accent-ink)] uppercase"
            onClick={onDone}
          >
            {doneLabel}
          </button>
        ) : (
          <button
            type="button"
            className="flex-1 rounded-full bg-[var(--accent)] py-3.5 font-display text-sm font-black tracking-wide text-[var(--accent-ink)] uppercase"
            onClick={() => setStep(step + 1)}
          >
            Next
          </button>
        )}
      </div>
    </div>
  );
}

// ---------- professional sign-in buttons ----------
// The store-build sign-in pattern (Google / Apple / email) in its real
// visual style. Honest scope, stated on screen: one-tap Google/Apple
// sign-in activates with the store build; in this edition every button
// continues into the same player-card setup — no OAuth flow is faked
// and no email is collected or claimed.
function AuthButtons({ onContinue }: { onContinue: () => void }) {
  return (
    <div>
      <div className="space-y-2.5">
        <button
          type="button"
          onClick={onContinue}
          className="flex w-full items-center justify-center gap-3 rounded-full bg-white py-3.5 font-display text-[15px] font-extrabold text-[#1f1f1f]"
          aria-label="Continue with Google — continues to player card setup in this edition"
        >
          <svg width="19" height="19" viewBox="0 0 48 48" aria-hidden>
            <path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z" />
            <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
            <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
            <path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z" />
          </svg>
          Continue with Google
        </button>
        <button
          type="button"
          onClick={onContinue}
          className="flex w-full items-center justify-center gap-3 rounded-full bg-black py-3.5 font-display text-[15px] font-extrabold text-white"
          style={{ boxShadow: "inset 0 0 0 1px var(--border-strong)" }}
          aria-label="Continue with Apple — continues to player card setup in this edition"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M17.05 12.54c-.03-2.89 2.36-4.27 2.47-4.34-1.35-1.97-3.44-2.24-4.18-2.27-1.78-.18-3.47 1.05-4.37 1.05-.9 0-2.29-1.02-3.77-1-1.94.03-3.72 1.13-4.72 2.86-2.01 3.49-.51 8.66 1.45 11.5.96 1.39 2.1 2.94 3.6 2.88 1.45-.06 2-.93 3.74-.93s2.24.93 3.77.9c1.56-.02 2.55-1.41 3.5-2.8 1.1-1.61 1.56-3.17 1.58-3.25-.03-.01-3.04-1.17-3.07-4.6zM14.16 4.06c.8-.97 1.34-2.31 1.19-3.65-1.15.05-2.55.77-3.38 1.73-.74.86-1.39 2.23-1.22 3.55 1.29.1 2.6-.65 3.41-1.63z" />
          </svg>
          Continue with Apple
        </button>
        <button
          type="button"
          onClick={onContinue}
          className="flex w-full items-center justify-center gap-3 rounded-full bg-[var(--surface3)] py-3.5 font-display text-[15px] font-extrabold text-[var(--text)]"
          style={{ boxShadow: "inset 0 0 0 1px var(--border-strong)" }}
          aria-label="Continue with email — continues to player card setup in this edition"
        >
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect x="3" y="5.5" width="18" height="13" rx="2.5" />
            <path d="m4 7 8 6 8-6" />
          </svg>
          Continue with email
        </button>
      </div>
      <p className="mono mt-3 text-center text-[11px] leading-relaxed text-[var(--faint)]">
        One-tap Google &amp; Apple sign-in activates with the store build.
        In this edition these buttons take you straight to player-card
        setup — no email is collected here yet.
      </p>
    </div>
  );
}

// ---------- new-player flow: welcome → sign in / sign up → setup → tour ----------
// What a brand-new player sees on first open, before the tabs exist
// for them. The profile and the starter grant are real server state
// (completeOnboarding); the flow stays up until the stored profile
// says onboarding is done. A failed save keeps everything typed and
// shows the server's answer — nothing pretends to be saved.

function Onboarding({
  data,
  onSetupSaved,
  onFinish,
}: {
  data: State;
  onSetupSaved: (message: string) => void;
  onFinish: () => void;
}) {
  const [step, setStep] = useState<"welcome" | "signin" | "profile" | "tour">(
    "welcome",
  );
  const [handle, setHandle] = useState(data.profile?.handle ?? "");
  const [market, setMarket] = useState(data.profile?.home_market ?? "");
  const [error, setError] = useState("");

  // A truly fresh install has no rows at all: pull the prototype
  // snapshot in once, in the background, so setup lands on a real
  // league (starter wallet and player record).
  const isEmpty =
    data.positions.length === 0 &&
    data.signals.length === 0 &&
    data.milestones.length === 0;
  const importTried = useRef(false);
  useEffect(() => {
    if (isEmpty && !importTried.current) {
      importTried.current = true;
      api.importPrototype({}).catch(() => {
        /* the Home tab keeps its manual import card as the fallback */
      });
    }
  }, [isEmpty]);

  const completeMut = useMutation({
    mutationFn: (args: { handle: string; homeMarket: string }) =>
      api.completeOnboarding(args),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        onSetupSaved(r.message);
        setStep("tour");
      } else {
        setError(r.message);
      }
    },
    onError: () =>
      setError(
        "Setup didn't save — check your connection and try again. Everything you typed is still here.",
      ),
  });

  const submitSetup = (e: FormEvent) => {
    e.preventDefault();
    if (handle.trim().length < 2) {
      setError("Pick a handle of at least 2 characters — it's the name on your player card and the standings.");
      return;
    }
    completeMut.mutate({ handle: handle.trim(), homeMarket: market });
  };

  const mmr = data.wallet.mmr;
  const previewInitials = initialsOf(handle.trim() || "You");

  return (
    <div className="min-h-screen bg-black text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <div className="relative mx-auto flex min-h-screen w-full max-w-[430px] flex-col bg-[var(--bg)] sm:border-x sm:border-[var(--border)]">
        <main className="w-full min-w-0 flex-1 px-4 pt-6 pb-10">
          {step === "welcome" ? (
            <div className="tab-enter">
              <div className="flex items-center gap-2">
                <span className="live-dot h-2.5 w-2.5 rounded-full bg-[var(--accent)]" aria-hidden />
                <p className="mono text-[11px] font-bold tracking-[0.18em] text-[var(--accent)] uppercase">
                  Season 1 · Live · 24/7 arena
                </p>
                <span className="mono ml-auto rounded-full bg-[var(--surface2)] px-2 py-0.5 text-[10px] font-bold tracking-wide text-[var(--dim)] uppercase">
                  BTC/USD only
                </span>
              </div>
              <span
                className="mt-8 grid h-20 w-20 place-items-center rounded-full bg-[var(--accent)] text-[var(--accent-ink)]"
                style={{ boxShadow: "0 0 34px rgba(198,241,53,0.4)" }}
                aria-hidden
              >
                <Icon name="swords" size={38} strokeWidth={2} />
              </span>
              <h1 className="font-display mt-5 text-[40px] leading-[0.95] font-black tracking-tight">
                Paper Trading
                <br />
                League
              </h1>
              <p className="mt-3 max-w-[330px] text-[15px] leading-relaxed text-[var(--dim)]">
                1v1 BTC/USD duels and tournaments, scored like a sports
                league. Real market prices, paper money — win coins,
                climb the board, take the trophies.
              </p>
              <div className="hero-wash mt-5 rounded-[var(--radius)] p-4">
                <BtcSparkline />
                <div className="mono mt-3 grid grid-cols-3 gap-2 text-center">
                  <div className="rounded-2xl bg-[var(--surface2)] px-1 py-2.5">
                    <p className="font-display text-[15px] font-black">BTC/USD</p>
                    <p className="mt-0.5 text-[9px] font-bold tracking-widest text-[var(--dim)] uppercase">the only market</p>
                  </div>
                  <div className="rounded-2xl bg-[var(--surface2)] px-1 py-2.5">
                    <p className="font-display text-[15px] font-black text-[var(--gold)]">500</p>
                    <p className="mt-0.5 text-[9px] font-bold tracking-widest text-[var(--dim)] uppercase">starter coins</p>
                  </div>
                  <div className="rounded-2xl bg-[var(--surface2)] px-1 py-2.5">
                    <p className="font-display text-[15px] font-black">24/7</p>
                    <p className="mt-0.5 text-[9px] font-bold tracking-widest text-[var(--dim)] uppercase">rooms &amp; cups</p>
                  </div>
                </div>
              </div>
              <div className="mt-6">
                <AuthButtons onContinue={() => setStep("profile")} />
              </div>
              <div className="mt-4 flex items-center gap-3" aria-hidden>
                <span className="h-px flex-1 bg-[var(--border)]" />
                <span className="mono text-[10px] font-bold tracking-widest text-[var(--faint)] uppercase">then build your player card</span>
                <span className="h-px flex-1 bg-[var(--border)]" />
              </div>
              <button
                type="button"
                className="mt-4 w-full rounded-full bg-[var(--accent)] py-4 font-display text-base font-black tracking-wide text-[var(--accent-ink)] uppercase"
                onClick={() => setStep("profile")}
              >
                Create my player card — claim 500 coins
              </button>
              <button
                type="button"
                className="mt-2.5 w-full py-2 text-center text-sm font-bold text-[var(--accent)]"
                onClick={() => setStep("signin")}
              >
                I already play — sign in
              </button>
              <p className="mono mt-4 text-center text-[11px] leading-relaxed text-[var(--faint)]">
                Paper trading only — coins have no cash value, wins pay
                coins and rank, never money. For players 17+.
              </p>
            </div>
          ) : null}

          {step === "signin" ? (
            <div className="tab-enter">
              <button
                type="button"
                className="mono text-xs font-bold text-[var(--dim)]"
                onClick={() => setStep("welcome")}
              >
                ← Back
              </button>
              <h1 className="font-display mt-4 text-[32px] leading-tight font-black">
                Welcome back
              </h1>
              <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                This edition keeps your player card in the app on this
                device — no password to remember, nothing to reset.
                One-tap Google &amp; Apple sign-in activates with the
                store build. Enter the handle on your card and you're in.
              </p>
              <div className="mt-5">
                <AuthButtons onContinue={() => setStep("profile")} />
              </div>
              <form onSubmit={submitSetup} className="mt-5">
                <label htmlFor="signin-handle" className={labelCls}>
                  Your player handle
                </label>
                <input
                  id="signin-handle"
                  className={inputCls}
                  placeholder="e.g. Kass"
                  {...FIELDS.completeOnboarding.handle}
                  value={handle}
                  onChange={(e) => setHandle(e.target.value)}
                  autoComplete="nickname"
                />
                {error ? (
                  <p role="alert" className="mono mt-3 rounded-2xl border border-[var(--red)] px-3 py-2.5 text-[13px] text-[var(--red)]">
                    {error}
                  </p>
                ) : null}
                <button
                  type="submit"
                  className="mt-4 w-full rounded-full bg-[var(--accent)] py-4 font-display text-base font-black tracking-wide text-[var(--accent-ink)] uppercase disabled:opacity-40"
                  disabled={completeMut.isPending}
                >
                  {completeMut.isPending ? "Signing in…" : "Sign in"}
                </button>
              </form>
              <button
                type="button"
                className="mt-4 w-full text-center text-sm font-bold text-[var(--accent)]"
                onClick={() => setStep("profile")}
              >
                New here? Create your player card instead
              </button>
            </div>
          ) : null}

          {step === "profile" ? (
            <div className="tab-enter">
              <button
                type="button"
                className="mono text-xs font-bold text-[var(--dim)]"
                onClick={() => setStep("welcome")}
              >
                ← Back
              </button>
              <p className="mono mt-4 text-[11px] font-bold tracking-[0.18em] text-[var(--accent)] uppercase">
                Step 2 of 3 · Player card
              </p>
              <h1 className="font-display mt-1.5 text-[32px] leading-tight font-black">
                Build your player card
              </h1>
              <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                This is the identity the league sees — on the standings,
                in the duel room, on your trophy shelf.
              </p>

              {/* Live card preview — real MMR/level, handle as typed */}
              <div className="glow-teal mt-5 rounded-[var(--radius)] bg-[var(--surface)] p-5">
                <div className="flex items-center gap-3.5">
                  <AvatarDisc initials={previewInitials} size={58} accent fontSize={20} />
                  <div className="min-w-0 flex-1">
                    <p className="font-display break-words text-xl leading-tight font-black">
                      {handle.trim() || "Your handle"}
                    </p>
                    <p className="mono mt-0.5 text-[11px] text-[var(--dim)]">
                      {tierOf(mmr)} tier · Rookie · Trader Level 1 · MMR {mmr}
                      {market ? ` · ${market}` : ""}
                    </p>
                  </div>
                  <span className="mono flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--surface2)] px-3 py-1.5 text-sm font-bold" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}>
                    <Icon name="coin" size={15} className="text-[var(--gold)]" />
                    {data.wallet.balance.toLocaleString()}
                  </span>
                </div>
              </div>

              <form onSubmit={submitSetup} className="mt-5">
                <label htmlFor="setup-handle" className={labelCls}>
                  Player handle
                </label>
                <input
                  id="setup-handle"
                  className={inputCls}
                  placeholder="e.g. Kass"
                  {...FIELDS.completeOnboarding.handle}
                  value={handle}
                  onChange={(e) => setHandle(e.target.value)}
                  autoComplete="nickname"
                />
                <p className="mt-1.5 text-xs text-[var(--faint)]">
                  2–20 characters — letters, numbers, spaces, dots, dashes.
                </p>
                <label htmlFor="setup-market" className={`${labelCls} mt-4`}>
                  Home market (optional)
                </label>
                <select
                  id="setup-market"
                  className={inputCls}
                  value={market}
                  onChange={(e) => setMarket(e.target.value)}
                >
                  <option value="">Pick your home market…</option>
                  {HOME_MARKETS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>

                <div className="gold-wash mt-5 rounded-[var(--radius)] p-4">
                  <p className="font-display flex items-center gap-2 font-extrabold">
                    <Icon name="coin" size={18} className="text-[var(--gold)]" />
                    500 starter coins — free on signup
                  </p>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                    League rules: every new player starts
                    with 500 coins. Stake them on duel entries — win a
                    room and the 2× pot lands here. Coins are the
                    league's score-keeping currency; they have no cash
                    value.
                  </p>
                </div>

                {error ? (
                  <p role="alert" className="mono mt-4 rounded-2xl border border-[var(--red)] px-3 py-2.5 text-[13px] text-[var(--red)]">
                    {error}
                  </p>
                ) : null}
                <button
                  type="submit"
                  className="mt-4 w-full rounded-full bg-[var(--accent)] py-4 font-display text-base font-black tracking-wide text-[var(--accent-ink)] uppercase disabled:opacity-40"
                  disabled={completeMut.isPending}
                >
                  {completeMut.isPending
                    ? "Setting up…"
                    : "Claim starter coins & play"}
                </button>
              </form>
            </div>
          ) : null}

          {step === "tour" ? (
            <div className="tab-enter">
              <p className="mono text-[11px] font-bold tracking-[0.18em] text-[var(--accent)] uppercase">
                Step 3 of 3 · The quick tour
              </p>
              <h1 className="font-display mt-1.5 mb-4 text-[32px] leading-tight font-black">
                You're in{handle.trim() ? `, ${handle.trim()}` : ""}
              </h1>
              <HowItWorks onDone={onFinish} doneLabel="Enter League HQ" />
            </div>
          ) : null}
        </main>
      </div>
    </div>
  );
}

// ---------- rookie checklist (Home, until the first loop is done) ----------
// The guided first session after landing on Home: every step is the
// player's real record, and the card removes itself once the loop —
// claim, trade, duel, finish — has actually been played.

function RookieChecklist({
  hasStarter,
  btcTrades,
  duelsCreated,
  duelsFinished,
  go,
  onClaim,
}: {
  hasStarter: boolean;
  btcTrades: number;
  duelsCreated: number;
  duelsFinished: number;
  go: (t: TabKey) => void;
  onClaim: () => void;
}) {
  const steps: Array<{
    label: string;
    detail: string;
    done: boolean;
    cta: string;
    action: () => void;
  }> = [
    {
      label: "Claim your 500 starter coins",
      detail: "Your entry money for duel rooms — free, once.",
      done: hasStarter,
      cta: "Claim",
      action: onClaim,
    },
    {
      label: `Record 3 BTC/USD trades (${Math.min(btcTrades, 3)}/3)`,
      detail: "Duels only score once 3 trades are on your record.",
      done: btcTrades >= 3,
      cta: "Trade",
      action: () => go("trade"),
    },
    {
      label: "Enter your first duel room",
      detail: "Pick a stakes tier, name a bot rival, escrow your wager.",
      done: duelsCreated > 0,
      cta: "Battle",
      action: () => go("battle"),
    },
    {
      label: "Finish a duel and get scored",
      detail: "Auto-score reads your real BTC book — highest score takes the pot.",
      done: duelsFinished > 0,
      cta: "Battle",
      action: () => go("battle"),
    },
  ];
  if (steps.every((s) => s.done)) return null;
  const doneCount = steps.filter((s) => s.done).length;
  return (
    <section className="mt-4">
      <div className={`${cardCls} elev p-4`} style={{ borderColor: "var(--gold-deep)" }}>
        <p className="font-display flex items-center gap-2 font-extrabold">
          <Icon name="flame" size={18} className="text-[var(--gold)]" />
          Rookie checklist
          <span className="mono ml-auto text-xs font-bold text-[var(--dim)]">
            {doneCount}/{steps.length}
          </span>
        </p>
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--surface2)]">
          <div
            className="bar-anim h-full rounded-full"
            style={{ width: `${(doneCount / steps.length) * 100}%`, background: "var(--gold)" }}
          />
        </div>
        <div className="mt-3 space-y-2">
          {steps.map((s) => (
            <div key={s.label} className="flex items-center gap-3">
              <span
                className="grid h-7 w-7 shrink-0 place-items-center rounded-full"
                style={{
                  background: s.done ? "var(--gold)" : "var(--surface2)",
                  color: s.done ? "var(--accent-ink)" : "var(--faint)",
                  boxShadow: "inset 0 0 0 1px var(--border)",
                }}
                aria-hidden
              >
                <Icon name={s.done ? "check" : "lock"} size={13} strokeWidth={2.4} />
              </span>
              <div className="min-w-0 flex-1">
                <p className={`text-sm font-bold ${s.done ? "text-[var(--dim)] line-through" : ""}`}>
                  {s.label}
                </p>
                <p className="break-words text-xs text-[var(--dim)]">{s.detail}</p>
              </div>
              {!s.done ? (
                <button
                  type="button"
                  className="shrink-0 rounded-full bg-[var(--accent)] px-3.5 py-2 font-display text-xs font-black tracking-wide text-[var(--accent-ink)] uppercase"
                  onClick={s.action}
                  aria-label={`${s.cta}: ${s.label}`}
                >
                  {s.cta}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

// ---------- player settings (Profile) ----------
// The stored player card, editable after setup, plus the welcome-tour
// replay. A rejected save keeps the typed values and surfaces the
// server's answer in the app feedback line.

function SettingsSection({
  profile,
  setFeedback,
  refresh,
  onReplayTour,
}: {
  profile: State["profile"];
  setFeedback: (s: string) => void;
  refresh: () => void;
  onReplayTour: () => void;
}) {
  const [handle, setHandle] = useState(profile?.handle ?? "");
  const [market, setMarket] = useState(profile?.home_market ?? "");
  const [handleError, setHandleError] = useState("");
  // If the stored profile changes underneath (e.g. setup finished in
  // another view), adopt it only while the form is untouched.
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (!dirty && profile) {
      setHandle(profile.handle);
      setMarket(profile.home_market);
    }
  }, [profile, dirty]);

  const saveMut = useMutation({
    mutationFn: (args: { handle: string; homeMarket: string }) =>
      api.updateProfile(args),
    onSuccess: (r) => {
      setFeedback(r.message);
      if (r.ok) {
        setDirty(false);
        refresh();
      }
    },
    onError: () =>
      setFeedback("Player card didn't save — your typed values are still in the form; try again."),
  });

  const onSave = (e: FormEvent) => {
    e.preventDefault();
    if (handle.trim().length < 2) {
      setHandleError("Handle needs at least 2 characters — it's the name on your player card.");
      return;
    }
    setHandleError("");
    saveMut.mutate({ handle: handle.trim(), homeMarket: market });
  };

  return (
    <section className="mt-5">
      <SectionTitle right="stored on your player card">Player settings</SectionTitle>
      <form onSubmit={onSave} className={`${cardCls} p-4`}>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="settings-handle" className={labelCls}>
              Player handle
            </label>
            <input
              id="settings-handle"
              className={inputCls}
              {...FIELDS.updateProfile.handle}
              value={handle}
              onChange={(e) => {
                setHandle(e.target.value);
                setDirty(true);
              }}
              autoComplete="nickname"
            />
            {handleError ? (
              <p role="alert" className="mt-1.5 text-xs font-semibold text-[var(--red)]">
                {handleError}
              </p>
            ) : null}
          </div>
          <div>
            <label htmlFor="settings-market" className={labelCls}>
              Home market
            </label>
            <select
              id="settings-market"
              className={inputCls}
              value={market}
              onChange={(e) => {
                setMarket(e.target.value);
                setDirty(true);
              }}
            >
              <option value="">Not set</option>
              {HOME_MARKETS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        </div>
        <p className="mt-2 text-xs text-[var(--dim)]">
          Signed in as {profile?.handle ? profile.handle : "—"} · this edition keeps your
          player card in the app on this device; Google sign-in ships with the mobile build.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="submit"
            className={primaryBtn}
            disabled={saveMut.isPending || !dirty}
          >
            {saveMut.isPending ? "Saving…" : "Save player card"}
          </button>
          <button type="button" className={ghostBtn} onClick={onReplayTour}>
            Replay the welcome tour
          </button>
        </div>
      </form>
    </section>
  );
}

// ---------- main app ----------

type TabKey = "home" | "battle" | "trade" | "league" | "more";

// ---------- tab navigation persistence ----------
// The page itself never scrolls: the SDK shell scrolls a fixed
// inner container ([data-generated-space-root], overflow: auto),
// so every scroll read/reset below targets THAT element —
// window.scrollTo / window.scrollY never move or report it (which
// is why tab switches used to keep the old page's scroll spot).
// The active tab and each tab's scroll position persist in
// localStorage so a refresh reopens the game exactly where the
// player left it: same tab, same scroll position.
const TAB_KEYS: readonly TabKey[] = ["home", "battle", "trade", "league", "more"];
const ACTIVE_TAB_KEY = "ptl:active-tab";
const TAB_SCROLL_KEY = "ptl:tab-scroll";
// The highest Trader Level this device has already seen the player
// at — the level-up moment fires only when the server's derived
// level rises past it, so it plays exactly once per level gained
// and never replays on reload or refetch.
const LEVEL_SEEN_KEY = "ptl:trader-level-seen";

function isTabKey(v: unknown): v is TabKey {
  return typeof v === "string" && (TAB_KEYS as readonly string[]).includes(v);
}

function storedActiveTab(): TabKey {
  try {
    const v = window.localStorage.getItem(ACTIVE_TAB_KEY);
    return isTabKey(v) ? v : "home";
  } catch {
    return "home";
  }
}

function storedScrollMap(): Partial<Record<TabKey, number>> {
  try {
    const raw = window.localStorage.getItem(TAB_SCROLL_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<Record<TabKey, number>> = {};
    for (const k of TAB_KEYS) {
      const n = parsed[k];
      if (typeof n === "number" && Number.isFinite(n) && n > 0) {
        out[k] = Math.round(n);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveScrollMap(map: Partial<Record<TabKey, number>>) {
  try {
    window.localStorage.setItem(TAB_SCROLL_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable (private mode / quota): persistence is a
    // nicety, never a blocker for playing.
  }
}

function scrollContainerEl(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-generated-space-root]");
}

function mainScrollTop(): number {
  const el = scrollContainerEl();
  return el ? el.scrollTop : window.scrollY;
}

function setMainScrollTop(y: number) {
  const el = scrollContainerEl();
  if (el) el.scrollTop = y;
  else window.scrollTo({ top: y });
}

export function App() {
  const queryClient = useQueryClient();
  const [feedback, setFeedback] = useState<string>("");
  // Spring-in toast for success confirmations (trades, duel finishes);
  // errors keep using the persistent feedback line above the tabs.
  const [toast, setToast] = useState<{ id: number; message: string } | null>(null);
  const toastTimer = useRef<number | null>(null);
  const showToast = (message: string) => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), message });
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
  };
  // The app bar condenses (shorter, blurred) once the player scrolls.
  // Scroll events are captured at the window in the capture phase so
  // scrolls of the inner container (which do not bubble) are seen,
  // and the position is read from that container.
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const onScroll = () => setScrolled(mainScrollTop() > 16);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => window.removeEventListener("scroll", onScroll, { capture: true });
  }, []);
  // Mobile-app shell: exactly one tab screen is shown at a time, like
  // a phone app — no long dashboard scroll. The tab restores from
  // localStorage so a refresh stays on the page the player was on
  // instead of dropping back to Home.
  const [tab, setTab] = useState<TabKey>(storedActiveTab);
  const tabRef = useRef(tab);
  const prevTabRef = useRef<TabKey | null>(null);
  const scrollMapRef = useRef<Partial<Record<TabKey, number>> | null>(null);
  if (scrollMapRef.current === null) {
    scrollMapRef.current = storedScrollMap();
  }
  const scrollRestoreDoneRef = useRef(false);
  const loadOnboardedRef = useRef<boolean | null>(null);
  const inGameRef = useRef(false);

  // Persist the active tab on every change, and land every real tab
  // switch at the very top of the new page. The reset runs in this
  // effect — AFTER the new tab's content has rendered — against the
  // container that actually scrolls. The first commit is exempt:
  // its tab came from storage (a refresh), and its scroll position
  // is restored by the refresh-restore effect further below instead
  // of being forced to the top.
  useEffect(() => {
    tabRef.current = tab;
    try {
      window.localStorage.setItem(ACTIVE_TAB_KEY, tab);
    } catch {
      // Storage unavailable: the tab simply won't survive a refresh.
    }
    if (prevTabRef.current === null) {
      prevTabRef.current = tab;
      return;
    }
    if (prevTabRef.current === tab) return;
    prevTabRef.current = tab;
    // The switched-to tab starts fresh at the top, so forget any
    // scroll position an earlier visit saved for it.
    if (scrollMapRef.current) {
      delete scrollMapRef.current[tab];
      saveScrollMap(scrollMapRef.current);
    }
    setMainScrollTop(0);
    const raf = requestAnimationFrame(() => setMainScrollTop(0));
    return () => cancelAnimationFrame(raf);
  }, [tab]);

  // Keep each tab's scroll position saved as the player scrolls, so
  // a refresh can put the restored tab back where it was. Positions
  // are only recorded while the game screen is up (never during the
  // first-run flow), and flushed on pagehide so a refresh never
  // loses the last position to the rAF throttle.
  useEffect(() => {
    try {
      window.history.scrollRestoration = "manual";
    } catch {
      // Older engines: our own restore below still applies.
    }
    let raf = 0;
    const record = () => {
      raf = 0;
      if (!inGameRef.current) return;
      const map = (scrollMapRef.current ??= {});
      const y = mainScrollTop();
      if (y > 0) map[tabRef.current] = Math.round(y);
      else delete map[tabRef.current];
      saveScrollMap(map);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(record);
    };
    const flush = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      record();
      try {
        window.localStorage.setItem(ACTIVE_TAB_KEY, tabRef.current);
      } catch {
        // Storage unavailable — nothing to flush.
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);
  const [challengeReq, setChallengeReq] = useState<{
    name: string;
    nonce: number;
  } | null>(null);
  const [wagerReq, setWagerReq] = useState<{ wager: number; nonce: number } | null>(null);
  // New-player flow: shown until the stored profile says onboarding
  // is done. flowDone dismisses it the moment the tour's last button
  // is tapped (the refetch then confirms from the record).
  const [flowDone, setFlowDone] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  // Avatar picker bottom sheet (opened from the Profile player card).
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  // Detail sheets (room / player card / badge / trophy): ONE state
  // for all of them, so a rapid double-tap can only ever show one
  // sheet — opening a second target replaces the first.
  const [detailSheet, setDetailSheet] = useState<DetailSheet | null>(null);
  // Whether the stored profile was already onboarded when this
  // session first loaded — snapshotted once, so finishing setup
  // mid-flow doesn't yank the player out before the tour step.
  const startedOnboarded = useRef<boolean | null>(null);

  const state = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
    // Near-realtime feel (Week 4 equivalent): the board refreshes itself
    // every 15 seconds so a live duel screen stays current without a
    // manual reload. True Socket.io rooms are the mobile app's job.
    refetchInterval: 15000,
    // A single transient failure must never strand the player on an
    // error screen: retry with backoff, and keep showing the last good
    // state if a background refresh fails.
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["state"] });
    // A finished duel is a league event the moment it lands — the
    // League activity feed re-derives from the same refresh.
    queryClient.invalidateQueries({ queryKey: ["leagueActivity"] });
    // Any trade can dissolve the bracket server-side (it guards the
    // exact position it was set against) — re-read it with every
    // refresh so its chart lines clear the moment it's gone.
    queryClient.invalidateQueries({ queryKey: ["bracket"] });
    // Every game action (trade, duel, quest, quiz) can move XP —
    // re-derive the Trader Level with every refresh so the ring,
    // the badges, and the level-up moment track the real record.
    queryClient.invalidateQueries({ queryKey: ["traderLevel"] });
    // A settled daily pick pays coins and lands in the activity
    // feed — re-read the pick state with every refresh too.
    queryClient.invalidateQueries({ queryKey: ["dailyPick"] });
  };

  // Refresh restore: once the game screen is actually up (state
  // loaded and the player was already onboarded when this load
  // began), put the restored tab back at the scroll position it had
  // when the page was left. Attempts repeat briefly because the
  // tab's content (quest rows, charts) keeps growing the page for a
  // moment after first paint; an attempt never pulls the player
  // back down past a spot they have already scrolled beyond. A
  // player still in the first-run flow gets no restore — the flow
  // owns the screen — and finishing setup in-session starts the
  // game at the top.
  useEffect(() => {
    if (!state.isSuccess || !state.data) return;
    if (loadOnboardedRef.current === null) {
      loadOnboardedRef.current = state.data.profile?.onboarded ?? false;
    }
    const onboardedNow = (state.data.profile?.onboarded ?? false) || flowDone;
    inGameRef.current = onboardedNow;
    if (scrollRestoreDoneRef.current) return;
    if (!onboardedNow) return;
    scrollRestoreDoneRef.current = true;
    if (!loadOnboardedRef.current) {
      setMainScrollTop(0);
      return;
    }
    const y = scrollMapRef.current?.[tabRef.current] ?? 0;
    if (y <= 0) return;
    const attempt = () => {
      if (mainScrollTop() <= y) setMainScrollTop(y);
    };
    requestAnimationFrame(attempt);
    for (const ms of [80, 250, 600]) {
      window.setTimeout(attempt, ms);
    }
  });

  // Daily quests + streak (Home only): the server derives the board,
  // the progress, and the streak from the real trade/duel record, so
  // this query is the only source the flame, the quests row, and the
  // quest sheet read. Refreshes on the same 15s cadence as the board.
  const questState = useQuery({
    queryKey: ["questState"],
    queryFn: () => api.getQuestState({}),
    enabled: state.isSuccess,
    refetchInterval: 15000,
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });
  const refreshQuests = () =>
    queryClient.invalidateQueries({ queryKey: ["questState"] });

  // Pattern Hunter (Home only): the server builds today's three
  // rounds from real Coinbase candles and owns the answers and the
  // rewards — this query is the only source the Home row and the
  // quiz sheet read. A slower cadence than the board: the day's quiz
  // changes only when the player answers (the answer flow refreshes
  // it) or at midnight.
  const patternState = useQuery({
    queryKey: ["patternHunter"],
    queryFn: () => api.getPatternState({ includeReveal: true }),
    enabled: state.isSuccess,
    refetchInterval: 60000,
    retry: 2,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });
  const refreshPattern = () =>
    queryClient.invalidateQueries({ queryKey: ["patternHunter"] });

  // Daily Direction Pick (Home only): the server owns the pick
  // window (before noon Detroit), the one-pick-per-day rule, and
  // settlement against the real Coinbase midnight prices — this
  // query is the only source the Home row and the pick sheet read.
  // Reading it can settle a due pick (and pay its 10 coins), so it
  // refreshes on the board's cadence and after every pick.
  const dailyPickQ = useQuery({
    queryKey: ["dailyPick"],
    queryFn: () => api.getDailyPick({}),
    enabled: state.isSuccess,
    refetchInterval: 60000,
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });
  const dailyPick: DailyPickState | null = dailyPickQ.data?.ok
    ? dailyPickQ.data
    : null;
  const refreshDailyPick = () =>
    queryClient.invalidateQueries({ queryKey: ["dailyPick"] });

  // Setup of the Day (Home only): the server derives today's one
  // BTC idea from the real Coinbase candles that closed before
  // midnight Detroit and the player's live indicator settings —
  // this query is the only source the Home row and the setup sheet
  // read. Read-only end to end: the action writes nothing, and
  // copying the levels to the chart (below) is local state only.
  const setupQ = useQuery({
    queryKey: ["dailySetup"],
    queryFn: () => api.getDailySetup({}),
    enabled: state.isSuccess,
    refetchInterval: 60000,
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });
  const dailySetup: DailySetupState | null = setupQ.data?.ok
    ? setupQ.data
    : null;

  // The setup levels the player copied onto their Trade chart.
  // Persisted locally with their day key so a refresh keeps the
  // lines; the chart only receives them while the server's setup
  // is for the same Detroit day (activeChartSetup), so a new day
  // starts with a clean chart and yesterday's levels are never
  // tradeable after the fact.
  const [chartSetup, setChartSetup] = useState<ChartSetupLevels | null>(() => {
    try {
      const raw = localStorage.getItem("ptl:chart-setup");
      if (!raw) return null;
      const p = JSON.parse(raw) as ChartSetupLevels;
      return p &&
        typeof p.dayKey === "string" &&
        (p.bias === "long" || p.bias === "short") &&
        [p.entryLow, p.entryHigh, p.stop, p.target].every(
          (n) => typeof n === "number" && Number.isFinite(n),
        )
        ? p
        : null;
    } catch {
      return null;
    }
  });
  const saveChartSetup = (s: ChartSetupLevels | null) => {
    setChartSetup(s);
    try {
      if (s) localStorage.setItem("ptl:chart-setup", JSON.stringify(s));
      else localStorage.removeItem("ptl:chart-setup");
    } catch {
      // Storage unavailable — the lines live in state for the session.
    }
  };
  const activeChartSetup: ChartSetupLevels | null =
    chartSetup && dailySetup && chartSetup.dayKey === dailySetup.day_key
      ? chartSetup
      : null;
  const copySetupToChart = (s: DailySetup) => {
    if (!dailySetup) return;
    saveChartSetup({
      dayKey: dailySetup.day_key,
      bias: s.bias,
      entryLow: s.entry_low,
      entryHigh: s.entry_high,
      stop: s.stop,
      target: s.target,
    });
    setDetailSheet(null);
    go("trade");
    showToast(
      "Setup copied to your chart — the entry zone, stop and target are drawn as lines. Nothing was bought, sold, or ordered.",
    );
  };
  const moveChartSetupLine = (
    which: "entryLow" | "entryHigh" | "stop" | "target",
    level: number,
  ) => {
    setChartSetup((prev) => {
      if (!prev) return prev;
      const next = { ...prev, [which]: level };
      // Moving one zone edge past the other swaps them — the zone
      // stays a zone, ordered low → high.
      if (next.entryLow > next.entryHigh) {
        const t = next.entryLow;
        next.entryLow = next.entryHigh;
        next.entryHigh = t;
      }
      try {
        localStorage.setItem("ptl:chart-setup", JSON.stringify(next));
      } catch {
        // State still updates; only the refresh-persistence is lost.
      }
      return next;
    });
  };

  // League activity feed (League only): the server derives every
  // entry from the real record — duel results, standings rank
  // changes, badge and trophy unlocks, streak milestones — so this
  // query is the only source the League Activity row and its sheet
  // read. Refreshes on the board's cadence, and instantly whenever
  // a game action refreshes state (see refresh above).
  const leagueActivity = useQuery({
    queryKey: ["leagueActivity"],
    queryFn: () => api.getLeagueActivity({}),
    enabled: state.isSuccess,
    refetchInterval: 15000,
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });
  const leagueFeed = leagueActivity.data?.entries ?? [];

  // Trader Level + XP (Profile identity): the server derives XP and
  // level from the real record on every read and records any ladder
  // unlocks earned — this query is the only source the progress
  // ring, the avatar level badges, the levels sheet, and the
  // level-up moment read. Same 15s cadence as the board, plus an
  // instant re-derive on every refresh() above.
  const traderLevelQ = useQuery({
    queryKey: ["traderLevel"],
    queryFn: () => api.getTraderLevel({}),
    enabled: state.isSuccess,
    refetchInterval: 15000,
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });
  const traderLevel: TraderLevel | null = traderLevelQ.data?.ok
    ? traderLevelQ.data
    : null;

  // ---------- price alert watcher ----------
  // Alerts live server-side (they survive reload); this watcher is
  // the only thing that evaluates them, and it evaluates them ONLY
  // against the live Coinbase BTC/USD spot price (getBtcSpot —
  // read-only, changes no game state). Each alert gets a baseline:
  // the first live price seen after the alert appears. A fire needs
  // a real crossing from the baseline's side of the level, and the
  // server claim (firePriceAlert deletes the row) is what makes it
  // exactly-once — the toast shows only when the claim wins, so a
  // second evaluation, tab, or reload can never fire it again.
  const priceAlertsQ = useQuery({
    queryKey: ["priceAlerts"],
    queryFn: () => api.getPriceAlerts({}),
    enabled: state.isSuccess,
    refetchInterval: 15000,
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });
  const activeAlerts = priceAlertsQ.data?.alerts ?? [];
  // Limit orders share the alert watcher's rails: stored server-side,
  // evaluated ONLY against the same live Coinbase spot reads.
  const limitOrdersQ = useQuery({
    queryKey: ["limitOrders"],
    queryFn: () => api.getLimitOrders({}),
    enabled: state.isSuccess,
    refetchInterval: 15000,
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });
  const activeOrders = limitOrdersQ.data?.orders ?? [];
  // The OCO bracket shares the same rails: stored server-side,
  // evaluated ONLY against the same live Coinbase spot reads.
  const bracketQ = useQuery({
    queryKey: ["bracket"],
    queryFn: () => api.getBracket({}),
    enabled: state.isSuccess,
    refetchInterval: 15000,
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });
  const activeBracket = bracketQ.data?.bracket ?? null;
  const spotQ = useQuery({
    queryKey: ["btcSpot"],
    queryFn: () => api.getBtcSpot({}),
    enabled: state.isSuccess && (activeAlerts.length > 0 || activeOrders.length > 0 || activeBracket != null),
    refetchInterval: 10000,
    retry: 2,
  });
  const alertBaselineRef = useRef<Map<number, number>>(new Map());
  const alertFiringRef = useRef<Set<number>>(new Set());
  const liveSpot = spotQ.data?.ok ? spotQ.data.price : null;
  useEffect(() => {
    if (liveSpot == null) return;
    const baselines = alertBaselineRef.current;
    const liveIds = new Set(activeAlerts.map((a) => a.id));
    for (const id of [...baselines.keys()]) {
      if (!liveIds.has(id)) baselines.delete(id);
    }
    for (const a of activeAlerts) {
      const prev = baselines.get(a.id);
      baselines.set(a.id, liveSpot);
      if (prev == null || prev === liveSpot) continue;
      if (!crossedLevel(prev, liveSpot, a)) continue;
      if (alertFiringRef.current.has(a.id)) continue;
      alertFiringRef.current.add(a.id);
      baselines.delete(a.id);
      void api
        .firePriceAlert({ id: a.id })
        .then((r) => {
          if (r.fired && r.level != null && r.direction != null) {
            showToast(
              `Price alert — BTC crossed ${r.direction} through $${fmtPrice(r.level)} (live $${fmtPrice(liveSpot)}). Alert cleared.`,
            );
          }
          queryClient.invalidateQueries({ queryKey: ["priceAlerts"] });
        })
        .catch(() => {
          // Claim didn't land (offline?): restore the baseline so a
          // later read can retry the crossing — and never toast a
          // fire the server didn't confirm.
          baselines.set(a.id, prev);
        })
        .finally(() => {
          alertFiringRef.current.delete(a.id);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveSpot, activeAlerts]);

  // ---------- limit order watcher ----------
  // Same discipline as the alert watcher: each order gets a baseline
  // (the first live spot seen after it appears) and a touch needs a
  // real crossing into the level. The claim goes to fillLimitOrder,
  // which re-fetches the live spot server-side, re-checks the touch
  // against its own read, and executes the trade in the same call —
  // so the fill price is always the server's fresh live price, never
  // this watcher's possibly-stale read. filled and cancelled both
  // toast the server's message verbatim (a cancel explains itself);
  // a not-yet-touched answer restores the baseline so the next
  // crossing read retries the claim.
  const orderBaselineRef = useRef<Map<number, number>>(new Map());
  const orderFiringRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    if (liveSpot == null) return;
    const baselines = orderBaselineRef.current;
    const liveIds = new Set(activeOrders.map((o) => o.id));
    for (const id of [...baselines.keys()]) {
      if (!liveIds.has(id)) baselines.delete(id);
    }
    for (const o of activeOrders) {
      const prev = baselines.get(o.id);
      baselines.set(o.id, liveSpot);
      if (prev == null || prev === liveSpot) continue;
      if (!touchedLevel(prev, liveSpot, o)) continue;
      if (orderFiringRef.current.has(o.id)) continue;
      orderFiringRef.current.add(o.id);
      baselines.delete(o.id);
      void api
        .fillLimitOrder({ id: o.id })
        .then((r) => {
          if (r.filled || r.cancelled) {
            showToast(r.message);
            queryClient.invalidateQueries({ queryKey: ["state"] });
          } else {
            // The server's own live read hasn't touched the level
            // yet — restore the baseline so a later read can retry
            // the crossing, and never toast an unconfirmed fill.
            baselines.set(o.id, prev);
          }
          queryClient.invalidateQueries({ queryKey: ["limitOrders"] });
        })
        .catch(() => {
          baselines.set(o.id, prev);
        })
        .finally(() => {
          orderFiringRef.current.delete(o.id);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveSpot, activeOrders]);

  // ---------- OCO bracket watcher ----------
  // Same discipline as the order watcher: the bracket gets a
  // baseline (the first live spot seen after it appears) and a leg
  // touches only on a real crossing INTO its level — take-profit on
  // a cross up to at-or-above it, stop-loss on a cross down to
  // at-or-below it — so a bracket never fires off the price it was
  // set at. The claim goes to fillBracketLeg, which re-fetches the
  // live spot server-side, re-checks the named leg's touch, closes
  // the whole position, and deletes the bracket in the same call —
  // so the other leg is cancelled by the same step and can never
  // fill, and the position can never close twice. filled and
  // cancelled both toast the server's message verbatim; a
  // not-yet-touched answer restores the baseline so the next
  // crossing read retries the claim.
  const bracketBaselineRef = useRef<{ id: number; price: number } | null>(null);
  const bracketFiringRef = useRef(false);
  useEffect(() => {
    if (liveSpot == null) return;
    const b = activeBracket;
    if (!b) {
      bracketBaselineRef.current = null;
      return;
    }
    const base = bracketBaselineRef.current;
    if (!base || base.id !== b.id) {
      bracketBaselineRef.current = { id: b.id, price: liveSpot };
      return;
    }
    const prev = base.price;
    bracketBaselineRef.current = { id: b.id, price: liveSpot };
    if (prev === liveSpot || bracketFiringRef.current) return;
    const leg: "take_profit" | "stop_loss" | null =
      prev < b.take_profit && liveSpot >= b.take_profit
        ? "take_profit"
        : prev > b.stop_loss && liveSpot <= b.stop_loss
          ? "stop_loss"
          : null;
    if (!leg) return;
    bracketFiringRef.current = true;
    bracketBaselineRef.current = null;
    void api
      .fillBracketLeg({ id: b.id, leg })
      .then((r) => {
        if (r.filled || r.cancelled) {
          showToast(r.message);
          queryClient.invalidateQueries({ queryKey: ["state"] });
        } else {
          // The server's own live read hasn't touched the leg yet —
          // restore the baseline so a later read can retry the
          // crossing, and never toast an unconfirmed fill.
          bracketBaselineRef.current = { id: b.id, price: prev };
        }
        queryClient.invalidateQueries({ queryKey: ["bracket"] });
      })
      .catch(() => {
        bracketBaselineRef.current = { id: b.id, price: prev };
      })
      .finally(() => {
        bracketFiringRef.current = false;
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveSpot, activeBracket]);

  // ---------- indicator alert watcher ----------
  // Indicator alerts live server-side like price alerts; each row
  // carries the indicator settings bound when it was set. This
  // watcher is the only thing that evaluates them, and it evaluates
  // them ONLY against the real Coinbase hourly candles — the same
  // 300-candle set the Trade chart warms its indicators on, fetched
  // read-only through getBtcCandles — computed with each alert's
  // BOUND settings (indicatorAlertValue), never the player's
  // current chart settings. Each alert gets a baseline: the first
  // computed value seen after the alert appears. A fire needs a
  // real crossing from the baseline's side of the line, and the
  // server claim (fireIndicatorAlert deletes the row) is what makes
  // it exactly-once — the toast shows only when the claim wins and
  // carries the server's message, composed from the stored bound
  // settings, so a second evaluation, tab, or reload can never
  // fire it again.
  const indicatorAlertsQ = useQuery({
    queryKey: ["indicatorAlerts"],
    queryFn: () => api.getIndicatorAlerts({}),
    enabled: state.isSuccess,
    refetchInterval: 15000,
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
  });
  const activeIndAlerts = indicatorAlertsQ.data?.alerts ?? [];
  const indAlertCandlesQ = useQuery({
    queryKey: ["candles", "24H", 300],
    queryFn: () => api.getBtcCandles({ range: "24H", limit: 300 }),
    enabled: state.isSuccess && activeIndAlerts.length > 0,
    refetchInterval: 30_000,
    retry: 2,
  });
  const indAlertCandles: Candle[] = indAlertCandlesQ.data?.ok
    ? indAlertCandlesQ.data.candles
    : [];
  const indAlertBaselineRef = useRef<Map<number, number>>(new Map());
  const indAlertFiringRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    if (indAlertCandles.length === 0) return;
    const closes = indAlertCandles.map((c) => c.close);
    const baselines = indAlertBaselineRef.current;
    const liveIds = new Set(activeIndAlerts.map((a) => a.id));
    for (const id of [...baselines.keys()]) {
      if (!liveIds.has(id)) baselines.delete(id);
    }
    for (const a of activeIndAlerts) {
      const now = indicatorAlertValue(closes, a);
      if (now == null) continue;
      const prev = baselines.get(a.id);
      baselines.set(a.id, now);
      if (prev == null || prev === now) continue;
      const direction = indicatorCrossed(prev, now, a);
      if (!direction) continue;
      if (indAlertFiringRef.current.has(a.id)) continue;
      indAlertFiringRef.current.add(a.id);
      baselines.delete(a.id);
      const isRsi = a.kind === "rsi_cross_30" || a.kind === "rsi_cross_70";
      void api
        .fireIndicatorAlert({ id: a.id, direction, value: isRsi ? now : null })
        .then((r) => {
          if (r.fired && r.message) showToast(r.message);
          queryClient.invalidateQueries({ queryKey: ["indicatorAlerts"] });
        })
        .catch(() => {
          // Claim didn't land (offline?): restore the baseline so a
          // later candle read can retry the crossing — and never
          // toast a fire the server didn't confirm.
          baselines.set(a.id, prev);
        })
        .finally(() => {
          indAlertFiringRef.current.delete(a.id);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [indAlertCandles, activeIndAlerts]);

  // ---------- duel moments watcher ----------
  // The VS intro and the victory burst fire off REAL duel-record
  // transitions observed in getState: open → active starts the
  // face-off; → completed with winner "you" fires the burst over
  // that duel's result card. The first state load only seeds the
  // status map, so a duel that was already live (or a win already
  // on the record) never triggers a moment — and each duel id is
  // consumed the first time its transition is seen, so a moment
  // plays exactly once and never replays on re-open, tab switch,
  // or the 15s refetch. A loss consumes silently (no celebration).
  // Reduced motion skips both moments instantly (never mounted).
  const reducedMotion = usePrefersReducedMotion();
  const [vsIntro, setVsIntro] = useState<Duel | null>(null);
  const [celebrationDuelId, setCelebrationDuelId] = useState<number | null>(null);
  const duelStatusRef = useRef<Map<number, string> | null>(null);
  const vsShownRef = useRef<Set<number>>(new Set());
  const celebratedRef = useRef<Set<number>>(new Set());
  const vsTimer = useRef<number | null>(null);
  const celebTimer = useRef<number | null>(null);
  // A moment whose transition lands while the player is off the
  // Battle tab is QUEUED here (its duel id is already consumed, so
  // it can still only ever play once) and fired on arrival at
  // Battle — never silently dropped, never replayed.
  const pendingVsRef = useRef<Duel | null>(null);
  const pendingCelebRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (vsTimer.current) window.clearTimeout(vsTimer.current);
      if (celebTimer.current) window.clearTimeout(celebTimer.current);
    },
    [],
  );
  const fireVsIntro = (d: Duel) => {
    if (vsTimer.current) window.clearTimeout(vsTimer.current);
    setVsIntro(d);
    vsTimer.current = window.setTimeout(() => setVsIntro(null), 1200);
  };
  const fireCelebration = (duelId: number) => {
    if (celebTimer.current) window.clearTimeout(celebTimer.current);
    setCelebrationDuelId(duelId);
    celebTimer.current = window.setTimeout(() => setCelebrationDuelId(null), 1350);
  };
  const duelsNow = state.data?.duels;
  useEffect(() => {
    if (!duelsNow) return;
    const prevMap = duelStatusRef.current;
    if (prevMap === null) {
      duelStatusRef.current = new Map(duelsNow.map((d) => [d.id, d.status]));
      return;
    }
    for (const d of duelsNow) {
      const prev = prevMap.get(d.id);
      prevMap.set(d.id, d.status);
      if (prev === d.status) continue;
      // A duel that goes live: the bot accepted (open → active), or
      // a brand-new duel first observed already live.
      if (
        d.status === "active" &&
        (prev === "open" || prev === undefined) &&
        !vsShownRef.current.has(d.id)
      ) {
        vsShownRef.current.add(d.id);
        if (!reducedMotion) {
          if (tab === "battle") fireVsIntro(d);
          else pendingVsRef.current = d;
        }
      }
      // A duel that finishes: celebrate a win exactly once; a loss
      // is consumed with no celebration (red DEFEAT card as always).
      if (d.status === "completed" && prev !== "completed") {
        if (d.winner === "you" && !celebratedRef.current.has(d.id)) {
          celebratedRef.current.add(d.id);
          if (!reducedMotion) {
            if (tab === "battle") fireCelebration(d.id);
            else pendingCelebRef.current = d.id;
          }
        }
      }
    }
    // tab / reducedMotion are read at transition time only; the
    // status map makes re-runs transition-free.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duelsNow]);
  // Queued moments fire the moment the player arrives on Battle
  // (the result card / live room only exist there). Reduced motion
  // drops a queued moment instead of playing it late.
  useEffect(() => {
    if (tab !== "battle") return;
    if (reducedMotion) {
      pendingVsRef.current = null;
      pendingCelebRef.current = null;
      return;
    }
    if (pendingVsRef.current) {
      const d = pendingVsRef.current;
      pendingVsRef.current = null;
      fireVsIntro(d);
    }
    if (pendingCelebRef.current != null) {
      const id = pendingCelebRef.current;
      pendingCelebRef.current = null;
      fireCelebration(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, reducedMotion]);

  // ---------- level-up moment ----------
  // The server's derived Trader Level is watched against the highest
  // level this device has already seen (localStorage): the first
  // read only seeds the marker, so a level earned before this
  // session never "levels up" retroactively; when the derived level
  // rises past the marker, the marker moves first (the moment can
  // never replay on refetch, tab switch, or reload) and the moment
  // plays once — the overlay normally, a toast under reduced motion
  // (the overlay's animation is disabled there, so the fact is
  // delivered as text instead). The unlock the new level granted is
  // named from the same server response.
  const [levelUp, setLevelUp] = useState<TraderLevel | null>(null);
  const levelSeenRef = useRef<number | null>(null);
  const levelTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (levelTimer.current) window.clearTimeout(levelTimer.current);
    },
    [],
  );
  const traderLevelNow = traderLevelQ.data;
  useEffect(() => {
    if (!traderLevelNow?.ok) return;
    if (levelSeenRef.current === null) {
      let stored: number | null = null;
      try {
        const raw = window.localStorage.getItem(LEVEL_SEEN_KEY);
        if (raw != null) {
          const n = Number(raw);
          if (Number.isFinite(n) && n >= 1) stored = Math.floor(n);
        }
      } catch {
        // Storage unavailable: the in-memory marker still applies.
      }
      levelSeenRef.current = stored ?? traderLevelNow.level;
      if (stored === null) {
        try {
          window.localStorage.setItem(LEVEL_SEEN_KEY, String(traderLevelNow.level));
        } catch {
          // Storage unavailable — nothing to persist.
        }
      }
    }
    if (traderLevelNow.level <= levelSeenRef.current) return;
    levelSeenRef.current = traderLevelNow.level;
    try {
      window.localStorage.setItem(LEVEL_SEEN_KEY, String(traderLevelNow.level));
    } catch {
      // Storage unavailable — the moment still plays this once.
    }
    if (reducedMotion) {
      const rung = traderLevelNow.ladder.find(
        (r) => r.level === traderLevelNow.level,
      );
      showToast(
        `Level up — you're now Level ${traderLevelNow.level} ${traderLevelNow.level_name}${rung?.unlock_item_name ? ` · Unlocked: ${rung.unlock_item_name} (free, in Customize)` : ""}`,
      );
      return;
    }
    if (levelTimer.current) window.clearTimeout(levelTimer.current);
    setLevelUp(traderLevelNow);
    levelTimer.current = window.setTimeout(() => setLevelUp(null), 2650);
    // showToast is stable enough for this purpose; the marker makes
    // re-runs transition-free.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [traderLevelNow, reducedMotion]);

  const go = (t: TabKey) => {
    if (t === tab) {
      // Tapping the already-active tab scrolls its page back to the
      // top (standard app behavior) and forgets the mid-page
      // position saved for it, so a later refresh lands at the top
      // too.
      if (scrollMapRef.current) {
        delete scrollMapRef.current[t];
        saveScrollMap(scrollMapRef.current);
      }
      setMainScrollTop(0);
      requestAnimationFrame(() => setMainScrollTop(0));
      return;
    }
    // Switching tabs: the tab-change effect resets the scroll
    // container to the top once the new tab has rendered.
    setTab(t);
  };
  const scrollToCreate = () =>
    window.setTimeout(
      () =>
        document
          .getElementById("create-duel")
          ?.scrollIntoView({ behavior: "smooth", block: "start" }),
      80,
    );
  const challengeRival = (name: string) => {
    setChallengeReq({ name, nonce: Date.now() });
    go("battle");
    scrollToCreate();
  };
  const startDuelFlow = () => {
    go("battle");
    scrollToCreate();
  };
  const pickTier = (wager: number) => {
    setWagerReq({ wager, nonce: Date.now() });
    scrollToCreate();
  };

  const importMut = useMutation({
    mutationFn: () => api.importPrototype({}),
    onSuccess: (r) => {
      setFeedback(r.message);
      refresh();
    },
  });

  if (state.isPending) {
    // Skeleton at the Home layout's exact dimensions — no blank flash,
    // no layout jump when the real state lands.
    return (
      <div className="min-h-screen bg-[var(--bg)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <main className="mx-auto w-full max-w-[430px] px-4 pt-4" role="status" aria-label="Loading the league">
          <div className="flex items-center gap-2.5">
            <div className="skeleton h-[38px] w-[38px] rounded-full" />
            <div className="flex-1">
              <div className="skeleton h-3.5 w-32 rounded-full" />
              <div className="skeleton mt-1.5 h-3 w-24 rounded-full" />
            </div>
            <div className="skeleton h-8 w-20 rounded-full" />
          </div>
          <div className="skeleton mt-4 h-56 rounded-[var(--radius)]" />
          <div className="skeleton mt-4 h-24 rounded-[var(--radius)]" />
          <div className="skeleton mt-4 h-40 rounded-[var(--radius)]" />
        </main>
      </div>
    );
  }

  if (!state.data) {
    return (
      <div className="min-h-screen bg-[var(--bg)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <main className="px-4 py-16 text-center">
          <p className="text-[var(--red)]">Couldn't load the league.</p>
          <button
            type="button"
            className={`${ghostBtn} mt-4`}
            onClick={() => state.refetch()}
          >
            Retry
          </button>
        </main>
      </div>
    );
  }

  const data = state.data;
  const isEmpty =
    data.positions.length === 0 &&
    data.signals.length === 0 &&
    data.milestones.length === 0;

  // The player's identity comes from the stored player card; until
  // setup completes, the new-player flow owns the screen.
  const displayName = data.profile?.handle?.trim() ? data.profile.handle : "Kass";
  // The player's illustrated avatar + ring, stored on the player
  // card; defaults match the server defaults for a fresh card.
  const myAvatarId = avatarById(data.profile?.avatar_id).id;
  const myRingId = data.profile?.ring_color ?? "lime";
  const myRingHex = ringHex(myRingId);
  if (startedOnboarded.current === null) {
    startedOnboarded.current = data.profile?.onboarded ?? false;
  }
  const onboarded = startedOnboarded.current || flowDone;

  if (!onboarded) {
    return (
      <Onboarding
        data={data}
        onSetupSaved={(msg) => {
          setFeedback(msg);
          refresh();
        }}
        onFinish={() => setFlowDone(true)}
      />
    );
  }

  // One-money bankroll (coins only): free coins in the wallet plus the
  // current coin value of the open BTC position. 1 coin of position
  // value = qty x BTC price in dollars, numerically — the BTC market
  // price itself stays in dollars (market data), everything the
  // player OWNS is counted in coins.
  const btcPosition = data.positions.find(
    (p) => p.symbol.toUpperCase() === "BTC",
  );
  const inBtcCoins = btcPosition
    ? btcPosition.qty * btcPosition.current_price
    : 0;
  const coinsIn = btcPosition ? btcPosition.qty * btcPosition.avg_cost : 0;
  const posPlCoins = inBtcCoins - coinsIn;
  const posPlPct = coinsIn > 0 ? (posPlCoins / coinsIn) * 100 : 0;
  const bankrollCoins = data.wallet.balance + inBtcCoins;
  const duelWins = data.duels.filter(
    (d) => d.status === "completed" && d.winner === "you",
  ).length;
  const duelLosses = data.duels.filter(
    (d) => d.status === "completed" && d.winner === "opponent",
  ).length;
  const completedDuels = duelWins + duelLosses;
  const winRate = completedDuels > 0 ? (duelWins / completedDuels) * 100 : 0;
  const btcTrades = data.trades.filter(
    (t) => t.symbol.toUpperCase() === "BTC",
  ).length;
  const tier = tierOf(data.wallet.mmr);
  const liveDuelCount = data.duels.filter(
    (d) => d.status === "open" || d.status === "active",
  ).length;
  // The pinned scoreboard's carousel: live duels first, then open
  // rooms, newest first within each group (getState returns duels
  // newest-first already).
  const activeDuels = [
    ...data.duels.filter((d) => d.status === "active"),
    ...data.duels.filter((d) => d.status === "open"),
  ];
  const duelSheetDuel =
    detailSheet?.kind === "duel"
      ? data.duels.find((d) => d.id === detailSheet.duelId)
      : undefined;
  // The rookie loop is done when every checklist step is earned;
  // Home then swaps the checklist for the Featured Rooms block, so
  // the screen always carries exactly one of the two.
  const hasStarterGrant = data.walletTxns.some(
    (t) => t.type === "starter_grant",
  );
  const rookieDone =
    hasStarterGrant &&
    btcTrades >= 3 &&
    data.duels.length > 0 &&
    completedDuels > 0;
  const badges = badgesOf({
    wins: duelWins,
    completed: completedDuels,
    winRate,
    btcTrades,
    balance: data.wallet.balance,
    mmr: data.wallet.mmr,
  });

  return (
    <div className="min-h-screen bg-black text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      {/* Phone column: full-bleed on a phone; on wider screens it sits
          centered at phone width like the app it previews. */}
      <div className="relative mx-auto flex min-h-screen w-full max-w-[430px] flex-col bg-[var(--bg)] sm:border-x sm:border-[var(--border)]">
        {/* ===== APP BAR — condenses with a blur backdrop on scroll ===== */}
        <header
          className="sticky top-0 z-30 border-b border-[var(--border)]"
          style={{
            background: scrolled ? "rgba(5,5,7,0.82)" : "var(--bg)",
            backdropFilter: scrolled ? "blur(14px)" : "none",
            WebkitBackdropFilter: scrolled ? "blur(14px)" : "none",
            transition: "background-color 220ms ease",
          }}
        >
          <div
            className="flex items-center gap-2.5 px-4"
            style={{ height: scrolled ? 46 : 56, transition: "height 220ms cubic-bezier(0.32,0.72,0,1)" }}
          >
            <span style={{ transform: scrolled ? "scale(0.88)" : "scale(1)", transition: "transform 220ms cubic-bezier(0.32,0.72,0,1)" }}>
              <AvatarWithLevel avatarId={myAvatarId} ring={myRingHex} size={38} level={traderLevel?.level ?? null} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="font-display break-words text-[15px] leading-tight font-extrabold tracking-tight">
                {displayName}
              </p>
              <p className="mono break-words text-[11px] leading-tight text-[var(--dim)]">
                {traderLevel
                  ? `${traderLevel.level_name} · Level ${traderLevel.level} · MMR ${data.wallet.mmr}`
                  : `${tier} · MMR ${data.wallet.mmr}`}
              </p>
            </div>
            {tab === "home" && questState.data ? (
              <button
                type="button"
                onClick={() => setDetailSheet({ kind: "quests" })}
                aria-label={`Streak: ${questState.data.streak.days} days${questState.data.streak.at_risk ? " — at risk" : ""}. Open daily quests`}
                className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface2)] px-2.5 py-1.5 text-sm font-bold"
                style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
              >
                <Icon
                  name="flame"
                  size={15}
                  className={
                    questState.data.streak.at_risk
                      ? "text-[var(--red)]"
                      : questState.data.streak.days > 0
                        ? "text-[var(--gold)]"
                        : "text-[var(--faint)]"
                  }
                />
                {questState.data.streak.days}
              </button>
            ) : null}
            <span className="mono flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--surface2)] px-3 py-1.5 text-sm font-bold" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}>
              <Icon name="coin" size={15} className="text-[var(--gold)]" />
              <AnimatedNumber value={data.wallet.balance} format={(n) => Math.round(n).toLocaleString()} />
            </span>
          </div>
          {liveDuelCount > 0 && tab !== "battle" ? (
            <button
              type="button"
              onClick={() => go("battle")}
              className="flex w-full items-center justify-center gap-1.5 bg-[var(--accent)] px-4 py-1.5 text-center text-xs font-bold text-[var(--accent-ink)]"
              aria-label={`${liveDuelCount} live or open duel${liveDuelCount > 1 ? "s" : ""} — go to Battle tab`}
            >
              <Icon name="swords" size={14} strokeWidth={2} />
              {liveDuelCount} duel{liveDuelCount > 1 ? "s" : ""} live in the arena — tap to open Battle
            </button>
          ) : null}
          {/* Pinned live duel scoreboard — Battle only, inside the
              sticky app bar so it stays fixed at the top while the
              tab scrolls. Replaces the banner on this tab. */}
          {tab === "battle" && activeDuels.length > 0 ? (
            <LiveDuelScoreboard
              duels={activeDuels}
              positions={data.positions}
              youAvatarId={myAvatarId}
              youRing={myRingHex}
              onOpenDuel={(duelId) => setDetailSheet({ kind: "duel", duelId })}
            />
          ) : null}
        </header>

        <main className="w-full min-w-0 flex-1 px-4 pt-4 pb-28">
          {feedback ? (
            <p
              role="status"
              className="mono mb-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface2)] px-3 py-2.5 text-[13px]"
            >
              {feedback}
            </p>
          ) : null}

          <div key={tab} className="tab-enter stagger-in">
          {/* ===== HOME TAB — LEAGUE HQ ===== */}
          {tab === "home" ? (
            <>
              {/* Season banner */}
              <div className="hero-wash overflow-hidden rounded-[var(--radius)] p-5">
                <div className="flex items-center gap-2">
                  <span className="live-dot h-2.5 w-2.5 rounded-full bg-[var(--accent)]" aria-hidden />
                  <p className="mono text-[11px] font-bold tracking-[0.18em] text-[var(--accent)] uppercase">
                    Season 1 · Live now
                  </p>
                  <span className="mono ml-auto rounded-full bg-[var(--surface2)] px-2 py-0.5 text-[10px] font-bold tracking-wide text-[var(--dim)] uppercase">
                    BTC/USD
                  </span>
                </div>
                <p className="mono mt-4 text-[11px] font-bold tracking-[0.18em] text-[var(--dim)] uppercase">
                  Your bankroll
                </p>
                <h1 className="mono mt-1 text-[42px] leading-none font-bold tracking-tight">
                  <AnimatedNumber value={Math.round(bankrollCoins)} format={(n) => Math.round(n).toLocaleString()} /> <span className="text-[22px] text-[var(--gold)]">coins</span>
                </h1>
                <p className="mono mt-2 text-[13px] font-semibold text-[var(--dim)]">
                  {data.wallet.balance.toLocaleString()} free · {Math.round(inBtcCoins).toLocaleString()} in BTC · started at 500
                </p>
                {btcPosition ? (
                  <p
                    className="mono mt-1 text-[13px] font-semibold"
                    style={{ color: posPlCoins >= 0 ? "var(--gain)" : "var(--loss)" }}
                  >
                    {posPlCoins >= 0 ? "+" : "−"}{Math.abs(Math.round(posPlCoins)).toLocaleString()} coins ({posPlPct >= 0 ? "+" : ""}{posPlPct.toFixed(1)}%) on your BTC position
                  </p>
                ) : (
                  <p className="mono mt-1 text-[13px] font-semibold text-[var(--dim)]">
                    No BTC position yet — spend coins in Trade to open one
                  </p>
                )}
                <p className="mt-3 max-w-[320px] text-sm leading-relaxed text-[var(--dim)]">
                  1v1 BTC/USD duels, scored like a sports league. Win rooms, climb the board.
                </p>
                <div className="mt-4 flex gap-2">
                  <button
                    type="button"
                    onClick={startDuelFlow}
                    className="rounded-full bg-[var(--accent)] px-5 py-3 font-display text-sm font-black text-[var(--accent-ink)]"
                  >
                    Enter a duel
                  </button>
                  <button
                    type="button"
                    onClick={() => go("trade")}
                    className="rounded-full bg-[var(--surface3)] px-5 py-3 font-display text-sm font-black text-[var(--text)]"
                  >
                    Trade BTC
                  </button>
                </div>
                <CoinSparkline data={data} bankrollCoins={bankrollCoins} />
              </div>

              {/* Daily quests — the ONE added Home row: a doorway to
                  the quest sheet, not a block of its own. Summary
                  counts come from the server's quest state. */}
              {questState.data ? (
                <button
                  type="button"
                  onClick={() => setDetailSheet({ kind: "quests" })}
                  aria-label="Open daily quests"
                  className={`${cardCls} mt-4 flex w-full items-center gap-3 p-4 text-left`}
                >
                  <span
                    className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl"
                    style={{ background: "linear-gradient(165deg, #33206e 0%, #1a0f3d 100%)" }}
                    aria-hidden
                  >
                    <Icon name="target" size={22} className="text-[var(--accent)]" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="font-display block text-[15px] leading-tight font-extrabold">
                      Daily quests
                    </span>
                    <span className="mono mt-0.5 block text-xs font-semibold text-[var(--dim)]">
                      {questState.data.quests.filter((q) => q.complete).length} of{" "}
                      {questState.data.quests.length} done today
                      {questState.data.streak.at_risk
                        ? " · streak at risk"
                        : ""}
                    </span>
                  </span>
                  {questState.data.quests.some((q) => q.complete && !q.claimed) ? (
                    <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--gold)] px-2.5 py-1 text-[11px] font-bold text-[var(--accent-ink)]">
                      <Icon name="coin" size={12} />
                      {questState.data.quests
                        .filter((q) => q.complete && !q.claimed)
                        .reduce((s, q) => s + q.reward, 0)}{" "}
                      to claim
                    </span>
                  ) : null}
                  <Icon name="chevron" size={18} className="shrink-0 text-[var(--faint)]" />
                </button>
              ) : null}

              {/* Pattern Hunter — the second doorway row on Home:
                  one tappable row into the daily chart-quiz sheet.
                  Status comes from the server's stored play for
                  today; the quiz itself lives entirely in the sheet. */}
              {patternState.data?.ok && patternState.data.rounds.length === 3 ? (
                <button
                  type="button"
                  onClick={() => setDetailSheet({ kind: "pattern" })}
                  aria-label="Open Pattern Hunter — the daily chart quiz"
                  className={`${cardCls} mt-4 flex w-full items-center gap-3 p-4 text-left`}
                >
                  <span
                    className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl"
                    style={{ background: "linear-gradient(165deg, #33206e 0%, #1a0f3d 100%)" }}
                    aria-hidden
                  >
                    <Icon name="candles" size={22} className="text-[var(--gold)]" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="font-display block text-[15px] leading-tight font-extrabold">
                      Pattern Hunter
                    </span>
                    <span className="mono mt-0.5 block text-xs font-semibold text-[var(--dim)]">
                      {patternState.data.locked
                        ? `Played today — ${patternState.data.correct_count} of 3 correct · new quiz tomorrow`
                        : patternState.data.rounds.some((r) => r.answered)
                          ? `${patternState.data.rounds.filter((r) => r.answered).length} of 3 rounds played — finish today's quiz`
                          : "3 real BTC charts a day · call what happened next"}
                    </span>
                  </span>
                  {patternState.data.locked ? (
                    <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface3)] px-2.5 py-1 text-[11px] font-bold text-[var(--accent)]">
                      <Icon name="check" size={12} strokeWidth={2.6} />
                      {patternState.data.coins_earned > 0
                        ? `+${patternState.data.coins_earned}`
                        : "Done"}
                    </span>
                  ) : (
                    <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--gold)] px-2.5 py-1 text-[11px] font-bold text-[var(--accent-ink)]">
                      <Icon name="coin" size={12} />
                      25 max
                    </span>
                  )}
                  <Icon name="chevron" size={18} className="shrink-0 text-[var(--faint)]" />
                </button>
              ) : null}

              {/* Daily Direction Pick — the third doorway row on
                  Home: one free daily call, UP or DOWN on BTC's
                  midnight-to-midnight Detroit close. State comes
                  from the server's pick record only; the pick,
                  result, and history live in the sheet. */}
              {dailyPick ? (
                <button
                  type="button"
                  onClick={() => setDetailSheet({ kind: "dailypick" })}
                  aria-label="Open the Daily Direction Pick — your free daily call on BTC, up or down by midnight Detroit time"
                  className={`${cardCls} mt-4 flex w-full items-center gap-3 p-4 text-left`}
                >
                  <span
                    className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl"
                    style={{ background: "linear-gradient(165deg, #33206e 0%, #1a0f3d 100%)" }}
                    aria-hidden
                  >
                    <Icon name="bitcoin" size={22} className="text-[var(--accent)]" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="font-display block text-[15px] leading-tight font-extrabold">
                      Daily Direction Pick
                    </span>
                    <span className="mono mt-0.5 block text-xs font-semibold text-[var(--dim)]">
                      {dailyPick.today?.settled
                        ? dailyPick.today.correct
                          ? `You called ${dailyPick.today.pick.toUpperCase()} — won 10 coins`
                          : `You called ${dailyPick.today.pick.toUpperCase()} — missed, nothing lost`
                        : dailyPick.today
                          ? dailyPick.detroit_hour < 12
                            ? `You picked ${dailyPick.today.pick.toUpperCase()} · locks at noon · settles at midnight`
                            : `${dailyPick.today.pick.toUpperCase()} locked · settles at midnight Detroit`
                          : dailyPick.can_pick
                            ? "BTC up or down by midnight? Free pick · 10 coins if right"
                            : "Today's window closed at noon — new pick at midnight"}
                    </span>
                  </span>
                  {dailyPick.today?.settled ? (
                    <span
                      className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface3)] px-2.5 py-1 text-[11px] font-bold"
                      style={{ color: dailyPick.today.correct ? "var(--accent)" : "var(--dim)" }}
                    >
                      {dailyPick.today.correct ? "+10" : "Missed"}
                    </span>
                  ) : dailyPick.today ? (
                    <span className="mono shrink-0 rounded-full bg-[var(--surface3)] px-2.5 py-1 text-[11px] font-bold text-[var(--gold)]">
                      {dailyPick.today.pick.toUpperCase()}
                    </span>
                  ) : dailyPick.can_pick ? (
                    <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--gold)] px-2.5 py-1 text-[11px] font-bold text-[var(--accent-ink)]">
                      <Icon name="coin" size={12} />
                      10 free
                    </span>
                  ) : null}
                  <Icon name="chevron" size={18} className="shrink-0 text-[var(--faint)]" />
                </button>
              ) : null}

              {/* Setup of the Day — the fourth doorway row on Home:
                  one computed BTC idea for today (entry zone, stop,
                  target) derived server-side from real Coinbase
                  candles and the player's live indicator settings.
                  The idea lives in the sheet; this row only carries
                  the bias and the headline readings. */}
              {dailySetup?.setup ? (
                <button
                  type="button"
                  onClick={() => setDetailSheet({ kind: "setup" })}
                  aria-label="Open the Setup of the Day — today's computed BTC trade idea with an entry zone, stop and target"
                  className={`${cardCls} mt-4 flex w-full items-center gap-3 p-4 text-left`}
                >
                  <span
                    className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl"
                    style={{ background: "linear-gradient(165deg, #33206e 0%, #1a0f3d 100%)" }}
                    aria-hidden
                  >
                    <Icon name="target" size={22} className="text-[var(--gold)]" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="font-display block text-[15px] leading-tight font-extrabold">
                      Setup of the Day
                    </span>
                    <span className="mono mt-0.5 block text-xs font-semibold text-[var(--dim)]">
                      {dailySetup.setup.headline} · RSI({dailySetup.setup.rsi_period}){" "}
                      {dailySetup.setup.rsi != null ? dailySetup.setup.rsi.toFixed(1) : "—"}{" "}
                      {dailySetup.setup.rsi_zone}
                    </span>
                  </span>
                  <span
                    className="mono shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold"
                    style={
                      dailySetup.setup.bias === "long"
                        ? { background: "rgba(198,241,53,0.16)", color: "var(--accent)" }
                        : { background: "rgba(255,82,82,0.16)", color: "var(--red)" }
                    }
                  >
                    {dailySetup.setup.bias.toUpperCase()}
                  </span>
                  <Icon name="chevron" size={18} className="shrink-0 text-[var(--faint)]" />
                </button>
              ) : null}

              {rookieDone ? (
                <FeaturedRooms onChallenge={challengeRival} />
              ) : (
                <RookieChecklist
                  hasStarter={hasStarterGrant}
                  btcTrades={btcTrades}
                  duelsCreated={data.duels.length}
                  duelsFinished={completedDuels}
                  go={go}
                  onClaim={() =>
                    api
                      .completeOnboarding({
                        handle: displayName,
                        homeMarket: data.profile?.home_market ?? "",
                      })
                      .then((r) => {
                        setFeedback(r.message);
                        refresh();
                      })
                  }
                />
              )}

              {isEmpty ? (
                <div className="mt-4 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] p-4">
                  <p className="font-display font-bold">Set up the league</p>
                  <p className="mt-1 text-sm text-[var(--dim)]">
                    Load the league's starting state — the 500-coin starter
                    wallet and your player record. Your book starts clean:
                    500 coins, 0 BTC, and you open your first position by
                    spending coins in Trade.
                  </p>
                  <button
                    type="button"
                    className={`${primaryBtn} mt-3 w-full`}
                    disabled={importMut.isPending}
                    onClick={() => importMut.mutate()}
                  >
                    {importMut.isPending ? "Setting up…" : "Set up the league"}
                  </button>
                </div>
              ) : null}

              <ActivityFeed data={data} />
            </>
          ) : null}

          {/* ===== BATTLE TAB — TOURNAMENT LOBBY + LIVE ROOM ===== */}
          {tab === "battle" ? (
            <>
              <BattleScreen
                duels={data.duels}
                trades={btcTrades}
                positions={data.positions}
                setFeedback={setFeedback}
                showToast={showToast}
                refresh={refresh}
                youAvatarId={myAvatarId}
                youRing={myRingHex}
                youLevel={traderLevel?.level ?? null}
              />
              <RoomPicker onPick={pickTier} onOpenRoom={(room) => setDetailSheet({ kind: "room", room })} />
              <DuelsSection
                duels={data.duels}
                balance={data.wallet.balance}
                setFeedback={setFeedback}
                showToast={showToast}
                refresh={refresh}
                challengeReq={challengeReq}
                wagerReq={wagerReq}
                celebrationDuelId={celebrationDuelId}
              />
              <HowDuelsWork />
            </>
          ) : null}

          {/* ===== TRADE TAB — TRADING ROOM ===== */}
          {tab === "trade" ? (
            <PortfolioSection
              positions={data.positions}
              trades={data.trades}
              balance={data.wallet.balance}
              indicatorSettings={data.profile?.indicator_settings ?? DEFAULT_INDICATOR_SETTINGS}
              chartSetup={activeChartSetup}
              onMoveSetupLine={moveChartSetupLine}
              onClearSetup={() => saveChartSetup(null)}
              setFeedback={setFeedback}
              showToast={showToast}
              refresh={refresh}
            />
          ) : null}

          {/* ===== LEAGUE TAB — STANDINGS ===== */}
          {tab === "league" ? (
            <>
              <LeagueSection wins={duelWins} losses={duelLosses} mmr={data.wallet.mmr} duels={data.duels} winRate={winRate} btcTrades={btcTrades} youAvatarId={myAvatarId} youRing={myRingHex} youPlate={data.profile?.nameplate_style ?? "default"} youLevel={traderLevel?.level ?? null} onOpenPlayer={(row) => setDetailSheet({ kind: "player", row })} />
              {/* League activity — the ONE doorway row into the
                  league feed sheet: duel results, rank moves, badge
                  unlocks, and streak milestones for you and the bot
                  rivals, every entry derived server-side from the
                  stored record. The feed lives in the sheet; this
                  row only carries the count and the latest headline. */}
              <button
                type="button"
                onClick={() => setDetailSheet({ kind: "activity" })}
                aria-label="Open league activity — duel results, rank changes, badge unlocks, and streak milestones from the real record"
                className={`${cardCls} mt-4 flex w-full items-center gap-3 p-4 text-left`}
              >
                <span
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl"
                  style={{ background: "linear-gradient(165deg, #33206e 0%, #1a0f3d 100%)" }}
                  aria-hidden
                >
                  <Icon name="bolt" size={22} className="text-[var(--accent)]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="font-display block text-[15px] leading-tight font-extrabold">
                    Activity
                  </span>
                  <span className="mono mt-0.5 block text-xs font-semibold text-[var(--dim)]">
                    {leagueFeed.length > 0
                      ? `Latest: ${leagueFeed[0]?.headline ?? ""}`
                      : "Duel results, rank moves, badges & streaks — from the record"}
                  </span>
                </span>
                {leagueFeed.length > 0 ? (
                  <span className="mono shrink-0 rounded-full bg-[var(--surface3)] px-2.5 py-1 text-[11px] font-bold text-[var(--gold)]">
                    {leagueFeed.length} events
                  </span>
                ) : null}
                <Icon name="chevron" size={18} className="shrink-0 text-[var(--faint)]" />
              </button>
              <TrophyShelf wins={duelWins} badges={badges} onOpenBadge={(badge) => setDetailSheet({ kind: "badge", badge })} onOpenTrophy={(trophy) => setDetailSheet({ kind: "trophy", trophy })} />
              <GameCharts
                positions={data.positions}
                txns={data.walletTxns}
                wins={duelWins}
                losses={duelLosses}
              />
            </>
          ) : null}

          {/* ===== PROFILE TAB — PLAYER CARD, SETTINGS, WALLET ===== */}
          {tab === "more" ? (
            <>
              <PlayerCard
                name={displayName}
                avatarId={myAvatarId}
                ring={myRingHex}
                frame={data.profile?.card_frame ?? "default"}
                mmr={data.wallet.mmr}
                balance={data.wallet.balance}
                wins={duelWins}
                losses={duelLosses}
                trades={data.trades.length}
                xpInfo={traderLevel}
                tier={tier}
                totalWon={data.duels
                  .filter((d) => d.status === "completed" && d.winner === "you")
                  .reduce((s, d) => s + d.wager + d.opponent_escrow, 0)}
                badges={badges}
                onChallenge={() => go("battle")}
                onAvatarTap={() => setAvatarPickerOpen(true)}
                onOpenLevels={() => setDetailSheet({ kind: "levels" })}
                onOpenCard={() => {
                  const row = standingsRows({
                    wins: duelWins,
                    losses: duelLosses,
                    mmr: data.wallet.mmr,
                    winRate,
                    youAvatarId: myAvatarId,
                    youRing: myRingHex,
                    youPlate: data.profile?.nameplate_style ?? "default",
                  }).find((r) => r.you);
                  if (row) setDetailSheet({ kind: "player", row });
                }}
                onBadgeTap={(badge) => setDetailSheet({ kind: "badge", badge })}
              />
              {/* Customize — the ONE Profile row into the cosmetics
                  shop sheet: premium rings, card frames, nameplates
                  for coins. A doorway, not a block of its own. */}
              <button
                type="button"
                onClick={() => setDetailSheet({ kind: "shop" })}
                aria-label="Open Customize — the cosmetics shop"
                className={`${cardCls} mt-4 flex w-full items-center gap-3 p-4 text-left`}
              >
                <span
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl"
                  style={{ background: "linear-gradient(165deg, #33206e 0%, #1a0f3d 100%)" }}
                  aria-hidden
                >
                  <Icon name="sparkle" size={22} className="text-[var(--gold)]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="font-display block text-[15px] leading-tight font-extrabold">
                    Customize
                  </span>
                  <span className="mono mt-0.5 block text-xs font-semibold text-[var(--dim)]">
                    {(data.profile?.owned_cosmetics.length ?? 0) > 0
                      ? `${data.profile?.owned_cosmetics.length} cosmetics owned · rings, frames & nameplates`
                      : "Rings, frames & nameplates — coins or Trader Levels"}
                  </span>
                </span>
                <Icon name="chevron" size={18} className="shrink-0 text-[var(--faint)]" />
              </button>
              <SettingsSection
                profile={data.profile}
                setFeedback={setFeedback}
                refresh={refresh}
                onReplayTour={() => setTourOpen(true)}
              />
              <WalletSection txns={data.walletTxns} />
            </>
          ) : null}
          </div>
        </main>

        {/* ===== WELCOME-TOUR REPLAY OVERLAY ===== */}
        {tourOpen ? (
          <TourOverlay onDone={() => setTourOpen(false)} />
        ) : null}

        {/* ===== AVATAR PICKER — bottom sheet from the Profile card ===== */}
        {avatarPickerOpen ? (
          <AvatarPickerSheet
            currentAvatarId={myAvatarId}
            currentRingId={myRingId}
            onClose={() => setAvatarPickerOpen(false)}
            onSaved={(msg) => {
              setAvatarPickerOpen(false);
              showToast(msg);
              refresh();
            }}
          />
        ) : null}

        {/* ===== DETAIL SHEETS — room / player card / badge / trophy ===== */}
        {detailSheet?.kind === "room" ? (
          <RoomSheet
            room={detailSheet.room}
            duels={data.duels}
            balance={data.wallet.balance}
            onClose={() => setDetailSheet(null)}
            onJoined={(msg) => {
              setDetailSheet(null);
              showToast(msg);
              refresh();
            }}
          />
        ) : null}
        {detailSheet?.kind === "player" ? (
          <PlayerSheet
            row={detailSheet.row}
            handle={displayName}
            homeMarket={data.profile?.home_market ?? ""}
            balance={data.wallet.balance}
            totalWon={data.duels
              .filter((d) => d.status === "completed" && d.winner === "you")
              .reduce((s, d) => s + d.wager + d.opponent_escrow, 0)}
            trades={data.trades.length}
            duels={data.duels}
            traderLevel={traderLevel}
            onClose={() => setDetailSheet(null)}
            onChallenge={(name) => {
              setDetailSheet(null);
              challengeRival(name);
            }}
          />
        ) : null}
        {detailSheet?.kind === "levels" && traderLevel ? (
          <LevelsSheet
            info={traderLevel}
            name={displayName}
            avatarId={myAvatarId}
            ring={myRingHex}
            owned={data.profile?.owned_cosmetics ?? []}
            onClose={() => setDetailSheet(null)}
            onOpenShop={() => setDetailSheet({ kind: "shop" })}
          />
        ) : null}
        {detailSheet?.kind === "badge" ? (
          <BadgeSheet badge={detailSheet.badge} onClose={() => setDetailSheet(null)} />
        ) : null}
        {detailSheet?.kind === "trophy" ? (
          <TrophySheet trophy={detailSheet.trophy} wins={duelWins} onClose={() => setDetailSheet(null)} />
        ) : null}
        {detailSheet?.kind === "quests" && questState.data ? (
          <QuestSheet
            questState={questState.data}
            balance={data.wallet.balance}
            onClose={() => setDetailSheet(null)}
            onPaid={(msg) => {
              showToast(msg);
              refresh();
              refreshQuests();
            }}
          />
        ) : null}
        {detailSheet?.kind === "pattern" && patternState.data?.ok ? (
          <PatternHunterSheet
            patternState={patternState.data}
            onClose={() => setDetailSheet(null)}
            onAnswered={() => {
              refresh();
              refreshPattern();
            }}
          />
        ) : null}
        {detailSheet?.kind === "dailypick" && dailyPick ? (
          <DailyPickSheet
            pickState={dailyPick}
            onClose={() => setDetailSheet(null)}
            onPicked={(msg) => {
              showToast(msg);
              refresh();
              refreshDailyPick();
            }}
            onRefused={(msg) => setFeedback(msg)}
          />
        ) : null}
        {detailSheet?.kind === "setup" && dailySetup ? (
          <SetupSheet
            setupState={dailySetup}
            onClose={() => setDetailSheet(null)}
            onCopy={copySetupToChart}
          />
        ) : null}
        {detailSheet?.kind === "shop" ? (
          <CosmeticsSheet
            name={displayName}
            avatarId={myAvatarId}
            ringId={myRingId}
            frame={data.profile?.card_frame ?? "default"}
            nameplate={data.profile?.nameplate_style ?? "default"}
            owned={data.profile?.owned_cosmetics ?? []}
            levelGranted={data.profile?.level_cosmetics ?? []}
            levelUnlocks={Object.fromEntries(
              (traderLevel?.ladder ?? [])
                .filter((r) => r.unlock_item_id != null)
                .map((r) => [r.unlock_item_id as string, { level: r.level, levelName: r.name }]),
            )}
            balance={data.wallet.balance}
            onClose={() => setDetailSheet(null)}
            onChanged={(msg) => {
              showToast(msg);
              refresh();
            }}
          />
        ) : null}
        {detailSheet?.kind === "activity" ? (
          <LeagueActivitySheet
            entries={leagueFeed}
            youAvatarId={myAvatarId}
            youRing={myRingHex}
            onClose={() => setDetailSheet(null)}
            onOpenDuel={(entry) => {
              // The duel sheet reads the duel from live state; if
              // that duel has aged out of the loaded record, the
              // rival's player card is the honest fallback target.
              if (entry.duel_id != null && data.duels.some((d) => d.id === entry.duel_id)) {
                setDetailSheet({ kind: "duel", duelId: entry.duel_id });
                return;
              }
              const rows = standingsRows({
                wins: duelWins,
                losses: duelLosses,
                mmr: data.wallet.mmr,
                winRate,
                youAvatarId: myAvatarId,
                youRing: myRingHex,
                youPlate: data.profile?.nameplate_style ?? "default",
              });
              const row = rows.find((r) => r.name === entry.subject);
              if (row) setDetailSheet({ kind: "player", row });
            }}
            onOpenPlayer={(subject) => {
              const rows = standingsRows({
                wins: duelWins,
                losses: duelLosses,
                mmr: data.wallet.mmr,
                winRate,
                youAvatarId: myAvatarId,
                youRing: myRingHex,
                youPlate: data.profile?.nameplate_style ?? "default",
              });
              const row =
                subject === "you"
                  ? rows.find((r) => r.you)
                  : rows.find((r) => r.name === subject);
              if (row) setDetailSheet({ kind: "player", row });
            }}
            onOpenBadge={(name) => {
              const badge = badges.find((b) => b.name === name);
              if (badge) setDetailSheet({ kind: "badge", badge });
            }}
            onOpenTrophy={(label) => {
              const trophy = TROPHIES.find((t) => t.label === label);
              if (trophy) setDetailSheet({ kind: "trophy", trophy });
            }}
            onOpenStreak={() => setDetailSheet({ kind: "quests" })}
            onOpenPick={() => setDetailSheet({ kind: "dailypick" })}
          />
        ) : null}
        {detailSheet?.kind === "duel" && duelSheetDuel ? (
          <DuelSheet
            duel={duelSheetDuel}
            positions={data.positions}
            trades={btcTrades}
            onClose={() => setDetailSheet(null)}
            setFeedback={setFeedback}
            showToast={showToast}
            refresh={refresh}
          />
        ) : null}

        {/* ===== SUCCESS TOAST — spring-in, auto-dismiss, errors never land here ===== */}
        {toast ? (
          <div
            key={toast.id}
            role="status"
            className="toast-in fixed bottom-24 left-1/2 z-50 flex w-[min(398px,calc(100vw-32px))] items-center gap-2.5 rounded-full bg-[var(--surface3)] py-3 pr-5 pl-3"
            style={{ boxShadow: "0 0 0 1px var(--border-strong), var(--shadow-pop)" }}
          >
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-[var(--accent)] text-[var(--accent-ink)]" aria-hidden>
              <Icon name="check" size={15} strokeWidth={2.6} />
            </span>
            <p className="min-w-0 flex-1 text-sm leading-snug font-semibold break-words">{toast.message}</p>
            <button
              type="button"
              className="shrink-0 rounded-full p-1 text-[var(--dim)]"
              onClick={() => setToast(null)}
              aria-label="Dismiss notification"
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        ) : null}

        {/* ===== DUEL VS INTRO — ~1s face-off overlay when a duel goes live ===== */}
        {vsIntro ? (
          <VsIntroOverlay duel={vsIntro} youAvatarId={myAvatarId} youRing={myRingHex} youLevel={traderLevel?.level ?? null} />
        ) : null}

        {/* ===== LEVEL-UP MOMENT — once, when the derived Trader Level rises ===== */}
        {levelUp ? (
          <LevelUpOverlay info={levelUp} avatarId={myAvatarId} ring={myRingHex} />
        ) : null}

        {/* ===== BOTTOM TAB BAR ===== */}
        <nav
          aria-label="App tabs"
          className="elev-pop fixed bottom-0 left-1/2 z-30 w-full max-w-[430px] -translate-x-1/2 border-t border-[var(--border)] bg-black"
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
        >
          <div className="grid grid-cols-5">
            {(
              [
                ["home", "home", "Home"],
                ["battle", "battle", "Battle"],
                ["trade", "trade", "Trade"],
                ["league", "league", "League"],
                ["more", "profile", "Profile"],
              ] as Array<[TabKey, TabIconName, string]>
            ).map(([key, icon, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => go(key)}
                aria-label={`${label} tab`}
                aria-current={tab === key ? "page" : undefined}
                className="relative flex min-h-[62px] flex-col items-center justify-center gap-1 py-2 transition-colors"
                style={{ color: tab === key ? "var(--accent)" : "var(--dim)" }}
              >
                {tab === key ? (
                  <span className="absolute top-0 h-[3px] w-11 rounded-full bg-[var(--accent)]" aria-hidden />
                ) : null}
                <span className="relative leading-none" aria-hidden>
                  <TabIcon name={icon} size={27} />
                  {key === "battle" && liveDuelCount > 0 ? (
                    <span className="mono absolute -top-1.5 -right-3 grid h-4 min-w-4 place-items-center rounded-full bg-[var(--red)] px-0.5 text-[10px] font-bold text-white">
                      {liveDuelCount}
                    </span>
                  ) : null}
                </span>
                <span
                  className="text-[11px] tracking-wide"
                  style={{ fontWeight: tab === key ? 800 : 600 }}
                >
                  {label}
                </span>
              </button>
            ))}
          </div>
        </nav>
      </div>
    </div>
  );
}

// ---------- how duels work (Battle, collapsible) ----------
// The old full rules card, shrunk to a one-line strip: tap to open
// the scoring weights (the exact blueprint §6 weights the server
// scores with), the escrow/pot math, and the house rules. The score
// formula line folded in here is the one useful line from the old
// Score Lab, which no longer sits on the player surface.

function HowDuelsWork() {
  const [open, setOpen] = useState(false);
  const weights = [
    { key: "R", label: "Returns", w: 40 },
    { key: "K", label: "Risk control", w: 25 },
    { key: "C", label: "Consistency", w: 15 },
    { key: "A", label: "Activity", w: 10 },
    { key: "B", label: "Badge bonus", w: 10 },
  ];
  return (
    <section className="mt-5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`${cardCls} flex w-full items-center gap-2 px-4 py-3.5 text-left`}
      >
        <Icon name="shield" size={18} className="shrink-0 text-[var(--accent)]" />
        <span className="font-display text-sm font-extrabold">How duels work</span>
        <span className="mono ml-auto text-[11px] text-[var(--dim)]">scoring · escrow · pot</span>
        <span
          className="shrink-0 text-[var(--dim)] transition-transform"
          style={{ transform: open ? "rotate(90deg)" : "none" }}
          aria-hidden
        >
          <Icon name="chevron" size={15} />
        </span>
      </button>
      {open ? (
        <div className={`${cardCls} mt-2 p-4`}>
          <p className="text-sm text-[var(--dim)]">
            Your score comes from your real BTC/USD book — five components, weighted.
            Nothing else counts.
          </p>
          <div className="mt-3 space-y-2">
            {weights.map((x) => (
              <div key={x.key} className="flex items-center gap-2">
                <span className="mono w-4 text-xs font-bold text-[var(--accent)]">{x.key}</span>
                <span className="w-24 shrink-0 text-xs font-bold">{x.label}</span>
                <div className="h-2.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--surface2)]">
                  <div className="bar-anim h-full rounded-full bg-[var(--accent)]" style={{ width: `${x.w}%` }} />
                </div>
                <span className="mono w-9 text-right text-xs font-bold">{x.w}%</span>
              </div>
            ))}
          </div>
          <p className="mono mt-3 text-[11px] leading-relaxed text-[var(--dim)]">
            Score = 0.40·R + 0.25·K + 0.15·C + 0.10·A + 0.10·B — the exact
            weights the server scores live duels with.
          </p>
          <ul className="mono mt-2 space-y-1 text-[11px] leading-relaxed text-[var(--dim)]">
            <li>· Escrow: your wager leaves your wallet when you create the room; the bot rival matches it on accept. Pot = 2× wager, winner takes all.</li>
            <li>· A duel needs at least 3 trades on your record to auto-score — under 3, it voids and your wager is refunded. Risk control (K) is halved under 3 trades.</li>
            <li>· House rules: max 5 duels and 60 trades per hour, and a 24h rematch cooldown against the same rival after a finished duel.</li>
          </ul>
        </div>
      ) : null}
    </section>
  );
}



// ---------- live duel scoreboard (Battle — pinned header) ----------
// ESPN Fantasy matchup pattern: while any duel is open or live, the
// Battle tab carries this scoreboard pinned inside the sticky app
// bar, so it stays at the top while the tab scrolls. It shows the
// matchup in COINS, not final scores: your live coin swing is your
// BTC position's unrealized P/L in coins — qty × (live price − avg
// cost), the same number Home's position line reports — marked at
// the live Coinbase price (the latest real 24H candle close, the
// same feed the Trade chart reads; the stored position price is the
// fallback when Coinbase is unreachable). Bot rivals hold no BTC
// position and no coin wallet in this edition, so their live coin
// swing is 0 — labeled as such, never a simulated number; their duel
// score stays hidden until the finish, exactly as the live room has
// always shown it. The flip line is the exact whole-coin gap: the
// trailing side needs floor(|gap|) + 1 coins of swing to move ahead.
// Swipe or the arrow buttons move between your open/live duels;
// tapping the board opens that duel's detail sheet.

function useLiveBtcPrice(): number | null {
  const q = useQuery({
    queryKey: ["candles", "24H", 0],
    queryFn: () => api.getBtcCandles({ range: "24H" }),
    staleTime: 60_000,
    refetchInterval: 30_000,
  });
  const candles: Candle[] = q.data?.ok ? q.data.candles : [];
  const last = candles[candles.length - 1];
  return last ? last.close : null;
}

function coinSwing(
  positions: State["positions"],
  livePrice: number | null,
): { swing: number; retPct: number } {
  let cost = 0;
  let value = 0;
  for (const p of positions) {
    if (p.symbol.toUpperCase() !== "BTC") continue;
    cost += p.qty * p.avg_cost;
    value += p.qty * (livePrice ?? p.current_price);
  }
  return {
    swing: value - cost,
    retPct: cost > 0 ? ((value - cost) / cost) * 100 : 0,
  };
}

function fmtSwing(swing: number): string {
  const rounded = Math.round(swing);
  return `${rounded > 0 ? "+" : rounded < 0 ? "−" : ""}${Math.abs(rounded).toLocaleString()}`;
}

function LiveDuelScoreboard({
  duels,
  positions,
  youAvatarId,
  youRing,
  onOpenDuel,
}: {
  duels: Duel[];
  positions: State["positions"];
  youAvatarId: string;
  youRing: string;
  onOpenDuel: (duelId: number) => void;
}) {
  const livePrice = useLiveBtcPrice();
  const { swing, retPct } = coinSwing(positions, livePrice);
  const [idx, setIdx] = useState(0);
  const touchX = useRef<number | null>(null);
  const swiped = useRef(false);
  const safeIdx = duels.length > 0 ? Math.min(Math.max(idx, 0), duels.length - 1) : 0;
  const duel = duels[safeIdx];
  if (!duel) return null;

  const multi = duels.length > 1;
  const goTo = (next: number) =>
    setIdx(((next % duels.length) + duels.length) % duels.length);
  const youLead = swing > 0;
  const rivalLead = swing < 0;
  const flipCoins = Math.floor(Math.abs(swing)) + 1;
  const flipLine = youLead
    ? `Rival needs +${flipCoins.toLocaleString()} coins to flip you`
    : rivalLead
      ? `You need +${flipCoins.toLocaleString()} coins to flip ${duel.opponent}`
      : "Dead even — the next coin of swing flips it";
  const leadLabel = youLead ? "YOU LEAD" : rivalLead ? "RIVAL LEADS" : "TIED";
  const pot = duel.wager + duel.opponent_escrow;

  const arrowBtn =
    "grid w-8 shrink-0 place-items-center self-center rounded-full bg-[var(--surface2)] py-3 text-[var(--dim)]";
  const arrowStyle = { boxShadow: "inset 0 0 0 1px var(--border)" } as const;

  return (
    <div className="border-t border-[var(--border)] bg-[var(--surface)] px-2 py-2">
      <div className="flex items-stretch gap-1.5">
        {multi ? (
          <button
            type="button"
            className={arrowBtn}
            style={arrowStyle}
            aria-label={`Previous duel (${safeIdx + 1} of ${duels.length})`}
            onClick={() => goTo(safeIdx - 1)}
          >
            <span className="inline-block -scale-x-100" aria-hidden>
              <Icon name="chevron" size={16} />
            </span>
          </button>
        ) : null}
        <button
          type="button"
          className="min-w-0 flex-1 rounded-2xl px-3 py-2 text-left"
          style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
          aria-label={`Live duel scoreboard: you ${fmtSwing(swing)} coins, ${duel.opponent} 0 coins. ${flipLine}. Pot ${pot} coins. Open duel details.`}
          onPointerDown={(e) => {
            touchX.current = e.clientX;
            swiped.current = false;
          }}
          onPointerUp={(e) => {
            if (touchX.current == null) return;
            const dx = e.clientX - touchX.current;
            touchX.current = null;
            if (multi && Math.abs(dx) > 48) {
              swiped.current = true;
              goTo(safeIdx + (dx < 0 ? 1 : -1));
            }
          }}
          onPointerCancel={() => {
            touchX.current = null;
          }}
          onClick={() => {
            if (swiped.current) {
              swiped.current = false;
              return;
            }
            onOpenDuel(duel.id);
          }}
        >
          <span key={duel.id} className="tab-enter block">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="live-dot h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" aria-hidden />
              <span className="mono text-[10px] font-bold tracking-[0.16em] text-[var(--accent)] uppercase">
                Live scoreboard
              </span>
              <span className="mono rounded-full bg-[var(--surface2)] px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-[var(--dim)] uppercase">
                {duel.status === "active" ? "Live duel" : "Room open"} · {duel.duration_label}
              </span>
              <span className="mono ml-auto shrink-0 text-[10px] font-bold text-[var(--dim)]">
                Pot {pot.toLocaleString()}
                {multi ? ` · ${safeIdx + 1} / ${duels.length}` : ""}
              </span>
            </span>
            <span className="mt-1.5 grid grid-cols-[1fr_auto_1fr] items-center gap-2">
              <span className="flex min-w-0 flex-col items-center gap-0.5 text-center">
                <AvatarFace avatarId={youAvatarId} ring={youRing} size={28} />
                <span className="font-display block text-[11px] leading-tight font-black">YOU</span>
                <span
                  className="mono font-display block text-xl leading-none font-black"
                  style={{ color: swing >= 0 ? "var(--accent)" : "var(--red)" }}
                >
                  {fmtSwing(swing)}
                </span>
                <span className="mono block text-[9px] leading-tight text-[var(--dim)]">
                  coin swing · {retPct >= 0 ? "+" : ""}{retPct.toFixed(1)}%
                </span>
              </span>
              <span
                className="mono shrink-0 rounded-full px-2 py-1 text-[9px] font-black tracking-wider uppercase"
                style={{
                  background: youLead ? "var(--accent)" : rivalLead ? "var(--red)" : "var(--surface3)",
                  color: youLead ? "var(--accent-ink)" : rivalLead ? "#ffffff" : "var(--dim)",
                }}
              >
                {leadLabel}
              </span>
              <span className="flex min-w-0 flex-col items-center gap-0.5 text-center">
                <AvatarFace avatarId={botAvatarId(duel.opponent)} ring={botRingHex(duel.opponent)} size={28} />
                <span className="font-display block text-[11px] leading-tight font-black break-words">
                  {duel.opponent.toUpperCase()}
                </span>
                <span className="mono font-display block text-xl leading-none font-black text-[var(--text)]">
                  0
                </span>
                <span className="mono block text-[9px] leading-tight text-[var(--dim)]">
                  coin swing · bot, no BTC
                </span>
              </span>
            </span>
            <span
              className="mono mt-1.5 block text-center text-[11px] leading-tight font-bold break-words"
              style={{ color: youLead ? "var(--accent)" : rivalLead ? "var(--red)" : "var(--dim)" }}
            >
              {flipLine}
            </span>
          </span>
        </button>
        {multi ? (
          <button
            type="button"
            className={arrowBtn}
            style={arrowStyle}
            aria-label={`Next duel (${safeIdx + 1} of ${duels.length})`}
            onClick={() => goTo(safeIdx + 1)}
          >
            <Icon name="chevron" size={16} />
          </button>
        ) : null}
      </div>
    </div>
  );
}

// ---------- duel moments: VS intro overlay + victory burst ----------
// Pure overlays on the duel flow — no new blocks on any tab. The App
// watches the real duel record for status transitions (open →
// active, → completed) and fires each moment exactly once per duel;
// both are skipped entirely under prefers-reduced-motion.

// The VS face-off: both avatars slide in from opposite sides (the
// .vs-you / .vs-opp / .vs-pop treatments the live room already uses),
// the stakes chip pops in the middle, and the whole overlay fades
// out into the live duel after ~1.15s (.vs-life). Pointer-events are
// off — it never blocks a tap; the live room is live underneath.
function VsIntroOverlay({
  duel,
  youAvatarId,
  youRing,
  youLevel,
}: {
  duel: Duel;
  youAvatarId: string;
  youRing: string;
  youLevel: number | null;
}) {
  const pot = duel.wager + duel.opponent_escrow;
  return (
    <div
      className="vs-life pointer-events-none fixed inset-0 z-[70] flex items-center justify-center px-4"
      role="status"
      aria-label={`Duel started — you versus ${duel.opponent}. ${duel.wager} coins each, pot ${pot} coins.`}
    >
      <div className="absolute inset-0 bg-black/85" aria-hidden />
      <div className="relative grid w-full max-w-[398px] grid-cols-[1fr_auto_1fr] items-center gap-3" aria-hidden>
        <div className="vs-you min-w-0 text-center">
          <span className="flex justify-center">
            <AvatarWithLevel avatarId={youAvatarId} ring={youRing} size={76} level={youLevel} />
          </span>
          <p className="font-display mt-2 text-sm font-black tracking-wide">YOU</p>
        </div>
        <div className="text-center">
          <p className="vs-pop font-display text-4xl font-black">VS</p>
          <p
            className="vs-stake mono mt-2 inline-block rounded-full px-3 py-1.5 text-xs font-bold whitespace-nowrap"
            style={{ background: "var(--gold)", color: "#171100" }}
          >
            {duel.wager} each · Pot {pot}
          </p>
          <p className="mono mt-2 text-[10px] tracking-[0.18em] text-[var(--dim)] uppercase">
            BTC/USD · {duel.duration_label}
          </p>
        </div>
        <div className="vs-opp min-w-0 text-center">
          <span className="flex justify-center">
            <AvatarFace avatarId={botAvatarId(duel.opponent)} ring={botRingHex(duel.opponent)} size={76} />
          </span>
          <p className="font-display mt-2 text-sm font-black tracking-wide break-words">
            {duel.opponent.toUpperCase()}
          </p>
        </div>
      </div>
    </div>
  );
}

// ---------- level-up moment ----------
// Fires exactly once when the server's derived Trader Level rises
// past the highest level this device has seen (the watcher in App
// owns that marker): the player's card pops in wearing the progress
// ring at its new fill, the new level's name lands big, and the
// cosmetic it unlocked is named. Pointer-events are off — it never
// blocks a tap — and under prefers-reduced-motion the watcher shows
// a toast instead, so this overlay never mounts there.

function LevelUpOverlay({
  info,
  avatarId,
  ring,
}: {
  info: TraderLevel;
  avatarId: string;
  ring: string;
}) {
  const rung = info.ladder.find((r) => r.level === info.level);
  return (
    <div
      className="levelup-life pointer-events-none fixed inset-0 z-[70] flex items-center justify-center px-4"
      role="status"
      aria-label={`Level up — you reached Level ${info.level} ${info.level_name} with ${info.xp.toLocaleString()} XP${rung?.unlock_item_name ? `. Unlocked: ${rung.unlock_item_name}, free in Customize` : ""}.`}
    >
      <div className="absolute inset-0 bg-black/85" aria-hidden />
      <div className="levelup-pop purple-card relative w-full max-w-[330px] rounded-[var(--radius)] px-5 py-6 text-center" aria-hidden>
        <VictoryBurst />
        <p className="mono text-[11px] font-bold tracking-[0.22em] text-[var(--gold)] uppercase">
          Level up
        </p>
        <span className="mt-4 flex justify-center">
          <LevelRing progress={info.progress} size={104}>
            <AvatarFace avatarId={avatarId} ring={ring} size={88} />
          </LevelRing>
        </span>
        <p className="font-display mt-4 text-3xl leading-none font-black">
          {info.level_name}
        </p>
        <p className="mono mt-1.5 text-xs font-semibold text-[#d8cff7]">
          Trader Level {info.level} · {info.xp.toLocaleString()} XP
        </p>
        {rung?.unlock_item_name ? (
          <p
            className="mono mt-4 inline-block rounded-full px-3.5 py-1.5 text-xs font-bold whitespace-nowrap"
            style={{ background: "var(--gold)", color: "#171100" }}
          >
            Unlocked: {rung.unlock_item_name} — free
          </p>
        ) : null}
        <p className="mono mt-3 text-[10px] tracking-[0.16em] text-[#b7a6ff] uppercase">
          Equip it in Profile · Customize
        </p>
      </div>
    </div>
  );
}

// The victory burst: a short flight of geometric shapes in lime and
// gold out of the result card's center — Robinhood's post-confetti
// "dynamic visual experiences that cheer milestones," measured on
// purpose: 16 shapes, under a second, exactly once per duel win.
// Deterministic vectors (no render-time randomness).
const BURST_SHAPES: Array<{
  x: number;
  y: number;
  r: number;
  size: number;
  kind: "square" | "circle" | "tri" | "diamond" | "bar";
  color: string;
  delay: number;
}> = [
  { x: -150, y: -78, r: 140, size: 11, kind: "square", color: "var(--accent)", delay: 0 },
  { x: -92, y: -104, r: -120, size: 9, kind: "circle", color: "var(--gold)", delay: 20 },
  { x: -30, y: -116, r: 200, size: 12, kind: "tri", color: "var(--accent)", delay: 45 },
  { x: 42, y: -110, r: -160, size: 10, kind: "diamond", color: "var(--gold)", delay: 10 },
  { x: 112, y: -94, r: 120, size: 9, kind: "square", color: "var(--accent)", delay: 60 },
  { x: 162, y: -52, r: -90, size: 11, kind: "circle", color: "var(--gold)", delay: 30 },
  { x: -172, y: -8, r: 170, size: 8, kind: "bar", color: "var(--gold)", delay: 55 },
  { x: 176, y: -4, r: -140, size: 8, kind: "bar", color: "var(--accent)", delay: 15 },
  { x: -158, y: 56, r: -110, size: 10, kind: "diamond", color: "var(--accent)", delay: 70 },
  { x: -96, y: 94, r: 150, size: 11, kind: "tri", color: "var(--gold)", delay: 25 },
  { x: -24, y: 110, r: -180, size: 9, kind: "circle", color: "var(--accent)", delay: 50 },
  { x: 52, y: 104, r: 100, size: 12, kind: "square", color: "var(--gold)", delay: 5 },
  { x: 122, y: 84, r: -130, size: 9, kind: "diamond", color: "var(--accent)", delay: 65 },
  { x: 166, y: 38, r: 160, size: 10, kind: "tri", color: "var(--gold)", delay: 40 },
  { x: -58, y: -58, r: -70, size: 7, kind: "circle", color: "var(--gold)", delay: 85 },
  { x: 72, y: -44, r: 80, size: 7, kind: "square", color: "var(--accent)", delay: 95 },
];

function VictoryBurst() {
  return (
    <div className="pointer-events-none absolute inset-0 z-10" aria-hidden>
      {BURST_SHAPES.map((s, i) => (
        <span
          key={i}
          className="burst-shape absolute"
          style={
            {
              left: "50%",
              top: "42%",
              width: s.kind === "bar" ? Math.round(s.size * 0.38) : s.size,
              height: s.kind === "bar" ? Math.round(s.size * 1.7) : s.size,
              background: s.color,
              borderRadius: s.kind === "circle" ? "50%" : s.kind === "square" ? 2 : 0,
              clipPath:
                s.kind === "tri"
                  ? "polygon(50% 0, 100% 100%, 0 100%)"
                  : s.kind === "diamond"
                    ? "polygon(50% 0, 100% 50%, 50% 100%, 0 50%)"
                    : undefined,
              animationDelay: `${s.delay}ms`,
              "--bx": `${s.x}px`,
              "--by": `${s.y}px`,
              "--br": `${s.r}deg`,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}

// ---------- live battle room (VS screen) ----------

function BattleScreen({ duels, trades, positions, setFeedback, showToast, refresh, youAvatarId, youRing, youLevel }: {
  duels: State["duels"];
  trades: number;
  positions: State["positions"];
  setFeedback: (s: string) => void;
  showToast: (s: string) => void;
  refresh: () => void;
  youAvatarId: string;
  youRing: string;
  youLevel: number | null;
}) {
  // Only a genuinely live room (open or active) takes over this screen.
  // A finished or voided duel must never be presented as the live room —
  // with no live duel, the room shows its honest empty state instead.
  const featured = duels.find((d) => d.status === "active") ?? duels.find((d) => d.status === "open");
  // Duels are scored on BTC/USD only — legacy holdings never count.
  const btcPositions = positions.filter((p) => p.symbol.toUpperCase() === "BTC");
  const cost = btcPositions.reduce((s, p) => s + p.qty * p.avg_cost, 0);
  const value = btcPositions.reduce((s, p) => s + p.qty * p.current_price, 0);
  const retPct = cost > 0 ? ((value - cost) / cost) * 100 : 0;
  const winPos = btcPositions.filter((p) => p.current_price > p.avg_cost).length;
  const preview = computeScore({ returnsPct: retPct, sharpe: 1, winRate: btcPositions.length ? (winPos / btcPositions.length) * 100 : 50, trades, winner: false });
  const isLive = featured != null && (featured.status === "open" || featured.status === "active");

  return (
    <section>
      <SectionTitle right="refreshes every 15s">Live room</SectionTitle>
      {!featured ? (
        <div className={`${cardCls} flex items-center gap-3 px-4 py-3.5`}>
          <Icon name="swords" size={20} className="shrink-0 text-[var(--dim)]" />
          <p className="text-sm text-[var(--dim)]">
            <span className="font-display font-bold text-[var(--text)]">No duel live.</span>{" "}
            Pick a room below — when a duel is open or live, it takes over this spot.
          </p>
        </div>
      ) : (
        <div className="glow-teal overflow-hidden rounded-[var(--radius)] bg-[var(--surface)]">
          <div className="relative px-4 pt-4 pb-3">
            <div className="flex items-center justify-center gap-2">
              {isLive ? <span className="live-dot h-2 w-2 rounded-full bg-[var(--accent)]" aria-hidden /> : null}
              <p className="mono text-[11px] font-bold tracking-[0.2em] uppercase" style={{ color: isLive ? "var(--accent)" : "var(--dim)" }}>
                {featured.status === "active" ? "Live duel" : featured.status === "open" ? "Room open — waiting on accept" : featured.status}
              </p>
              <span className="mono rounded-full bg-[var(--surface2)] px-2 py-0.5 text-[10px] font-bold tracking-wide text-[var(--dim)] uppercase">
                BTC/USD · {featured.duration_label}
              </span>
            </div>
            <div key={featured.id} className="mt-3 grid grid-cols-[1fr_auto_1fr] items-center gap-2 sm:gap-4">
              <div className="vs-you min-w-0 text-center">
                <span className="flex justify-center"><AvatarWithLevel avatarId={youAvatarId} ring={youRing} size={56} level={youLevel} /></span>
                <p className="font-display mt-1 break-words font-black">YOU</p>
                <p className="mono text-xs text-[var(--dim)]">{trades} trades · {retPct >= 0 ? "+" : ""}{retPct.toFixed(1)}% P/L</p>
                <p className="mono font-display mt-1 text-4xl font-black text-[var(--accent)]"><ScoreCountUp value={featured.your_score != null ? featured.your_score : preview.total} /></p>
                <p className="mono text-[11px] text-[var(--dim)]">{featured.your_score != null ? "final score" : "live projected score"}</p>
              </div>
              <div className="vs-pop text-center">
                <p className="font-display text-3xl font-black sm:text-4xl">VS</p>
              </div>
              <div className="vs-opp min-w-0 text-center">
                <span className="flex justify-center"><AvatarFace avatarId={botAvatarId(featured.opponent)} ring={botRingHex(featured.opponent)} size={56} /></span>
                <p className="font-display mt-1 break-words font-black">{featured.opponent.toUpperCase()}</p>
                <p className="mono text-xs text-[var(--dim)]">bot rival</p>
                <p className="mono font-display mt-1 text-4xl font-black" style={{ color: "var(--red)" }}>{featured.opp_score != null ? <ScoreCountUp value={featured.opp_score} /> : "?"}</p>
                <p className="mono text-[11px] text-[var(--dim)]">{featured.opp_score != null ? "final score" : "revealed at the finish"}</p>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-px border-t border-[var(--border)] bg-[var(--border)] text-center">
            <div className="bg-[var(--surface)] px-2 py-2.5">
              <p className="text-[10px] font-semibold tracking-wide text-[var(--dim)] uppercase">Your escrow</p>
              <p className="mono mt-0.5 text-sm font-bold">{featured.wager} coins</p>
            </div>
            <div className="bg-[var(--surface)] px-2 py-2.5">
              <p className="text-[10px] font-semibold tracking-wide text-[var(--dim)] uppercase">Pot</p>
              <p className="mono mt-0.5 text-sm font-bold text-[var(--accent)]">
                {featured.wager + featured.opponent_escrow} coins
              </p>
            </div>
            <div className="bg-[var(--surface)] px-2 py-2.5">
              <p className="text-[10px] font-semibold tracking-wide text-[var(--dim)] uppercase">{featured.opponent} (bot) escrow</p>
              <p className="mono mt-0.5 text-sm font-bold">
                {featured.opponent_escrow > 0 ? `${featured.opponent_escrow} coins` : "pending"}
              </p>
            </div>
          </div>
          <div className="border-t border-[var(--border)] px-4 py-3 sm:px-5">
            <p className="mb-1 text-xs font-semibold tracking-wide text-[var(--dim)] uppercase">Your score build-up — the five league components</p>
            <div className="space-y-1.5">
              {preview.parts.map((p) => (
                <div key={p.key} className="flex items-center gap-2">
                  <span className="mono w-4 text-xs font-bold">{p.key}</span>
                  <span className="w-24 shrink-0 break-words text-[11px] text-[var(--dim)]">{p.label}</span>
                  <div className="h-2.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--surface2)]">
                    <div className="bar-anim h-full bg-[var(--accent)]" style={{ width: `${clamp(p.raw, 0, 100)}%` }} />
                  </div>
                  <span className="mono w-10 text-right text-xs">{p.raw.toFixed(0)}</span>
                </div>
              ))}
            </div>
            {featured.status === "open" ? (
              <p className="mono mt-3 text-xs text-[var(--dim)]">Your {featured.wager} coins are escrowed. When {featured.opponent} (bot rival) accepts, it matches {featured.wager} coins on the game side — never from your wallet — and the battle goes live.</p>
            ) : null}
            {featured.status === "open" || featured.status === "active" ? (
              <div className="mt-3 flex flex-wrap gap-2">
                {featured.status === "open" ? (
                  <button type="button" className={primaryBtn} onClick={() => api.startDuel({ id: featured.id }).then((r) => { setFeedback(r.message); refresh(); })}>{featured.opponent} (bot) accepts &amp; matches escrow</button>
                ) : null}
                <button type="button" className={`${primaryBtn} inline-flex items-center gap-1.5`} onClick={() => api.autoCompleteDuel({ id: featured.id }).then((r) => { if (r.ok) showToast(r.message); else setFeedback(r.message); refresh(); })}><Icon name="bolt" size={15} strokeWidth={2} /> Auto-score &amp; finish</button>
                <button type="button" className={ghostBtn} onClick={() => api.voidDuel({ id: featured.id }).then((r) => { setFeedback(r.message); refresh(); })}>Void (refund)</button>
              </div>
            ) : featured.status === "completed" ? (
              <p className="mono mt-3 text-sm font-semibold" style={{ color: featured.winner === "you" ? "var(--gold)" : "var(--red)" }}>
                {featured.winner === "you" ? `Victory — you took the ${featured.wager * 2}-coin pot.` : `Defeat — ${featured.opponent} took the pot. Rematch from the rooms below.`}
              </p>
            ) : (
              <p className="mono mt-3 text-sm text-[var(--dim)]">This duel was voided and the wager refunded.</p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

// ---------- simple charts ----------

function GameCharts({ positions, txns, wins, losses }: {
  positions: State["positions"];
  txns: State["walletTxns"];
  wins: number;
  losses: number;
}) {
  const total = positions.reduce((s, p) => s + p.qty * p.current_price, 0);
  const colors = ["var(--accent)", "var(--text)", "var(--gold)", "var(--gain)", "var(--loss)", "var(--faint)"];
  // Coin balance walk from the real ledger, oldest → newest.
  const walk: number[] = [];
  let bal = 0;
  [...txns].reverse().forEach((t) => { bal += t.amount; walk.push(bal); });
  const wMax = Math.max(...walk, 1);
  const wMin = Math.min(...walk, 0);
  const pts = walk.length > 1 ? walk.map((v, i) => `${(i / (walk.length - 1)) * 100},${34 - ((v - wMin) / Math.max(wMax - wMin, 1)) * 30}`).join(" ") : "";
  const totalDuels = wins + losses;

  return (
    <section className="mt-5">
      <SectionTitle right="your real numbers, drawn simple">Season stats</SectionTitle>
      <div className="grid gap-4">
        <div className={`min-w-0 ${cardCls} p-4`}>
          <p className="font-display flex items-center gap-2 font-bold"><Icon name="layers" size={17} className="text-[var(--accent)]" /> Bankroll mix — in coins</p>
          {positions.length === 0 ? <p className="mt-2 text-sm text-[var(--dim)]">No positions yet — your mix appears after your first trade.</p> : (
            <>
              <div className="mt-3 flex h-6 w-full overflow-hidden rounded-full" role="img" aria-label={`Portfolio mix: ${positions.map((p) => `${p.symbol} ${total > 0 ? Math.round((p.qty * p.current_price / total) * 100) : 0}%`).join(", ")}`}>
                {positions.map((p, i) => (
                  <div key={p.id} style={{ width: `${total > 0 ? (p.qty * p.current_price / total) * 100 : 0}%`, background: colors[i % colors.length] }} />
                ))}
              </div>
              <div className="mt-3 space-y-1.5">
                {positions.map((p, i) => (
                  <div key={p.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="flex min-w-0 items-center gap-2"><span className="h-3 w-3 shrink-0 rounded-sm" style={{ background: colors[i % colors.length] }} /><span className="mono font-semibold">{p.symbol}</span></span>
                    <span className="mono">{Math.round(p.qty * p.current_price).toLocaleString()} coins · {total > 0 ? ((p.qty * p.current_price / total) * 100).toFixed(0) : 0}%</span>
                  </div>
                ))}
              </div>
            </>
          )}
          <p className="font-display mt-4 flex items-center gap-2 font-bold"><Icon name="trophy" size={17} className="text-[var(--gold)]" /> Duel record</p>
          {totalDuels === 0 ? <p className="mt-1 text-sm text-[var(--dim)]">No finished duels yet — your win bar starts with your first result.</p> : (
            <>
              <div className="mt-2 flex h-5 w-full overflow-hidden rounded-full" role="img" aria-label={`${wins} wins and ${losses} losses`}>
                <div className="h-full bg-[var(--gain)]" style={{ width: `${(wins / totalDuels) * 100}%` }} />
                <div className="h-full bg-[var(--loss)]" style={{ width: `${(losses / totalDuels) * 100}%` }} />
              </div>
              <p className="mono mt-1 text-xs text-[var(--dim)]">{wins} wins · {losses} losses · {Math.round((wins / totalDuels) * 100)}% win rate</p>
            </>
          )}
        </div>
        <div className={`min-w-0 ${cardCls} p-4`}>
          <p className="font-display flex items-center gap-2 font-bold"><Icon name="coin" size={17} className="text-[var(--gold)]" /> Coin balance journey</p>
          {walk.length > 1 ? (
            <>
              <svg viewBox="0 0 100 38" className="mt-2 w-full" role="img" aria-label={`Coin balance over ${walk.length} ledger entries, ending at ${walk[walk.length - 1]} coins`} preserveAspectRatio="none" style={{ height: 90 }}>
                <polyline points={pts} fill="none" stroke="var(--accent)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
              </svg>
              <p className="mono text-xs text-[var(--dim)]">From your wallet ledger · now at {walk[walk.length - 1]?.toLocaleString()} coins</p>
            </>
          ) : <p className="mt-2 text-sm text-[var(--dim)]">Your balance line draws itself as wallet transactions happen.</p>}
        </div>
      </div>
    </section>
  );
}

// ---------- league standings: podium, table, compare ----------

// One standings table, built the same way everywhere it is read:
// the bot league's published cards plus your live row, sorted by
// MMR. The standings tab renders it; the player-card sheet reads
// rank and record from it. Bot W/L come off the bot's published win
// rate exactly as the table has always shown them.
type StandingRow = {
  name: string;
  avatarId: string;
  ring: string;
  plate: string;
  mmr: number;
  w: number;
  l: number;
  winRate: number;
  you: boolean;
  rank: number;
};

function standingsRows(s: {
  wins: number;
  losses: number;
  mmr: number;
  winRate: number;
  youAvatarId: string;
  youRing: string;
  youPlate?: string;
}): StandingRow[] {
  const base: Array<Omit<StandingRow, "rank">> = [
    ...RIVALS.map((r) => ({ name: r.name, avatarId: botAvatarId(r.name), ring: botRingHex(r.name), plate: "default", mmr: r.mmr, w: Math.round(r.winRate / 4), l: Math.round((100 - r.winRate) / 4), winRate: r.winRate, you: false })),
    { name: "You", avatarId: s.youAvatarId, ring: s.youRing, plate: s.youPlate ?? "default", mmr: s.mmr, w: s.wins, l: s.losses, winRate: s.winRate, you: true },
  ];
  return base
    .sort((a, b) => b.mmr - a.mmr)
    .map((r, i) => ({ ...r, rank: i + 1 }));
}

function LeagueSection({ wins, losses, mmr, duels, winRate, btcTrades, youAvatarId, youRing, youPlate, youLevel, onOpenPlayer }: {
  wins: number;
  losses: number;
  mmr: number;
  duels: State["duels"];
  winRate: number;
  btcTrades: number;
  youAvatarId: string;
  youRing: string;
  youPlate: string;
  youLevel: number | null;
  onOpenPlayer: (row: StandingRow) => void;
}) {
  const rows = standingsRows({ wins, losses, mmr, winRate, youAvatarId, youRing, youPlate });
  const completed = duels.filter((d) => d.status === "completed").length;
  const [compareName, setCompareName] = useState(RIVALS[0]?.name ?? "Nova");
  const rival = RIVALS.find((r) => r.name === compareName) ?? RIVALS[0];
  const yourRank = rows.findIndex((r) => r.you) + 1;
  const podium = rows.slice(0, 3);
  const podiumOrder = [podium[1], podium[0], podium[2]].filter(
    (x): x is (typeof rows)[number] => x != null,
  );
  const heights: Record<number, number> = { 0: 74, 1: 52, 2: 40 };

  const compareRows: Array<{ label: string; you: number; opp: number; youText: string; oppText: string; max: number }> = rival
    ? [
        { label: "MMR", you: mmr, opp: rival.mmr, youText: `${mmr}`, oppText: `${rival.mmr}`, max: Math.max(mmr, rival.mmr, 1) },
        { label: "Win rate", you: winRate, opp: rival.winRate, youText: `${Math.round(winRate)}%`, oppText: `${rival.winRate}%`, max: 100 },
        { label: "MMR level", you: levelOf(mmr), opp: levelOf(rival.mmr), youText: `Lv ${levelOf(mmr)}`, oppText: `Lv ${levelOf(rival.mmr)}`, max: Math.max(levelOf(mmr), levelOf(rival.mmr), 1) },
      ]
    : [];

  return (
    <section>
      <SectionTitle num="01" right="season 1 · bot league + you">Standings</SectionTitle>

      {/* Podium — top 3 by MMR, champion in gold */}
      <div className={`${cardCls} elev px-4 pt-4 pb-0`}>
        <div className="flex items-end justify-center gap-3">
          {podiumOrder.map((r) => {
            const rank = rows.indexOf(r);
            const isFirst = rank === 0;
            return (
              <button
                key={r.name}
                type="button"
                onClick={() => onOpenPlayer(r)}
                className="flex w-[31%] flex-col items-center"
                aria-label={`#${r.rank} ${r.you ? "You" : r.name}, MMR ${r.mmr}. Opens the player card.`}
              >
                {r.you ? (
                  <AvatarWithLevel avatarId={r.avatarId} ring={r.ring} size={isFirst ? 52 : 42} gold={isFirst} level={youLevel} />
                ) : (
                  <AvatarFace avatarId={r.avatarId} ring={r.ring} size={isFirst ? 52 : 42} gold={isFirst} />
                )}
                <p className="font-display mt-1.5 max-w-full break-words text-[13px] font-extrabold" style={nameplateStyle(r.plate)}>
                  {r.you ? "You" : r.name}
                </p>
                <p className="mono text-[11px]" style={{ color: isFirst ? "var(--gold)" : "var(--dim)" }}>
                  MMR {r.mmr}
                </p>
                <div
                  className="mt-2 grid w-full place-items-start justify-center rounded-t-2xl pt-1.5"
                  style={{
                    height: heights[rank] ?? 40,
                    background: isFirst
                      ? "linear-gradient(180deg, rgba(255,201,60,0.28), rgba(255,201,60,0.06))"
                      : "var(--surface2)",
                    borderTop: `2px solid ${isFirst ? "var(--gold)" : "var(--border-strong)"}`,
                  }}
                >
                  <span className="font-display text-lg font-black" style={{ color: isFirst ? "var(--gold)" : "var(--dim)" }}>
                    {rank + 1}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Full table */}
      <div className={`mt-3 overflow-hidden ${cardCls}`} style={{ borderRadius: "var(--radius)" }}>
        {rows.map((r, i) => (
          <button
            key={r.name}
            type="button"
            onClick={() => onOpenPlayer(r)}
            className={`flex w-full items-center gap-3 px-4 py-2.5 text-left ${i > 0 ? "border-t border-[var(--border)]" : ""} ${r.you ? "glow-lime bg-[var(--surface2)]" : "bg-[var(--surface)]"}`}
            aria-label={`#${r.rank} ${r.you ? "You" : r.name} — ${r.w} wins, ${r.l} losses, MMR ${r.mmr}. Opens the player card.`}
          >
            <span className="mono w-6 shrink-0 text-sm font-bold" style={{ color: i === 0 ? "var(--gold)" : "var(--dim)" }}>#{i + 1}</span>
            {r.you ? (
              <AvatarWithLevel avatarId={r.avatarId} ring={r.ring} size={30} level={youLevel} />
            ) : (
              <AvatarFace avatarId={r.avatarId} ring={r.ring} size={30} gold={i === 0 && !r.you} />
            )}
            <span className="min-w-0 flex-1 break-words font-display font-bold" style={nameplateStyle(r.plate)} title={r.you ? "You — that's you" : r.name}>
              {r.name}
              {r.you ? (
                <span className="mono ml-2 rounded-full bg-[var(--accent)] px-1.5 py-0.5 align-middle text-[9px] font-bold text-[var(--accent-ink)] uppercase">you</span>
              ) : null}
            </span>
            <span className="mono shrink-0 text-xs">{r.w}W–{r.l}L</span>
            <span className="mono shrink-0 text-right text-[13px] font-semibold">MMR {r.mmr}</span>
          </button>
        ))}
      </div>
      <p className="mono mt-2 text-xs text-[var(--dim)]">
        You're #{yourRank} of {rows.length} in this room. Your row is live from your real duels ({completed} completed). Rival rows are the game's bot league cards — in the shipped app these become real players. Tap any row for the full player card.
      </p>

      {/* Compare — you vs any rival, stat bars head-to-head */}
      {rival ? (
        <div className={`mt-4 ${cardCls} p-4`}>
          <p className="font-display flex items-center gap-2 font-extrabold">
            <Icon name="target" size={18} className="text-[var(--accent)]" /> Head-to-head
          </p>
          <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Choose a rival to compare against">
            {RIVALS.map((r) => (
              <button
                key={`${r.name}-${compareName === r.name}`}
                type="button"
                aria-pressed={compareName === r.name}
                onClick={() => setCompareName(r.name)}
                className={`rounded-full px-3 py-1.5 text-xs font-bold ${compareName === r.name ? "chip-pop" : ""}`}
                style={
                  compareName === r.name
                    ? { background: "var(--accent)", color: "var(--accent-ink)" }
                    : { background: "var(--surface2)", color: "var(--dim)", boxShadow: "inset 0 0 0 1px var(--border)" }
                }
              >
                {r.name}
              </button>
            ))}
          </div>
          <div className="mt-4 space-y-3.5">
            {compareRows.map((row) => (
              <div key={row.label}>
                <div className="flex items-baseline justify-between text-xs font-bold">
                  <span style={{ color: "var(--accent)" }}>YOU · {row.youText}</span>
                  <span className="text-[var(--dim)] uppercase">{row.label}</span>
                  <span style={{ color: "var(--text)" }}>{row.oppText} · {rival.name.toUpperCase()}</span>
                </div>
                <div className="mt-1 flex items-center gap-1.5">
                  <div className="flex h-2.5 flex-1 justify-end overflow-hidden rounded-full bg-[var(--surface2)]">
                    <div className="bar-anim h-full rounded-full bg-[var(--accent)]" style={{ width: `${clamp((row.you / row.max) * 100, 0, 100)}%` }} />
                  </div>
                  <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-[var(--surface2)]">
                    <div className="bar-anim h-full rounded-full" style={{ width: `${clamp((row.opp / row.max) * 100, 0, 100)}%`, background: "var(--red)" }} />
                  </div>
                </div>
              </div>
            ))}
          </div>
          <p className="mono mt-3 text-[11px] text-[var(--dim)]">
            Your bars are your real record ({btcTrades} BTC trades, {completed} finished duels). {rival.name}'s bars are the bot's published league card — the same card the auto-scorer plays against.
          </p>
        </div>
      ) : null}
    </section>
  );
}

// ---------- sheet scroll lock (shared by EVERY bottom sheet) ----------
// The page itself never scrolls: the SDK shell scrolls a fixed inner
// container ([data-generated-space-root], overflow: auto). Locking
// only body / documentElement — what the detail sheets used to do —
// never touches that container, and the indicator + avatar sheets
// locked nothing at all, so a scroll gesture inside those sheets
// chained straight through to the page behind them (Kass's report:
// "it scrolls behind the indicator screen instead"). This lock is
// the one mechanism every sheet uses:
//   1. The real scroll container (plus body / documentElement) gets
//      overflow locked, with its scroll position saved + restored.
//   2. Touch + wheel gestures that land OUTSIDE a sheet's own
//      [data-sheet-scroll] area are swallowed outright, so no
//      gesture can move the page under a sheet (iOS ignores the
//      overflow lock on inner scrollers — the gesture guard is
//      what actually holds there).
//   3. Scroll keys aimed outside the sheet's scroll area are
//      swallowed (a hidden-overflow page stays keyboard-scrollable).
// The sheet's own area carries data-sheet-scroll + overscroll-
// contain + touch-pan-y, so gestures inside it scroll the sheet —
// and only the sheet — all the way to its bottom. Refcounted so
// stacked / swapped sheets can never unlock each other early.
let sheetLockCount = 0;
let sheetLockSaved: Array<{ el: HTMLElement; overflow: string }> | null =
  null;
let sheetLockScrollTop = 0;

function acquireSheetLock() {
  if (sheetLockCount === 0) {
    const container = document.querySelector<HTMLElement>(
      "[data-generated-space-root]",
    );
    sheetLockScrollTop = container?.scrollTop ?? 0;
    const els = [document.body, document.documentElement, container].filter(
      (el): el is HTMLElement => el != null,
    );
    sheetLockSaved = els.map((el) => ({ el, overflow: el.style.overflow }));
    for (const el of els) {
      el.style.overflow = "hidden";
      // overflow: clip also blocks keyboard/programmatic scrolling;
      // engines without clip support ignore this and keep hidden.
      el.style.overflow = "clip";
    }
  }
  sheetLockCount += 1;
}

function releaseSheetLock() {
  sheetLockCount = Math.max(0, sheetLockCount - 1);
  if (sheetLockCount > 0 || !sheetLockSaved) return;
  for (const { el, overflow } of sheetLockSaved) {
    el.style.overflow = overflow;
  }
  sheetLockSaved = null;
  // Overflow clipping can reset the container's scroll position in
  // some engines — put the page back exactly where the player left
  // it, so closing a sheet never moves the page behind it.
  const container = document.querySelector<HTMLElement>(
    "[data-generated-space-root]",
  );
  if (container && sheetLockScrollTop > 0) {
    container.scrollTop = sheetLockScrollTop;
  }
}

function useSheetScrollLock() {
  useEffect(() => {
    acquireSheetLock();
    const scrollKeys = new Set([
      "PageDown",
      "PageUp",
      "Home",
      "End",
      "ArrowDown",
      "ArrowUp",
      " ",
    ]);
    const outsideSheet = (target: EventTarget | null) => {
      const t = target as HTMLElement | null;
      return !t?.closest?.("[data-sheet-scroll]");
    };
    const onKey = (e: KeyboardEvent) => {
      if (scrollKeys.has(e.key) && outsideSheet(e.target)) {
        e.preventDefault();
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (outsideSheet(e.target)) e.preventDefault();
    };
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && outsideSheet(e.target)) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("touchmove", onTouchMove, { passive: false });
    document.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("wheel", onWheel);
      releaseSheetLock();
    };
  }, []);
}

// ---------- indicator settings (bottom sheet, opened by the gear
// on an indicator chip on the Trade chart) ----------
// Tapping a chip itself switches the chart to that indicator (see
// switchIndicator in PortfolioSection); the gear opens this sheet
// at that indicator's section, and the sheet is for changing the
// numbers. Each parameter gets a − / + stepper AND a slider; the
// section header previews the live label (RSI(2), BB(20, 2)…). Edits
// apply to the chart behind the sheet instantly; Save stores them
// server-side (updateIndicatorSettings) so they survive reloads,
// Cancel / dismiss restores the settings the sheet opened with.
// Indicator alerts are still set from their sections here.

function PeriodControl({
  name,
  value,
  step = 1,
  format,
  field,
  onChange,
}: {
  name: string;
  value: number;
  step?: number;
  format?: (n: number) => string;
  field?: Record<string, unknown>;
  onChange: (v: number) => void;
}) {
  const shown = format ? format(value) : String(value);
  return (
    <div className="mt-2.5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-semibold text-[var(--dim)]">{name}</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label={`Decrease ${name}`}
            onClick={() => onChange(value - step)}
            className="grid h-9 w-9 place-items-center rounded-full bg-[var(--surface2)] font-display text-lg font-black"
            style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
          >
            −
          </button>
          <span className="mono w-12 text-center text-base font-bold" aria-live="polite">
            {shown}
          </span>
          <button
            type="button"
            aria-label={`Increase ${name}`}
            onClick={() => onChange(value + step)}
            className="grid h-9 w-9 place-items-center rounded-full bg-[var(--surface2)] font-display text-lg font-black"
            style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
          >
            +
          </button>
        </div>
      </div>
      <input
        {...field}
        type="range"
        step={step}
        value={value}
        aria-label={`${name} slider`}
        onChange={(e) => onChange(Number(e.target.value))}
        className="mt-1.5 w-full accent-[#c6f135]"
      />
    </div>
  );
}

// One indicator-alert row inside a settings section: the set
// button (or the already-set state) for that section's event. The
// alert binds the settings shown in the sheet at tap time — the
// note says so in plain words, because the binding is the feature:
// change the period later and the alert still watches the settings
// it was set with.
function AlertSetRow({
  label,
  note,
  isSet,
  capReached,
  busy,
  onSet,
}: {
  label: string;
  note: string;
  isSet: boolean;
  capReached: boolean;
  busy: boolean;
  onSet: () => void;
}) {
  if (isSet) {
    return (
      <div className="mt-3 border-t border-[var(--border)] pt-3">
        <p className="flex items-center gap-2 text-sm font-bold text-[var(--accent)]">
          <Icon name="check" size={14} strokeWidth={2.6} /> Alert set — {label}
        </p>
        <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
          {note} Manage it from the bell on the chart.
        </p>
      </div>
    );
  }
  return (
    <div className="mt-3 border-t border-[var(--border)] pt-3">
      <button
        type="button"
        disabled={busy || capReached}
        onClick={onSet}
        aria-label={`Set an indicator alert: ${label}`}
        className="flex w-full items-center justify-center gap-2 rounded-full py-2.5 text-sm font-bold disabled:opacity-40"
        style={{
          background: "rgba(124,92,255,0.16)",
          color: "#c9bdf5",
          boxShadow: "inset 0 0 0 1px rgba(124,92,255,0.45)",
        }}
      >
        <Icon name="bell" size={14} strokeWidth={2.2} />
        Alert me — {label}
      </button>
      <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">
        {capReached
          ? "3 indicator alerts are already active — that's the max. Delete one from the bell list on the chart first."
          : note}
      </p>
    </div>
  );
}

function IndicatorSettingsSheet({
  draft,
  focus,
  saving,
  error,
  indicatorAlerts,
  alertError,
  alertBusy,
  onSetIndicatorAlert,
  onDraft,
  onSave,
  onClose,
}: {
  draft: IndicatorSettings;
  focus: IndicatorSection;
  saving: boolean;
  error: string;
  indicatorAlerts: IndicatorAlert[];
  alertError: string;
  alertBusy: boolean;
  onSetIndicatorAlert: (
    kind: IndicatorAlertKind,
    bound: {
      rsiPeriod?: number;
      macdFast?: number;
      macdSlow?: number;
      macdSignal?: number;
    },
  ) => void;
  onDraft: (next: IndicatorSettings) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const [dragY, setDragY] = useState<number | null>(null);
  const dragStart = useRef<number | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Lock the page behind the sheet; the sheet's own area (marked
  // data-sheet-scroll below) is the only thing a gesture can scroll.
  useSheetScrollLock();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Open scrolled to the section whose chip was tapped. This sets
  // the SHEET's scrollTop directly — scrollIntoView here used to
  // scroll every scrollable ancestor, including the page behind
  // the sheet, which is half of the reported bug.
  useEffect(() => {
    const scroller = scrollRef.current;
    const el = scroller?.querySelector<HTMLElement>(`#ind-sec-${focus}`);
    if (scroller && el) {
      scroller.scrollTop = Math.max(0, el.offsetTop - scroller.offsetTop - 12);
    }
  }, [focus]);

  const set = (patch: Partial<IndicatorSettings>) =>
    onDraft({ ...draft, ...patch });

  // Which of this sheet's alerts are already active — matched
  // against the DRAFT settings shown here, so a button flips to
  // "Alert set" only for an alert bound to exactly these settings.
  const alertCapReached = indicatorAlerts.length >= 3;
  const rsi30Set = indicatorAlerts.some(
    (a) => a.kind === "rsi_cross_30" && a.rsi_period === draft.rsiPeriod,
  );
  const rsi70Set = indicatorAlerts.some(
    (a) => a.kind === "rsi_cross_70" && a.rsi_period === draft.rsiPeriod,
  );
  const macdAlertSet = indicatorAlerts.some(
    (a) =>
      a.kind === "macd_cross" &&
      a.macd_fast === draft.macdFast &&
      a.macd_slow === draft.macdSlow &&
      a.macd_signal === draft.macdSignal,
  );
  const emaAlertSet = indicatorAlerts.some((a) => a.kind === "ema_cross");

  const onDragStart = (e: ReactPointerEvent) => {
    dragStart.current = e.clientY;
    setDragY(0);
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onDragMove = (e: ReactPointerEvent) => {
    if (dragStart.current == null) return;
    setDragY(Math.max(0, e.clientY - dragStart.current));
  };
  const onDragEnd = () => {
    if (dragStart.current == null) return;
    const dy = dragY ?? 0;
    dragStart.current = null;
    setDragY(null);
    if (dy > 90) onClose();
  };
  const dragging = dragY != null;

  // Section heads carry the same plate colors as the chart chips:
  // sky = main-chart overlay, lime = sub-chart pane.
  const sectionHead = (id: IndicatorSection, title: string, note: string) => {
    const overlay = id === "ema" || id === "bb";
    return (
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h3 id={`ind-sec-${id}`} className="font-display scroll-mt-3 text-base font-black">
            {title}
          </h3>
          <span
            className="mono rounded-full px-2 py-0.5 text-[9px] font-bold tracking-widest uppercase"
            style={
              overlay
                ? { background: "var(--family-overlay-dim)", color: "var(--family-overlay-text)", boxShadow: "inset 0 0 0 1px var(--family-overlay-line)" }
                : { background: "var(--family-pane-dim)", color: "var(--family-pane-text)", boxShadow: "inset 0 0 0 1px var(--family-pane-line)" }
            }
          >
            {overlay ? "Main chart" : "Sub-chart"}
          </span>
        </div>
        <p className="mt-0.5 text-xs text-[var(--dim)]">{note}</p>
      </div>
    );
  };

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="Indicator settings">
      <button
        type="button"
        aria-label="Dismiss indicator settings"
        className="backdrop-in absolute inset-0 h-full w-full cursor-default bg-black/70"
        onClick={onClose}
      />
      <div className="pointer-events-none relative mx-auto flex h-full w-full max-w-[430px] flex-col justify-end">
        <div
          ref={scrollRef}
          data-sheet-scroll
          className={`sheet-scroll pointer-events-auto max-h-[88vh] touch-pan-y overflow-y-auto overscroll-contain rounded-t-[24px] border-t border-r border-l border-[var(--border-strong)] bg-[var(--surface)] px-5 pt-2 pb-8 ${dragging ? "" : "sheet-in"}`}
          style={dragging ? { transform: `translateY(${dragY}px)`, animation: "none" } : undefined}
        >
          <div
            className="cursor-grab touch-none px-2 pt-1.5 pb-2 active:cursor-grabbing"
            onPointerDown={onDragStart}
            onPointerMove={onDragMove}
            onPointerUp={onDragEnd}
            onPointerCancel={onDragEnd}
          >
            <span className="mx-auto block h-1.5 w-11 rounded-full bg-[var(--border-strong)]" aria-hidden />
          </div>
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-xl font-black">Indicator settings</h2>

              <p className="mt-0.5 text-sm text-[var(--dim)]">
                Change the numbers here — computed live from the real Coinbase candles, previewing on the chart as you go. Tap an indicator chip on the chart to switch to it.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close indicator settings"
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface2)] text-[var(--dim)]"
              style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
            >
              <Icon name="x" size={15} />
            </button>
          </div>

          {/* EMA overlay */}
          <div className="mt-4 rounded-2xl bg-[var(--surface2)] p-4">
            {sectionHead(
              "ema",
              emaLabel(draft),
              `Exponential moving average drawn over the price candles. The line is ${draft.emaOn ? "on" : "off"} right now — tap the EMA chip on the chart to ${draft.emaOn ? "hide" : "show"} it.`,
            )}
            <PeriodControl
              name="EMA period"
              value={draft.emaPeriod}
              field={FIELDS.updateIndicatorSettings.emaPeriod}
              onChange={(v) => set({ emaPeriod: clamp(Math.round(v), 2, 200) })}
            />
            <AlertSetRow
              label="EMA(9) crosses EMA(21)"
              note="One-shot, checked against the real Coinbase hourly candles. The pair is fixed at EMA(9) and EMA(21) — it doesn't follow your EMA overlay period above."
              isSet={emaAlertSet}
              capReached={alertCapReached}
              busy={alertBusy}
              onSet={() => onSetIndicatorAlert("ema_cross", {})}
            />
          </div>

          {/* Bollinger Bands overlay */}
          <div className="mt-3 rounded-2xl bg-[var(--surface2)] p-4">
            {sectionHead(
              "bb",
              bbLabel(draft),
              `Bands hug price at ± standard deviations from the moving average — they widen when BTC gets wild. The bands are ${draft.bbOn ? "on" : "off"} right now — tap the BB chip on the chart to ${draft.bbOn ? "hide" : "show"} them.`,
            )}
            <PeriodControl
              name="BB period"
              value={draft.bbPeriod}
              field={FIELDS.updateIndicatorSettings.bbPeriod}
              onChange={(v) => set({ bbPeriod: clamp(Math.round(v), 2, 100) })}
            />
            <PeriodControl
              name="Std. deviations"
              value={draft.bbStdDev}
              step={0.5}
              format={fmtStdDev}
              field={FIELDS.updateIndicatorSettings.bbStdDev}
              onChange={(v) => set({ bbStdDev: clamp(Math.round(v * 2) / 2, 0.5, 5) })}
            />
          </div>

          {/* RSI */}
          <div className="mt-3 rounded-2xl bg-[var(--surface2)] p-4">
            {sectionHead(
              "rsi",
              rsiLabel(draft),
              "Momentum, 0–100. Low periods react fast and spike; high periods glide smooth.",
            )}
            <PeriodControl
              name="RSI period"
              value={draft.rsiPeriod}
              field={FIELDS.updateIndicatorSettings.rsiPeriod}
              onChange={(v) => set({ rsiPeriod: clamp(Math.round(v), 2, 100) })}
            />
            <AlertSetRow
              label={`${rsiLabel(draft)} crosses 30`}
              note={`One-shot, checked against the real Coinbase hourly candles. The alert keeps ${rsiLabel(draft)} exactly as shown here — change your RSI period later and this alert still watches ${rsiLabel(draft)}.`}
              isSet={rsi30Set}
              capReached={alertCapReached}
              busy={alertBusy}
              onSet={() =>
                onSetIndicatorAlert("rsi_cross_30", { rsiPeriod: draft.rsiPeriod })
              }
            />
            <AlertSetRow
              label={`${rsiLabel(draft)} crosses 70`}
              note={`One-shot, checked against the real Coinbase hourly candles. The alert keeps ${rsiLabel(draft)} exactly as shown here — change your RSI period later and this alert still watches ${rsiLabel(draft)}.`}
              isSet={rsi70Set}
              capReached={alertCapReached}
              busy={alertBusy}
              onSet={() =>
                onSetIndicatorAlert("rsi_cross_70", { rsiPeriod: draft.rsiPeriod })
              }
            />
          </div>

          {/* MACD */}
          <div className="mt-3 rounded-2xl bg-[var(--surface2)] p-4">
            {sectionHead(
              "macd",
              macdLabel(draft),
              "Fast EMA minus slow EMA, with its own signal line and histogram.",
            )}
            <PeriodControl
              name="Fast period"
              value={draft.macdFast}
              field={FIELDS.updateIndicatorSettings.macdFast}
              onChange={(v) => set({ macdFast: clamp(Math.round(v), 2, 50) })}
            />
            <PeriodControl
              name="Slow period"
              value={draft.macdSlow}
              field={FIELDS.updateIndicatorSettings.macdSlow}
              onChange={(v) => set({ macdSlow: clamp(Math.round(v), 3, 100) })}
            />
            <PeriodControl
              name="Signal period"
              value={draft.macdSignal}
              field={FIELDS.updateIndicatorSettings.macdSignal}
              onChange={(v) => set({ macdSignal: clamp(Math.round(v), 2, 50) })}
            />
            <AlertSetRow
              label={`${macdLabel(draft)} crosses its signal line`}
              note={`One-shot, checked against the real Coinbase hourly candles. The alert keeps ${macdLabel(draft)} exactly as shown here — change your MACD settings later and this alert still watches ${macdLabel(draft)}.`}
              isSet={macdAlertSet}
              capReached={alertCapReached}
              busy={alertBusy}
              onSet={() =>
                onSetIndicatorAlert("macd_cross", {
                  macdFast: draft.macdFast,
                  macdSlow: draft.macdSlow,
                  macdSignal: draft.macdSignal,
                })
              }
            />
          </div>

          {/* Stochastic */}
          <div className="mt-3 rounded-2xl bg-[var(--surface2)] p-4">
            {sectionHead(
              "stoch",
              stochLabel(draft),
              "Where the close sits in the recent high–low range. %K is the fast line, %D its smoothing.",
            )}
            <PeriodControl
              name="%K period"
              value={draft.stochKPeriod}
              field={FIELDS.updateIndicatorSettings.stochKPeriod}
              onChange={(v) => set({ stochKPeriod: clamp(Math.round(v), 2, 100) })}
            />
            <PeriodControl
              name="%D period"
              value={draft.stochDPeriod}
              field={FIELDS.updateIndicatorSettings.stochDPeriod}
              onChange={(v) => set({ stochDPeriod: clamp(Math.round(v), 1, 50) })}
            />
          </div>

          {alertError ? (
            <p role="alert" className="mono mt-4 rounded-2xl border border-[var(--red)] px-3 py-2.5 text-[13px] text-[var(--red)]">
              {alertError}
            </p>
          ) : null}

          {error ? (
            <p role="alert" className="mono mt-4 rounded-2xl border border-[var(--red)] px-3 py-2.5 text-[13px] text-[var(--red)]">
              {error}
            </p>
          ) : null}

          <button
            type="button"
            className="mt-5 w-full rounded-full bg-[var(--accent)] py-3.5 font-display text-base font-black tracking-wide text-[var(--accent-ink)] uppercase disabled:opacity-40"
            disabled={saving}
            onClick={onSave}
          >
            {saving ? "Saving…" : "Save settings"}
          </button>
          <button
            type="button"
            className="mt-2 w-full py-2 text-center text-sm font-bold text-[var(--dim)]"
            onClick={onClose}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------- trade coach review (Trade tab only) ----------
// Every sell — a slice or a close-all — closes part of the position,
// and the Coach's Review grades that closed slice from the record
// only: the trades ledger (FIFO-matched back to the buys it closed),
// the player's own live indicator settings, and the real Coinbase
// hourly candles — the same series the Trade chart warms its
// indicators on. This game charges NO trade fees (fills are at the
// Coinbase spot price), so fee drag is reported honestly: 0 coins,
// plus any whole-coin rounding on a close-all. A number that can't
// be recomputed from the record says so instead of guessing — the
// tip only ever cites facts the sheet itself shows.

type Trade = State["trades"][number];

type CoachLot = {
  buyId: number;
  qty: number;
  price: number;
  atMs: number;
  coinsPerUnit: number;
};

type CoachSlice = {
  sellId: number;
  qty: number;
  coinsIn: number;
  coinsOut: number;
  entryPrice: number;
  entryAtMs: number;
  exitPrice: number;
  exitAtMs: number;
  matchedQty: number;
  partialClose: boolean;
};

// The exact coins a trade moved: the coin actions stamp the note
// ("N coins in" / "N coins out"); anything else falls back to the
// recorded qty × price.
function tradeCoinsTotal(t: Trade): number {
  const m = /^(\d+) coins (?:in|out)$/.exec(t.note.trim());
  return m ? Number(m[1]) : t.qty * t.price;
}

// Walk the BTC trade record once, oldest first: buys open lots,
// sells close them FIFO. Returns every sell's closed slice, which
// sell finished each buy, and the lots still open.
function buildCoachWalk(trades: Trade[]) {
  const btc = trades
    .filter((t) => t.symbol.toUpperCase() === "BTC")
    .slice()
    .sort(
      (a, b) =>
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime() ||
        a.id - b.id,
    );
  const lots: CoachLot[] = [];
  const slices = new Map<number, CoachSlice>();
  const buyClosedBy = new Map<number, number>();
  let openQty = 0;
  for (const t of btc) {
    const atMs = new Date(t.created_at).getTime();
    if (t.side === "buy") {
      const total = tradeCoinsTotal(t);
      lots.push({
        buyId: t.id,
        qty: t.qty,
        price: t.price,
        atMs,
        coinsPerUnit: t.qty > 0 ? total / t.qty : t.price,
      });
      openQty += t.qty;
    } else {
      let remaining = t.qty;
      let matchedQty = 0;
      let coinsIn = 0;
      let entryAtMs = atMs;
      let firstLot = true;
      while (remaining > 1e-9 && lots.length > 0) {
        const lot = lots[0]!;
        const take = Math.min(lot.qty, remaining);
        matchedQty += take;
        coinsIn += take * lot.coinsPerUnit;
        if (firstLot) {
          entryAtMs = lot.atMs;
          firstLot = false;
        }
        lot.qty -= take;
        remaining -= take;
        if (lot.qty <= 1e-9) {
          buyClosedBy.set(lot.buyId, t.id);
          lots.shift();
        }
      }
      openQty = Math.max(0, openQty - t.qty);
      const sellTotal = tradeCoinsTotal(t);
      slices.set(t.id, {
        sellId: t.id,
        qty: matchedQty > 0 ? matchedQty : t.qty,
        coinsIn,
        coinsOut:
          matchedQty > 0 && t.qty > 0
            ? sellTotal * (matchedQty / t.qty)
            : sellTotal,
        entryPrice: matchedQty > 0 ? coinsIn / matchedQty : 0,
        entryAtMs,
        exitPrice: t.price,
        exitAtMs: atMs,
        matchedQty,
        partialClose: openQty > 1e-9,
      });
    }
  }
  return { slices, buyClosedBy, openLots: lots };
}

// The grade rubric — deterministic, record-only: booked return on
// the closed slice does most of the work; the entry's RSI against
// the player's own settings adjusts for chasing / dip-buying; how
// much of the run the exit kept adjusts for give-back. A component
// with no data behind it (no candle coverage) simply doesn't vote.
function coachGrade(
  pnlPct: number,
  rsi: number | null,
  capture: number | null,
): { letter: string; score: number } {
  let score = 50 + clamp(pnlPct * 2.5, -35, 35);
  if (rsi != null) {
    score +=
      rsi >= 70 ? -15
      : rsi >= 60 ? -7
      : rsi >= 55 ? -2
      : rsi >= 45 ? 2
      : rsi >= 35 ? 5
      : rsi >= 30 ? 8
      : 12;
  }
  if (capture != null) {
    score += capture >= 0.8 ? 10 : capture >= 0.6 ? 5 : capture >= 0.4 ? -3 : -10;
  }
  const finalScore = Math.round(clamp(score, 0, 100));
  const letter =
    finalScore >= 85 ? "S"
    : finalScore >= 68 ? "A"
    : finalScore >= 52 ? "B"
    : finalScore >= 35 ? "C"
    : "D";
  return { letter, score: finalScore };
}

const GRADE_STYLE: Record<string, { color: string; verdict: string }> = {
  S: { color: "var(--gold)", verdict: "Excellent trade" },
  A: { color: "var(--accent)", verdict: "Good trade" },
  B: { color: "var(--teal)", verdict: "Fair trade" },
  C: { color: "var(--dim)", verdict: "Weak trade" },
  D: { color: "var(--red)", verdict: "Poor trade" },
};

function fmtHold(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h < 48) return m ? `${h}h ${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${d}d ${rh}h` : `${d}d`;
}

const fmtSignedPct = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}%`;
const fmtSignedCoins = (n: number) =>
  `${n >= 0 ? "+" : "−"}${Math.abs(Math.round(n)).toLocaleString()} coins`;

// The review sheet itself. Opens automatically after a sell closes
// a slice, and re-opens from any Trade-history row: a sell row shows
// its own review, a buy row shows the review of the close that
// finished it — or, while that buy is still open, a marked-to-market
// "still open" sheet with no grade (nothing is booked yet, so there
// is nothing honest to grade).
function CoachReviewSheet({
  target,
  trades,
  settings,
  fallbackPrice,
  onClose,
}: {
  target: { sellId: number } | { buyId: number };
  trades: Trade[];
  settings: IndicatorSettings;
  fallbackPrice?: number;
  onClose: () => void;
}) {
  // Hourly candles, 300 deep — the same fetch the Trade chart warms
  // its long-period indicators on (shared query cache).
  const candlesQ = useCandles("24H", 300);
  const candles: Candle[] = candlesQ.data?.ok ? candlesQ.data.candles : [];
  const walk = buildCoachWalk(trades);

  let slice: CoachSlice | undefined;
  let openLot: CoachLot | undefined;
  if ("sellId" in target) {
    slice = walk.slices.get(target.sellId);
  } else {
    const finisher = walk.buyClosedBy.get(target.buyId);
    if (finisher != null) slice = walk.slices.get(finisher);
    else openLot = walk.openLots.find((l) => l.buyId === target.buyId);
  }

  const markPrice =
    (candles.length ? candles[candles.length - 1]!.close : undefined) ??
    fallbackPrice;

  type Model = {
    open: boolean;
    qty: number;
    coinsIn: number;
    coinsOut: number;
    entryPrice: number;
    entryAtMs: number;
    exitPrice: number;
    exitAtMs: number;
    matched: boolean;
    partialClose: boolean;
  };
  let model: Model | null = null;
  if (slice && slice.matchedQty > 0) {
    model = {
      open: false,
      qty: slice.qty,
      coinsIn: slice.coinsIn,
      coinsOut: slice.coinsOut,
      entryPrice: slice.entryPrice,
      entryAtMs: slice.entryAtMs,
      exitPrice: slice.exitPrice,
      exitAtMs: slice.exitAtMs,
      matched: true,
      partialClose: slice.partialClose,
    };
  } else if (openLot && markPrice != null) {
    model = {
      open: true,
      qty: openLot.qty,
      coinsIn: openLot.qty * openLot.coinsPerUnit,
      coinsOut: openLot.qty * markPrice,
      entryPrice: openLot.price,
      entryAtMs: openLot.atMs,
      exitPrice: markPrice,
      exitAtMs: Date.now(),
      matched: true,
      partialClose: false,
    };
  } else if (slice) {
    // A sell whose buy isn't in the recorded history (the record
    // keeps the latest 100 trades): the exit is real, the entry
    // isn't on record, so there is nothing honest to grade.
    model = {
      open: false,
      qty: slice.qty,
      coinsIn: 0,
      coinsOut: slice.coinsOut,
      entryPrice: 0,
      entryAtMs: slice.exitAtMs,
      exitPrice: slice.exitPrice,
      exitAtMs: slice.exitAtMs,
      matched: false,
      partialClose: slice.partialClose,
    };
  }

  if (!model) {
    return (
      <BottomSheet label="Coach's Review" title="Coach's Review" subtitle="BTC/USD" onClose={onClose}>
        <p className="mt-4 text-sm leading-relaxed text-[var(--dim)]">
          This trade can't be reviewed right now — its live mark is
          unavailable. Your record itself is untouched.
        </p>
      </BottomSheet>
    );
  }

  const durMs = model.exitAtMs - model.entryAtMs;
  const pnlCoins = model.coinsOut - model.coinsIn;
  const pnlPct = model.coinsIn > 0 ? (pnlCoins / model.coinsIn) * 100 : 0;
  const movePct =
    model.entryPrice > 0
      ? (model.exitPrice / model.entryPrice - 1) * 100
      : 0;

  // Entry RSI, recomputed from the hourly candles at the candle that
  // holds the entry, with the player's own live RSI period.
  let rsiAtEntry: number | null = null;
  let rsiState: "ok" | "loading" | "unavailable" | "outofrange" = "ok";
  if (model.matched) {
    if (candlesQ.isPending) rsiState = "loading";
    else if (candles.length === 0) rsiState = "unavailable";
    else {
      const entrySec = model.entryAtMs / 1000;
      let idx = -1;
      for (let i = 0; i < candles.length; i++) {
        if (candles[i]!.t <= entrySec) idx = i;
        else break;
      }
      if (idx < 0) rsiState = "outofrange";
      else {
        const v = rsiSeries(
          candles.map((c) => c.close),
          settings.rsiPeriod,
        )[idx];
        if (v == null) rsiState = "outofrange";
        else rsiAtEntry = v;
      }
    }
  }

  // Peak of the hold from the same candles (the candle holding the
  // entry counts — it starts up to an hour before the entry stamp).
  let peak: number | null = null;
  if (model.matched) {
    const highs = candles
      .filter(
        (c) =>
          c.t * 1000 >= model.entryAtMs - 3600_000 &&
          c.t * 1000 <= model.exitAtMs,
      )
      .map((c) => c.high);
    if (highs.length) peak = Math.max(...highs, model.exitPrice);
  }
  const peakGainPct =
    peak != null && model.entryPrice > 0
      ? (peak / model.entryPrice - 1) * 100
      : null;
  let capture: number | null = null;
  let givebackPct: number | null = null;
  if (
    peak != null &&
    model.entryPrice > 0 &&
    peakGainPct != null &&
    peakGainPct > 0.5 &&
    model.exitPrice >= model.entryPrice
  ) {
    capture = clamp(
      (model.exitPrice - model.entryPrice) / (peak - model.entryPrice),
      0,
      1,
    );
    givebackPct = (1 - capture) * 100;
  }

  const grade =
    !model.open && model.matched
      ? coachGrade(pnlPct, rsiAtEntry, capture)
      : null;
  const gradeStyle = grade ? GRADE_STYLE[grade.letter] : undefined;

  // --- Line 1: entry timing vs the player's own settings ---
  const rsiName = rsiLabel(settings);
  let line1: string;
  if (!model.matched) {
    line1 =
      "The buy behind this sell isn't in your recorded trade history (your latest 100 trades are kept), so there's no entry on record to time or grade.";
  } else if (rsiState === "loading") {
    line1 = `Recomputing ${rsiName} at your entry from Coinbase's hourly candles…`;
  } else if (rsiState === "unavailable") {
    line1 = `Entry $${fmtPrice(model.entryPrice)} on ${fmtDetroitTime(model.entryAtMs / 1000)} ET — Coinbase candles are unavailable right now, so ${rsiName} at entry can't be recomputed and timing isn't graded.`;
  } else if (rsiState === "outofrange" || rsiAtEntry == null) {
    line1 = `Entry $${fmtPrice(model.entryPrice)} on ${fmtDetroitTime(model.entryAtMs / 1000)} ET — the hourly candles Coinbase returns don't reach back far enough to recompute ${rsiName} at this entry, so timing isn't graded.`;
  } else {
    const r = Math.round(rsiAtEntry);
    const zone =
      rsiAtEntry >= 70 ? "overbought"
      : rsiAtEntry <= 30 ? "oversold"
      : rsiAtEntry >= 55 ? "running hot"
      : rsiAtEntry <= 45 ? "on the cool side"
      : "mid-range";
    line1 = `You bought with ${rsiName} at ${r} — ${zone}. Entry $${fmtPrice(model.entryPrice)} · ${fmtDetroitTime(model.entryAtMs / 1000)} ET.`;
  }

  // --- Line 2: hold duration vs the move ---
  let line2: string;
  if (!model.matched) {
    line2 = `Sold ${fmtQty(model.qty)} BTC at $${fmtPrice(model.exitPrice)} on ${fmtDetroitTime(model.exitAtMs / 1000)} ET for ${Math.round(model.coinsOut).toLocaleString()} coins.`;
  } else if (model.open) {
    line2 = `Open for ${fmtHold(durMs)} so far — BTC is ${fmtSignedPct(movePct)} from your entry at the last hourly close. Nothing is booked until you sell.`;
  } else {
    let peakClause = "";
    if (peakGainPct != null && peakGainPct > 0.5) {
      if (capture != null && givebackPct != null) {
        peakClause =
          capture >= 0.5
            ? ` It peaked ${fmtSignedPct(peakGainPct)} mid-hold — you kept ${Math.round(capture * 100)}% of the run.`
            : ` It peaked ${fmtSignedPct(peakGainPct)} mid-hold — you gave back ${Math.round(givebackPct)}% of the run.`;
      } else if (movePct < 0) {
        peakClause = ` It peaked ${fmtSignedPct(peakGainPct)} mid-hold before sliding back below your entry.`;
      }
    }
    line2 = `Held ${fmtHold(durMs)} — BTC moved ${fmtSignedPct(movePct)} from your entry to your exit.${peakClause} You booked ${fmtSignedCoins(pnlCoins)} (${fmtSignedPct(pnlPct)}).`;
  }

  // --- Line 3: fee drag in coins ---
  // No fee exists to charge: the drag is only the whole-coin
  // rounding between exact position value and credited coins.
  const drag =
    model.coinsIn -
    model.qty * model.entryPrice +
    (model.qty * model.exitPrice - model.coinsOut);
  let line3: string;
  if (model.open) {
    line3 =
      "Fee drag: 0 coins so far — no sell yet, and fills are at the Coinbase spot price with no trade fee when you close.";
  } else {
    line3 =
      "Fee drag: 0 coins — this game charges no trade fees; fills are at the Coinbase spot price, so the move above is all price.";
    if (drag >= 0.05) {
      line3 += ` Whole-coin rounding on the close cost ${drag.toFixed(1)} of a coin.`;
    } else if (drag <= -0.05) {
      line3 += ` Whole-coin rounding on the close added ${Math.abs(drag).toFixed(1)} of a coin in your favor.`;
    }
  }

  // --- The tip: first rule whose facts check out wins ---
  let tip: string;
  if (!model.matched) {
    tip =
      "No tip for this one — the entry isn't on record, and the coach only calls what it can see.";
  } else if (model.open) {
    tip =
      "This trade is still open — its grade lands when you sell. Close it from the trade ticket when your exit rule says so.";
  } else if (rsiAtEntry != null && rsiAtEntry >= 70) {
    tip = `Wait for ${rsiName} under 30 — you bought at ${Math.round(rsiAtEntry)}, deep in overbought, and paid top of the range.`;
  } else if (pnlCoins > 0 && givebackPct != null && givebackPct >= 40) {
    tip = `Your winner gave back ${Math.round(givebackPct)}% before you sold — when a run stalls near its peak, taking profit sooner keeps more of it.`;
  } else if (pnlCoins < 0 && pnlPct <= -5 && durMs >= 24 * 3600_000) {
    tip = `This fell ${fmtSignedPct(pnlPct)} over ${fmtHold(durMs)} before you sold — a sooner exit caps the damage. Decide the exit price when you enter.`;
  } else if (rsiAtEntry != null && rsiAtEntry <= 30 && pnlCoins > 0) {
    tip = `Buying the dip worked — ${rsiName} was ${Math.round(rsiAtEntry)} at entry. That patience is the repeatable play.`;
  } else if (durMs < 15 * 60_000) {
    tip = `In and out in ${fmtHold(durMs)} — a hold that short is mostly noise. Give the next trade time to make its move.`;
  } else if (pnlCoins > 0 && capture != null && capture >= 0.8) {
    tip = `You sold near the top of the move and kept ${Math.round(capture * 100)}% of the run — clean exit. Same discipline next time.`;
  } else if (pnlCoins > 0) {
    tip = `Booked ${fmtSignedCoins(pnlCoins)} (${fmtSignedPct(pnlPct)}). Run the same setup again — don't size up just because this one worked.`;
  } else {
    tip = `Loss kept to ${fmtSignedCoins(pnlCoins)} (${fmtSignedPct(pnlPct)}). Small and controlled — keep the next entry the same size.`;
  }

  const subtitle = model.open
    ? `BTC/USD · still open · bought ${fmtDetroitTime(model.entryAtMs / 1000)} ET`
    : `BTC/USD · sold ${fmtDetroitTime(model.exitAtMs / 1000)} ET${model.partialClose ? " · part of your position" : ""}`;

  const lines: Array<[string, string]> = [
    ["1 · Entry timing", line1],
    ["2 · Hold & move", line2],
    ["3 · Fee drag", line3],
  ];

  return (
    <BottomSheet label="Coach's Review" title="Coach's Review" subtitle={subtitle} onClose={onClose}>
      {grade && gradeStyle ? (
        <div className="mt-4 flex items-center gap-4">
          <div
            className="grid h-16 w-16 shrink-0 place-items-center rounded-2xl bg-[var(--surface2)] font-display text-3xl font-black"
            style={{ color: gradeStyle.color, boxShadow: `inset 0 0 0 2px ${gradeStyle.color}` }}
            aria-label={`Grade ${grade.letter}`}
          >
            {grade.letter}
          </div>
          <div className="min-w-0">
            <p className="font-display text-lg leading-tight font-black">{gradeStyle.verdict}</p>
            <p className="mono mt-1 text-xs leading-relaxed text-[var(--dim)]">
              Score {grade.score}/100 · booked {fmtSignedCoins(pnlCoins)} ({fmtSignedPct(pnlPct)}) · held {fmtHold(durMs)}
            </p>
          </div>
        </div>
      ) : (
        <div className="mt-4 flex items-center gap-4">
          <div
            className="grid h-16 w-16 shrink-0 place-items-center rounded-2xl bg-[var(--surface2)] font-display text-sm font-black text-[var(--dim)]"
            style={{ boxShadow: "inset 0 0 0 2px var(--border-strong)" }}
          >
            {model.open ? "OPEN" : "—"}
          </div>
          <div className="min-w-0">
            <p className="font-display text-lg leading-tight font-black">
              {model.open ? "Still open — no grade yet" : "Not graded"}
            </p>
            <p className="mono mt-1 text-xs leading-relaxed text-[var(--dim)]">
              {model.open
                ? `Marked at the last hourly close: ${fmtSignedCoins(pnlCoins)} (${fmtSignedPct(pnlPct)}) if you sold now`
                : "The entry for this close isn't in the recorded history"}
            </p>
          </div>
        </div>
      )}

      <div className="mt-4 space-y-3">
        {lines.map(([label, text]) => (
          <div key={label} className="rounded-2xl bg-[var(--surface2)] px-4 py-3">
            <p className="mono text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">{label}</p>
            <p className="mt-1 text-sm leading-relaxed break-words">{text}</p>
          </div>
        ))}
      </div>

      <div className="purple-card mt-4 rounded-2xl px-4 py-3">
        <p className="mono text-[10px] font-bold tracking-widest text-[#c9bdf5] uppercase">Coach's tip</p>
        <p className="mt-1 text-sm leading-relaxed font-semibold break-words">{tip}</p>
      </div>

      <p className="mono mt-4 text-[10px] leading-relaxed text-[var(--faint)]">
        {grade
          ? "Graded from your trade record + Coinbase hourly candles only. The grade blends your booked return, entry RSI vs your own settings, and how much of the run you kept."
          : "From your trade record + Coinbase hourly candles only."}
      </p>
    </BottomSheet>
  );
}

// ---------- trading room: coin trading, market chart, position ----------
// One-money system: coins are the only money. Buys spend whole coins
// from the wallet at the live Coinbase price; sells close a coin-value
// slice of the position and credit coins back. The old prototype
// "Your book" table (manual price edits, legacy ETH/KAS rows) is gone
// for good — the purple position card below is THE position display.

function PortfolioSection({
  positions,
  trades,
  balance,
  indicatorSettings,
  chartSetup,
  onMoveSetupLine,
  onClearSetup,
  setFeedback,
  showToast,
  refresh,
}: {
  positions: State["positions"];
  trades: State["trades"];
  balance: number;
  indicatorSettings: IndicatorSettings;
  // Setup of the Day levels copied onto this chart (App-owned,
  // day-checked there): drawn by MarketChart, movable from its pin
  // menu, cleared from the strip under the chart. Local chart state
  // only — nothing here can place an order or move coins.
  chartSetup: ChartSetupLevels | null;
  onMoveSetupLine: (
    which: "entryLow" | "entryHigh" | "stop" | "target",
    level: number,
  ) => void;
  onClearSetup: () => void;
  setFeedback: (s: string) => void;
  showToast: (s: string) => void;
  refresh: () => void;
}) {
  // While the chart is being scrubbed, the big price readout shows
  // the scrubbed candle in place; on release it restores to live.
  const [scrubCandle, setScrubCandle] = useState<Candle | null>(null);
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [coinPick, setCoinPick] = useState<number>(50);
  const [customCoins, setCustomCoins] = useState("");
  const [range, setRange] = useState<CandleRange>("24H");
  const [chartType, setChartType] = useState<ChartType>("candles");
  // Indicator settings: seeded from the server copy (player card) so
  // a reload restores them; sheet edits preview live in local state
  // and persist through updateIndicatorSettings on Save.
  const [indSettings, setIndSettings] =
    useState<IndicatorSettings>(indicatorSettings);
  const [indFocus, setIndFocus] = useState<IndicatorSection | null>(null);
  const [indError, setIndError] = useState("");
  // Coach's Review: opens on its own when a sell closes a slice
  // (the pending ref remembers the newest trade id from before the
  // sell; the effect below spots the new sell row once the state
  // refresh lands), and re-opens from any Trade-history row tap.
  // Closing it is a plain state clear — it can never block a trade.
  const [coachTarget, setCoachTarget] = useState<
    { sellId: number } | { buyId: number } | null
  >(null);
  const pendingSellAfterIdRef = useRef<number | null>(null);
  useEffect(() => {
    const after = pendingSellAfterIdRef.current;
    if (after == null) return;
    const s = trades
      .filter((t) => t.side === "sell" && t.id > after)
      .sort((a, b) => b.id - a.id)[0];
    if (s) {
      pendingSellAfterIdRef.current = null;
      setCoachTarget({ sellId: s.id });
    }
  }, [trades]);
  const indSnapshot = useRef<IndicatorSettings>(indicatorSettings);
  // Deep history (300 real candles) so long indicator periods have
  // candles to warm up on; the visible window stays 24 / 28 / 30.
  const candlesQ = useCandles(range, 300);
  const allCandles: Candle[] = candlesQ.data?.ok ? candlesQ.data.candles : [];
  const displayCount = range === "24H" ? 24 : range === "7D" ? 28 : 30;
  const candles: Candle[] = allCandles.slice(-displayCount);

  // Price alerts (one-shot, stored server-side so they survive
  // reload): the chart draws them as gold level lines, the bell in
  // the chart controls opens their sheet, and the app-level watcher
  // fires them off the live Coinbase spot price. This query shares
  // its cache key with the watcher, so a fire or delete lands here
  // instantly.
  const queryClient = useQueryClient();
  const alertsQ = useQuery({
    queryKey: ["priceAlerts"],
    queryFn: () => api.getPriceAlerts({}),
    staleTime: 10_000,
  });
  const priceAlerts: PriceAlert[] = alertsQ.data?.alerts ?? [];
  const [alertsOpen, setAlertsOpen] = useState(false);
  const refreshAlerts = () =>
    queryClient.invalidateQueries({ queryKey: ["priceAlerts"] });
  const createAlertMut = useMutation({
    mutationFn: (a: { level: number; direction: "up" | "down" }) =>
      api.createPriceAlert(a),
    onSuccess: (r) => {
      if (r.ok) showToast(r.message);
      else setFeedback(r.message);
      refreshAlerts();
    },
    onError: () =>
      setFeedback("Alert didn't save — check your connection and try again."),
  });
  const deleteAlertMut = useMutation({
    mutationFn: (id: number) => api.deletePriceAlert({ id }),
    onSuccess: (r) => {
      if (r.ok) showToast(r.message);
      else setFeedback(r.message);
      refreshAlerts();
    },
    onError: () => setFeedback("That alert didn't delete — try again."),
  });

  // Indicator alerts (one-shot, stored server-side like the price
  // alerts): set from the indicator settings sheets — each sheet's
  // alert button binds the settings shown in that sheet — listed
  // and deleted in the same alerts sheet as price alerts, and fired
  // by the app-level watcher off the real Coinbase hourly candles.
  // This query shares its cache key with the watcher, so a set,
  // fire, or delete lands everywhere instantly.
  const indAlertsQ = useQuery({
    queryKey: ["indicatorAlerts"],
    queryFn: () => api.getIndicatorAlerts({}),
    staleTime: 10_000,
  });
  const indicatorAlerts: IndicatorAlert[] = indAlertsQ.data?.alerts ?? [];
  const [indAlertError, setIndAlertError] = useState("");
  const refreshIndAlerts = () =>
    queryClient.invalidateQueries({ queryKey: ["indicatorAlerts"] });
  const createIndAlertMut = useMutation({
    mutationFn: (a: {
      kind: IndicatorAlertKind;
      rsiPeriod?: number;
      macdFast?: number;
      macdSlow?: number;
      macdSignal?: number;
    }) => api.createIndicatorAlert(a),
    onSuccess: (r) => {
      if (r.ok) {
        showToast(r.message);
        setIndAlertError("");
      } else {
        // The refusal shows inside the settings sheet (where the
        // button lives) AND on the persistent feedback line, so it
        // is still there after the sheet closes.
        setIndAlertError(r.message);
        setFeedback(r.message);
      }
      refreshIndAlerts();
    },
    onError: () =>
      setIndAlertError("That alert didn't save — check your connection and try again."),
  });
  const deleteIndAlertMut = useMutation({
    mutationFn: (id: number) => api.deleteIndicatorAlert({ id }),
    onSuccess: (r) => {
      if (r.ok) showToast(r.message);
      else setFeedback(r.message);
      refreshIndAlerts();
    },
    onError: () => setFeedback("That alert didn't delete — try again."),
  });

  // Limit orders (one-shot, stored server-side like the alerts):
  // the chart draws them as lime/red level lines, the list button in
  // the chart controls opens their sheet, and the app-level watcher
  // fills them off the live Coinbase spot price. This query shares
  // its cache key with the watcher, so a fill or delete lands here
  // instantly.
  const limitOrdersQ = useQuery({
    queryKey: ["limitOrders"],
    queryFn: () => api.getLimitOrders({}),
    staleTime: 10_000,
  });
  const limitOrders: LimitOrder[] = limitOrdersQ.data?.orders ?? [];
  const [ordersOpen, setOrdersOpen] = useState(false);
  const refreshOrders = () =>
    queryClient.invalidateQueries({ queryKey: ["limitOrders"] });
  const createOrderMut = useMutation({
    mutationFn: (o: { level: number; side: "buy" | "sell"; coins: number }) =>
      api.createLimitOrder(o),
    onSuccess: (r) => {
      if (r.ok) showToast(r.message);
      else setFeedback(r.message);
      refreshOrders();
    },
    onError: () =>
      setFeedback("That limit order didn't save — check your connection and try again."),
  });
  const deleteOrderMut = useMutation({
    mutationFn: (id: number) => api.deleteLimitOrder({ id }),
    onSuccess: (r) => {
      if (r.ok) showToast(r.message);
      else setFeedback(r.message);
      refreshOrders();
    },
    onError: () => setFeedback("That limit order didn't delete — try again."),
  });

  // OCO bracket (one per open position, stored server-side): the
  // chart draws both legs as dashed lines, the position card sets /
  // manages it, the orders sheet cancels it, and the app-level
  // watcher fills a leg off the live Coinbase spot price. This query
  // shares its cache key with the watcher, so a fill or cancel lands
  // here instantly. Legs can also be pinned from the chart: tapping
  // "TP at $X" / "SL at $X" on the scrub pin collects one leg in
  // bracketDraft; when both legs are pinned the bracket is set
  // through the server (which validates the geometry honestly).
  const bracketQ = useQuery({
    queryKey: ["bracket"],
    queryFn: () => api.getBracket({}),
    staleTime: 10_000,
  });
  const bracket: Bracket | null = bracketQ.data?.bracket ?? null;
  const refreshBracket = () =>
    queryClient.invalidateQueries({ queryKey: ["bracket"] });
  const [bracketDraft, setBracketDraft] = useState<{
    tp: number | null;
    sl: number | null;
  }>({ tp: null, sl: null });
  const [bracketFormOpen, setBracketFormOpen] = useState(false);
  const [bracketTp, setBracketTp] = useState("");
  const [bracketSl, setBracketSl] = useState("");
  const [bracketError, setBracketError] = useState("");
  const createBracketMut = useMutation({
    mutationFn: (b: { takeProfit: number; stopLoss: number }) =>
      api.createBracket(b),
    onSuccess: (r) => {
      if (r.ok) {
        showToast(r.message);
        setBracketFormOpen(false);
        setBracketError("");
        setBracketDraft({ tp: null, sl: null });
      } else {
        // The refusal shows inline in the position-card form AND
        // on the persistent feedback line — a bracket pinned from
        // the chart has no form open, so the line is what the
        // player actually sees there.
        setBracketError(r.message);
        setFeedback(r.message);
      }
      refreshBracket();
    },
    onError: () =>
      setBracketError("That bracket didn't save — check your connection and try again."),
  });
  const deleteBracketMut = useMutation({
    mutationFn: (id: number) => api.deleteBracket({ id }),
    onSuccess: (r) => {
      if (r.ok) showToast(r.message);
      else setFeedback(r.message);
      refreshBracket();
    },
    onError: () => setFeedback("That bracket didn't cancel — try again."),
  });
  const pinBracketLeg = (leg: "take_profit" | "stop_loss", level: number) => {
    if (bracket) {
      setFeedback("This position already has a bracket — cancel it from the orders list before pinning new legs.");
      return;
    }
    if (!positions.some((p) => p.symbol.toUpperCase() === "BTC" && p.qty > 0)) {
      setFeedback("No open BTC position — a bracket protects a position you're holding. Buy BTC first.");
      return;
    }
    setBracketDraft((d) => {
      const next = leg === "take_profit" ? { ...d, tp: level } : { ...d, sl: level };
      if (next.tp != null && next.sl != null) {
        createBracketMut.mutate({ takeProfit: next.tp, stopLoss: next.sl });
      } else {
        showToast(
          leg === "take_profit"
            ? `Take-profit pinned at $${fmtPrice(level)} — now scrub the chart and pin your stop-loss with "SL at …", or set both levels from your position card.`
            : `Stop-loss pinned at $${fmtPrice(level)} — now scrub the chart and pin your take-profit with "TP at …", or set both levels from your position card.`,
        );
      }
      return next;
    });
  };

  const saveIndMut = useMutation({
    mutationFn: (s: IndicatorSettings) => api.updateIndicatorSettings(s),
    onSuccess: (r) => {
      if (r.ok) {
        showToast(r.message);
        setIndFocus(null);
        setIndError("");
        refresh();
      } else {
        setIndError(r.message);
      }
    },
    onError: (e) =>
      setIndError(
        e.message || "Settings didn't save — check your connection and try again.",
      ),
  });

  // Pattern Radar (Trade chart): a live scan of the exact candles
  // in the chart's visible window — pure client-side computation
  // over the same query data the chart draws, so the list is
  // recomputed from the current candles on every render and the
  // sheet refetches candles when it opens; nothing is ever stored
  // or served stale. The newest candle is still forming (its shape
  // is not final), so it is excluded from the scan. Selecting a
  // pattern captures its candles' timestamps, so the chart
  // highlight can never drift onto neighbouring candles when the
  // window refreshes.
  const [patternsOpen, setPatternsOpen] = useState(false);
  // Chart Intelligence: the read sheet's open state. The read
  // itself is derived below from the live candles + settings on
  // every render; the chart draws its levels only while this is
  // true, and opening/closing it mutates nothing.
  const [readOpen, setReadOpen] = useState(false);
  const [radarExpandedEnd, setRadarExpandedEnd] = useState<number | null>(null);
  const [radarPick, setRadarPick] = useState<{
    name: string;
    bias: PatternBias;
    explainer: string;
    rsiLine: string;
    ts: number[];
    endT: number;
  } | null>(null);
  const granSec = range === "24H" ? 3600 : range === "7D" ? 21600 : 86400;
  const lastWindowCandle = candles[candles.length - 1];
  const lastForming = lastWindowCandle
    ? lastWindowCandle.t + granSec > Math.floor(Date.now() / 1000)
    : false;
  const patternHits = scanPatterns(candles, lastForming);
  const patternGroups = groupPatternHits(patternHits);
  // Chart Intelligence read — computed from the exact candles in
  // view, the full fetched history (indicator warm-up), and the
  // player's live settings, on every render. Pure derivation: no
  // state, no storage, no side effects.
  const chartRead = computeChartRead(candles, allCandles, indSettings, patternHits);
  // RSI context for a hit, from the player's LIVE indicator
  // settings: Wilder RSI over the full fetched history (the same
  // warm-up the chart's own RSI uses), read at the pattern's last
  // candle. The window's offset into the full history maps the
  // hit's window index to the history index.
  const radarRsi = rsiSeries(allCandles.map((c) => c.close), indSettings.rsiPeriod);
  const radarWindowStart = allCandles.length - candles.length;
  const radarRsiLine = (hit: PatternHit): string => {
    const v = radarRsi[radarWindowStart + hit.end];
    const label = rsiLabel(indSettings);
    if (v == null) return `${label} — not enough candle history at that candle`;
    const zone =
      v >= 70 ? "overbought ground" : v <= 30 ? "oversold ground" : "mid-range, no extreme";
    return `Your ${label} read ${v.toFixed(1)} at that candle — ${zone}`;
  };
  const radarTierLabel = (tier: 1 | 2 | 3) =>
    tier === 3 ? "Three-candle signal" : tier === 2 ? "Two-candle signal" : "Single-candle signal";
  const pickPattern = (hit: PatternHit) => {
    setRadarPick({
      name: hit.name,
      bias: hit.bias,
      explainer: hit.explainer,
      rsiLine: radarRsiLine(hit),
      ts: candles.slice(hit.start, hit.end + 1).map((c) => c.t),
      endT: candles[hit.end]?.t ?? 0,
    });
    setPatternsOpen(false);
  };
  // A range switch changes the candles (and their granularity)
  // under any existing highlight — clear the pick with the window.
  useEffect(() => {
    setRadarPick(null);
  }, [range]);

  const openIndSheet = (section: IndicatorSection) => {
    indSnapshot.current = indSettings;
    setIndError("");
    setIndAlertError("");
    setIndFocus(section);
  };
  const closeIndSheet = () => {
    // Cancel semantics: unsaved previews revert to the saved setup.
    setIndSettings(indSnapshot.current);
    setIndFocus(null);
    setIndError("");
  };

  // Tap a chip = switch to that indicator, right on the chart — no
  // sheet. RSI / MACD / Stochastic swap the one oscillator pane
  // under the price chart; EMA / BB toggle their overlay line on
  // the price chart. The gear on the chip is what opens the
  // settings sheet (the numbers). A switch applies instantly and
  // persists through the same updateIndicatorSettings save the
  // sheet uses, so it sticks across reloads — silently, no toast.
  // Saves are serialized (a tap mid-save queues behind it, latest
  // wins) so rapid switching can never land out of order and
  // resurrect an older setup on the next load.
  const switchSaveRef = useRef<{
    saving: boolean;
    queued: { next: IndicatorSettings; prev: IndicatorSettings } | null;
  }>({ saving: false, queued: null });
  const persistIndicatorSwitch = (
    next: IndicatorSettings,
    prev: IndicatorSettings,
  ) => {
    const queue = switchSaveRef.current;
    if (queue.saving) {
      queue.queued = { next, prev };
      return;
    }
    queue.saving = true;
    void (async () => {
      let current = { next, prev };
      for (;;) {
        try {
          const r = await api.updateIndicatorSettings(current.next);
          if (!r.ok) throw new Error(r.message);
          refresh();
        } catch (e) {
          // Only revert when the player hasn't already switched
          // again — a queued switch carries the full newer setup
          // and its save below is what settles the state.
          if (!queue.queued) {
            setIndSettings((s) => (s === current.next ? current.prev : s));
            setFeedback(
              e instanceof Error && e.message
                ? e.message
                : "That indicator switch didn't save — check your connection and try again.",
            );
          }
        }
        const queued = queue.queued;
        queue.queued = null;
        if (!queued) break;
        current = queued;
      }
      queue.saving = false;
    })();
  };
  const switchIndicator = (section: IndicatorSection) => {
    const prev = indSettings;
    let next: IndicatorSettings;
    switch (section) {
      case "ema":
        next = { ...prev, emaOn: !prev.emaOn };
        break;
      case "bb":
        next = { ...prev, bbOn: !prev.bbOn };
        break;
      case "rsi":
      case "macd":
      case "stoch":
        // Already the pane on show — tapping it again keeps it
        // there (the pane always shows one oscillator).
        if (prev.oscillator === section) return;
        next = { ...prev, oscillator: section };
        break;
    }
    setIndSettings(next);
    persistIndicatorSwitch(next, prev);
  };

  const btcPos = positions.find((p) => p.symbol.toUpperCase() === "BTC");
  const lastC = candles[candles.length - 1];
  const livePrice = lastC?.close ?? btcPos?.current_price;
  const posValueCoins = btcPos && livePrice ? btcPos.qty * livePrice : 0;
  const posCoinsIn = btcPos ? btcPos.qty * btcPos.avg_cost : 0;
  const posPl = posValueCoins - posCoinsIn;
  const posPlPct = posCoinsIn > 0 ? (posPl / posCoinsIn) * 100 : 0;

  const customNum = Number(customCoins);
  const coinAmount = customCoins.trim() !== "" && Number.isFinite(customNum) && customNum > 0
    ? Math.floor(customNum)
    : coinPick;
  const maxBuy = balance;
  const maxSell = Math.floor(posValueCoins);
  const effectiveCoins = side === "buy"
    ? Math.min(coinAmount, Math.max(maxBuy, 0))
    : Math.min(coinAmount, Math.max(maxSell, 0));
  const estBtc = livePrice && effectiveCoins > 0 ? effectiveCoins / livePrice : 0;

  const buyMut = useMutation({
    mutationFn: (coins: number) => api.buyBtcWithCoins({ coins }),
    onSuccess: (r) => {
      // Success confirms with a spring-in toast (Details.so pattern);
      // failures stay on the persistent feedback line, never a toast.
      if (r.ok) {
        showToast(r.message);
        setCustomCoins("");
      } else {
        setFeedback(r.message);
      }
      refresh();
    },
    onError: () => setFeedback("Buy didn't go through — no coins were spent. Try again."),
  });
  const sellMut = useMutation({
    mutationFn: (args: { coins?: number; closeAll: boolean }) => api.sellBtcForCoins(args),
    onSuccess: (r) => {
      if (r.ok) {
        showToast(r.message);
        setCustomCoins("");
      } else {
        pendingSellAfterIdRef.current = null;
        setFeedback(r.message);
      }
      refresh();
    },
    onError: () => {
      pendingSellAfterIdRef.current = null;
      setFeedback("Sell didn't go through — your position is unchanged. Try again.");
    },
  });
  // Every sell runs through here so the Coach's Review knows to open
  // for the close: snapshot the newest trade id first, then let the
  // effect spot the new sell row after the refresh. The pending flag
  // self-clears after 20s so a sell that never lands in the record
  // can't pop the sheet open later.
  const doSell = (args: { coins?: number; closeAll: boolean }) => {
    const after = trades.reduce((m, t) => Math.max(m, t.id), 0);
    pendingSellAfterIdRef.current = after;
    window.setTimeout(() => {
      if (pendingSellAfterIdRef.current === after) {
        pendingSellAfterIdRef.current = null;
      }
    }, 20000);
    sellMut.mutate(args);
  };
  const livePriceMut = useMutation({
    mutationFn: () => api.refreshPrices({}),
    onSuccess: (r) => {
      setFeedback(r.message);
      if (r.ok) refresh();
    },
    onError: () =>
      setFeedback("Live price refresh failed — prices left unchanged (last known price stands)."),
  });

  const onExecute = () => {
    if (side === "buy") {
      if (!(coinAmount > 0)) { setFeedback("Pick how many coins to spend — tap a chip or type an amount."); return; }
      if (coinAmount > balance) { setFeedback(`You only have ${balance} free coins — coins in BTC or escrowed in a duel can't be spent twice.`); return; }
      buyMut.mutate(coinAmount);
    } else {
      if (!btcPos) { setFeedback("No BTC position to sell yet — buy with coins first."); return; }
      if (!(coinAmount > 0)) { setFeedback("Pick how many coins' worth of BTC to sell."); return; }
      if (coinAmount > posValueCoins + 1e-9) { setFeedback(`Your BTC position is only worth ${maxSell} coins right now — pick less, or Close all.`); return; }
      doSell({ coins: coinAmount, closeAll: false });
    }
  };

  // Bracket form: prefilled just outside BOTH the entry and the
  // live price (take-profit above, stop-loss below), so the default
  // levels pass the server's geometry checks; the player edits from
  // there and the server still validates every set.
  const openBracketForm = () => {
    if (!btcPos) return;
    const base = livePrice ?? btcPos.avg_cost;
    const tp0 = Math.max(btcPos.avg_cost, base) * 1.02;
    const sl0 = Math.min(btcPos.avg_cost, base) * 0.98;
    setBracketTp(String(Math.round(tp0 * 100) / 100));
    setBracketSl(String(Math.round(sl0 * 100) / 100));
    setBracketError("");
    setBracketFormOpen(true);
  };
  const submitBracketForm = () => {
    const tp = Number(bracketTp);
    const sl = Number(bracketSl);
    if (!Number.isFinite(tp) || !(tp > 0) || !Number.isFinite(sl) || !(sl > 0)) {
      setBracketError("Enter both levels as dollar prices — take-profit above your entry, stop-loss below it.");
      return;
    }
    createBracketMut.mutate({ takeProfit: tp, stopLoss: sl });
  };

  const firstC = candles[0];
  const chg = firstC && lastC && firstC.open > 0 ? ((lastC.close - firstC.open) / firstC.open) * 100 : null;
  const hi = candles.length ? Math.max(...candles.map((c) => c.high)) : null;
  const lo = candles.length ? Math.min(...candles.map((c) => c.low)) : null;
  const vol = candles.length ? candles.reduce((s, c) => s + c.volume, 0) : null;
  const scrollToTicket = (s: "buy" | "sell") => {
    setSide(s);
    document.getElementById("trade-ticket")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const chips = [10, 25, 50, 100];

  return (
    <section>
      <SectionTitle right="BTC/USD only · live from Coinbase">
        Chart
      </SectionTitle>

      <div className="overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5 elev">
        <div className="flex items-center gap-2">
          <p className="font-display text-base font-black">BTC · Crypto</p>
          <span className="mono rounded-full bg-[var(--accent)] px-2 py-0.5 text-[10px] font-bold tracking-wide text-[var(--accent-ink)] uppercase">sole market</span>
          <span className="ml-auto flex items-center gap-1.5">
            <span className="live-dot h-2 w-2 rounded-full bg-[var(--accent)]" aria-hidden />
            <span className="mono text-[10px] font-bold tracking-widest text-[var(--accent)] uppercase">Live</span>
          </span>
        </div>
        <p className="mono mt-2 text-[46px] leading-none font-bold tracking-tight" aria-live="off">
          {scrubCandle ? `$${fmtPrice(scrubCandle.close)}` : livePrice ? `$${fmtPrice(livePrice)}` : "—"}
        </p>
        <p className="mono mt-1.5 text-sm font-semibold" style={{ color: chg != null && chg < 0 ? "var(--red)" : "var(--accent)" }}>
          {scrubCandle ? (
            <>Scrubbing · {fmtDetroitTime(scrubCandle.t)} ET</>
          ) : (
            <>
              {chg != null ? `${chg >= 0 ? "+" : ""}${chg.toFixed(2)}% · ${range}` : "—"}
              <span className="ml-2 text-[11px] font-normal text-[var(--dim)]">Coinbase · free public API</span>
            </>
          )}
        </p>

        {/* Chart-type switch — sliding pill (Bencho). Violet family:
            chart type is its own plate, apart from the sky
            main-chart overlays and the lime sub-chart indicators
            below. Selected segment is solid violet; the track and
            unselected labels carry the dim violet tint. */}
        <div className="mt-3">
          <SlidingSegmented<ChartType>
            options={[["candles", "Candles"], ["line", "Line"], ["heikin", "Heikin-Ashi"]]}
            value={chartType}
            onChange={setChartType}
            ariaLabel="Chart type"
            pillFor={() => "var(--family-type)"}
            textFor={() => "var(--on-family-type)"}
            trackStyle={{
              background: "var(--family-type-dim)",
              boxShadow: "inset 0 0 0 1px var(--family-type-line)",
            }}
            inactiveText="var(--family-type-text)"
          />
        </div>
        {/* Indicator chips — labels always show the live settings.
            Tapping a chip switches the chart to that indicator:
            RSI / MACD / Stoch swap the oscillator pane, EMA / BB
            toggle their overlay line. The small gear on each chip
            opens the settings sheet at that indicator, where the
            numbers change. Two color families, grouped by plate:
            main-chart overlays (EMA / BB) are sky, sub-chart pane
            indicators (RSI / MACD / Stoch) are lime. Live = solid
            family fill with dark text; off / inactive = dim family
            tint + outline, so the family reads either way. */}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Chart indicators — sky chips draw on the main chart, lime chips fill the sub-chart pane; tap one to show it, tap its gear to change its numbers">
            {(
              [
                ["ema", emaLabel(indSettings), indSettings.emaOn],
                ["bb", bbLabel(indSettings), indSettings.bbOn],
                ["rsi", rsiLabel(indSettings), indSettings.oscillator === "rsi"],
                ["macd", macdLabel(indSettings), indSettings.oscillator === "macd"],
                ["stoch", stochLabel(indSettings), indSettings.oscillator === "stoch"],
              ] as Array<[IndicatorSection, string, boolean]>
            ).map(([section, label, live], chipIdx) => {
              const overlay = section === "ema" || section === "bb";
              const fam = overlay
                ? {
                    solid: "var(--family-overlay)",
                    onSolid: "var(--on-family-overlay)",
                    dim: "var(--family-overlay-dim)",
                    line: "var(--family-overlay-line)",
                    text: "var(--family-overlay-text)",
                    dividerLive: "rgba(3,42,63,0.3)",
                  }
                : {
                    solid: "var(--family-pane)",
                    onSolid: "var(--on-family-pane)",
                    dim: "var(--family-pane-dim)",
                    line: "var(--family-pane-line)",
                    text: "var(--family-pane-text)",
                    dividerLive: "rgba(10,15,0,0.25)",
                  };
              return (
                <span key={`${section}-wrap`} className="contents">
                  {chipIdx === 0 ? (
                    <span className="mono mr-0.5 text-[10px] font-bold tracking-widest uppercase" style={{ color: "var(--family-overlay-text)" }}>Main</span>
                  ) : chipIdx === 2 ? (
                    <span className="mono mr-0.5 ml-1 text-[10px] font-bold tracking-widest uppercase" style={{ color: "var(--family-pane-text)" }}>Sub</span>
                  ) : null}
                <span
                  key={`${section}-${label}-${live}`}
                  className={`inline-flex items-stretch overflow-hidden rounded-full text-xs font-bold ${live ? "chip-pop" : ""}`}
                  style={live ? { background: fam.solid, color: fam.onSolid } : { background: fam.dim, color: fam.text, boxShadow: `inset 0 0 0 1px ${fam.line}` }}
                >
                  <button
                    type="button"
                    aria-pressed={live}
                    aria-label={
                      overlay
                        ? `${label} overlay ${live ? "on" : "off"} — tap to turn it ${live ? "off" : "on"}`
                        : live
                          ? `${label} — showing in the oscillator pane`
                          : `Show ${label} in the oscillator pane`
                    }
                    onClick={() => switchIndicator(section)}
                    className="py-1.5 pr-1.5 pl-3"
                  >
                    {label}
                  </button>
                  <button
                    type="button"
                    aria-label={`${label} settings — tap to change its numbers`}
                    onClick={() => openIndSheet(section)}
                    className="grid place-items-center pr-2.5 pl-1.5"
                    style={{
                      color: live ? fam.onSolid : fam.text,
                      borderLeft: `1px solid ${live ? fam.dividerLive : fam.line}`,
                    }}
                  >
                    <Icon name="gear" size={13} strokeWidth={2} />
                  </button>
                </span>
                </span>
              );
            })}
          </div>
          {/* Pattern Radar: scans the visible candles for classic
              candlestick patterns. Neutral chip, apart from the
              indicator chips — violet now means chart type and lime
              means sub-chart indicator, so the action chips stay
              grey. It opens the radar sheet; it doesn't switch or
              adjust anything. The gold badge counts the pattern
              groups the live scan just found. */}
          <button
            type="button"
            onClick={() => {
              setRadarExpandedEnd(null);
              setPatternsOpen(true);
              // Fresh candles on every open — the scan below is
              // computed from whatever this refetch lands.
              void candlesQ.refetch();
            }}
            aria-label={
              patternGroups.length > 0
                ? `Pattern Radar — ${patternGroups.length} candlestick ${patternGroups.length === 1 ? "pattern" : "patterns"} found on the chart, tap to view`
                : "Pattern Radar — scan the chart candles for candlestick patterns"
            }
            className="relative flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-bold text-[var(--text)]"
            style={{ background: "var(--surface2)", boxShadow: "inset 0 0 0 1px var(--border-strong)" }}
          >
            <Icon name="candles" size={13} strokeWidth={2} />
            Patterns
            {patternGroups.length > 0 ? (
              <span className="mono absolute -top-1.5 -right-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-[var(--gold)] px-0.5 text-[9px] font-bold text-[#1a1200]" aria-hidden>
                {patternGroups.length}
              </span>
            ) : null}
          </button>
          {/* Chart Intelligence: a pre-trade read of the candles in
              view, computed from the player's live indicator
              settings. Neutral chip next to Patterns (lime is the
              sub-chart family now) — it opens the read sheet and
              changes nothing. */}
          <button
            type="button"
            onClick={() => {
              setReadOpen(true);
              void candlesQ.refetch();
            }}
            aria-label="Read My Chart — a computed pre-trade read of the chart: trend, support and resistance, the strongest pattern, and a buy, sell or wait call with confidence"
            className="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-bold text-[var(--text)]"
            style={{ background: "var(--surface2)", boxShadow: "inset 0 0 0 1px var(--border-strong)" }}
          >
            <Icon name="signal" size={13} strokeWidth={2} />
            Read
          </button>
        </div>
        <p className="mono mt-1 text-[10px] leading-relaxed text-[var(--faint)]">
          <span style={{ color: "var(--family-type-text)" }}>Violet = chart type</span>
          {" · "}
          <span style={{ color: "var(--family-overlay-text)" }}>sky = main chart</span>
          {" · "}
          <span style={{ color: "var(--family-pane-text)" }}>lime = sub-chart</span>
          {" — tap an indicator to show it, tap its gear to change the numbers"}
        </p>

        <div className="mt-3">
          {candles.length >= 2 ? (
            <MarketChart candles={allCandles} displayCount={displayCount} chartType={chartType} settings={indSettings} onScrub={setScrubCandle} alerts={priceAlerts} onSetAlert={(level, direction) => createAlertMut.mutate({ level, direction })} limitOrders={limitOrders} onSetLimitOrder={(level, side, coins) => createOrderMut.mutate({ level, side, coins })} bracket={bracket} onSetBracketLeg={pinBracketLeg} highlightTs={radarPick?.ts} readLevels={readOpen && chartRead ? { support: chartRead.support, resistance: chartRead.resistance } : null} setupLevels={chartSetup} onMoveSetupLine={onMoveSetupLine} />
          ) : candlesQ.isPending ? (
            <div role="status" aria-label="Loading real BTC candles from Coinbase">
              <div className="skeleton h-[190px] rounded-2xl" />
              <div className="skeleton mt-2 h-[54px] rounded-2xl" />
            </div>
          ) : (
            <p className="rounded-2xl bg-[var(--surface2)] px-4 py-6 text-center text-sm text-[var(--dim)]">
              {`${candlesQ.data?.message ?? "Chart unavailable."} Showing your stored price above.`}
            </p>
          )}
        </div>
        {(bracketDraft.tp != null || bracketDraft.sl != null) && !bracket ? (
          <p className="mono mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-2xl bg-[var(--surface2)] px-3 py-2 text-[11px] leading-relaxed text-[var(--dim)]" aria-live="polite">
            <span className="font-bold text-[var(--text)]">Bracket legs:</span>
            <span style={{ color: "var(--accent)" }}>TP {bracketDraft.tp != null ? `$${fmtPrice(bracketDraft.tp)}` : "— pin it"}</span>
            <span style={{ color: "var(--red)" }}>SL {bracketDraft.sl != null ? `$${fmtPrice(bracketDraft.sl)}` : "— pin it"}</span>
            <span>{bracketDraft.tp != null && bracketDraft.sl != null ? "Both legs pinned." : "Scrub the chart and pin the other leg — the bracket sets when both are pinned."}</span>
            <button
              type="button"
              onClick={() => setBracketDraft({ tp: null, sl: null })}
              aria-label="Clear the pinned bracket legs"
              className="ml-auto shrink-0 rounded-full bg-[var(--surface)] px-2.5 py-1 font-bold text-[var(--dim)]"
              style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
            >
              Clear
            </button>
          </p>
        ) : null}
        {radarPick ? (
          <div
            className="mt-2 rounded-2xl px-3 py-2.5"
            style={{ background: "var(--purple-card2)", boxShadow: "inset 0 0 0 1px rgba(255,201,60,0.45)" }}
            aria-live="polite"
          >
            <div className="flex items-center gap-2">
              <span
                className="mono rounded-full px-2 py-0.5 text-[9px] font-bold tracking-widest uppercase"
                style={
                  radarPick.bias === "bullish"
                    ? { background: "rgba(198,241,53,0.16)", color: "var(--accent)" }
                    : radarPick.bias === "bearish"
                      ? { background: "rgba(255,82,82,0.16)", color: "var(--red)" }
                      : { background: "rgba(255,201,60,0.16)", color: "var(--gold)" }
                }
              >
                {radarPick.bias}
              </span>
              <p className="min-w-0 flex-1 text-sm font-bold break-words">
                {radarPick.name}
                <span className="mono ml-2 text-[11px] font-semibold text-[var(--dim)]">
                  {fmtDetroitTime(radarPick.endT)} ET · highlighted in gold
                </span>
              </p>
              <button
                type="button"
                onClick={() => setRadarPick(null)}
                aria-label={`Clear the ${radarPick.name} highlight from the chart`}
                className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--surface)] text-[var(--dim)]"
                style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
              >
                <Icon name="x" size={13} />
              </button>
            </div>
            <p className="mt-1.5 text-[13px] leading-relaxed text-[#e6e0fa]">{radarPick.explainer}</p>
            <p className="mono mt-1 text-[11px] leading-relaxed text-[#c9bdf5]">{radarPick.rsiLine}</p>
          </div>
        ) : null}
        {chartSetup ? (
          <div
            className="mt-2 rounded-2xl px-3 py-2.5"
            style={{ background: "var(--purple-card2)", boxShadow: "inset 0 0 0 1px rgba(124,92,255,0.5)" }}
            aria-live="polite"
          >
            <div className="flex items-center gap-2">
              <span
                className="mono rounded-full px-2 py-0.5 text-[9px] font-bold tracking-widest uppercase"
                style={
                  chartSetup.bias === "long"
                    ? { background: "rgba(198,241,53,0.16)", color: "var(--accent)" }
                    : { background: "rgba(255,82,82,0.16)", color: "var(--red)" }
                }
              >
                {chartSetup.bias}
              </span>
              <p className="min-w-0 flex-1 text-sm font-bold break-words">
                Setup of the Day — on your chart
                <span className="mono ml-2 text-[11px] font-semibold text-[var(--dim)]">
                  violet zone · red stop · lime target
                </span>
              </p>
              <button
                type="button"
                onClick={onClearSetup}
                aria-label="Remove the copied setup lines from the chart"
                className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--surface)] text-[var(--dim)]"
                style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
              >
                <Icon name="x" size={13} />
              </button>
            </div>
            <p className="mono mt-1.5 text-[11px] leading-relaxed text-[#c9bdf5]">
              Entry ${fmtPrice(chartSetup.entryLow)} – ${fmtPrice(chartSetup.entryHigh)} · Stop ${fmtPrice(chartSetup.stop)} · Target ${fmtPrice(chartSetup.target)}. Scrub the chart and pin a price to move any line. Copying the setup placed no order and spent no coins — trade the idea with the Buy / Sell chips or the ticket below.
            </p>
          </div>
        ) : null}
        <div className="mt-3 flex items-center gap-2">
          <span className="flex shrink-0 items-center gap-1.5 px-1 text-xs font-bold text-[var(--dim)]">
            <span className="live-dot h-1.5 w-1.5 rounded-full bg-[var(--accent)]" aria-hidden /> Live
          </span>
          <div className="min-w-0 flex-1">
            {/* Range selector: neutral white/grey — lime belongs to
                the sub-chart indicators alone. */}
            <SlidingSegmented<CandleRange>
              options={[["24H", "24H"], ["7D", "7D"], ["1M", "1M"]]}
              value={range}
              onChange={setRange}
              ariaLabel="Chart range"
              pillFor={() => "var(--family-range)"}
              textFor={() => "var(--on-family-range)"}
            />
          </div>
          <button
            type="button"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface2)] text-[var(--dim)] disabled:opacity-40"
            disabled={livePriceMut.isPending}
            onClick={() => { livePriceMut.mutate(); candlesQ.refetch(); }}
            aria-label="Refresh live BTC price and chart"
          >
            <Icon name="refresh" size={17} strokeWidth={2.2} />
          </button>
          <button
            type="button"
            className="relative grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface2)] text-[var(--dim)]"
            onClick={() => setAlertsOpen(true)}
            aria-label={priceAlerts.length + indicatorAlerts.length > 0 ? `Alerts — ${priceAlerts.length + indicatorAlerts.length} active (${priceAlerts.length} price, ${indicatorAlerts.length} indicator), tap to manage` : "Alerts — none active, tap to view"}
          >
            <Icon name="bell" size={17} strokeWidth={2.2} />
            {priceAlerts.length + indicatorAlerts.length > 0 ? (
              <span className="mono absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full bg-[var(--gold)] px-0.5 text-[9px] font-bold text-[#1a1200]" aria-hidden>
                {priceAlerts.length + indicatorAlerts.length}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            className="relative grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface2)] text-[var(--dim)]"
            onClick={() => setOrdersOpen(true)}
            aria-label={`Orders — ${limitOrders.length} of 3 limit orders active${bracket ? ", bracket active" : ""}, tap to manage`}
          >
            <Icon name="list" size={17} strokeWidth={2.2} />
            {limitOrders.length + (bracket ? 1 : 0) > 0 ? (
              <span className="mono absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full bg-[var(--accent)] px-0.5 text-[9px] font-bold text-[var(--accent-ink)]" aria-hidden>
                {limitOrders.length + (bracket ? 1 : 0)}
              </span>
            ) : null}
          </button>
        </div>
        <div className="mono mt-3 grid grid-cols-3 gap-2 text-center">
          <div className="rounded-2xl bg-[var(--surface2)] px-2 py-2.5">
            <p className="text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">High</p>
            <p className="mt-0.5 text-[13px] font-bold">{hi ? `$${fmtPrice(hi)}` : "—"}</p>
          </div>
          <div className="rounded-2xl bg-[var(--surface2)] px-2 py-2.5">
            <p className="text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Low</p>
            <p className="mt-0.5 text-[13px] font-bold">{lo ? `$${fmtPrice(lo)}` : "—"}</p>
          </div>
          <div className="rounded-2xl bg-[var(--surface2)] px-2 py-2.5">
            <p className="text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Volume</p>
            <p className="mt-0.5 text-[13px] font-bold">{vol ? `${vol.toLocaleString("en-US", { maximumFractionDigits: 0 })} BTC` : "—"}</p>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-3">
          <button type="button" onClick={() => scrollToTicket("sell")} className="rounded-full bg-[var(--surface3)] py-4 font-display text-base font-black tracking-wide text-[var(--red)]" aria-label="Sell BTC for coins — jumps to the coin trade panel with Sell selected">
            Sell
          </button>
          <button type="button" onClick={() => scrollToTicket("buy")} className="rounded-full bg-[var(--accent)] py-4 font-display text-base font-black tracking-wide text-[var(--accent-ink)]" aria-label="Buy BTC with coins — jumps to the coin trade panel with Buy selected">
            Buy
          </button>
        </div>

      </div>

      {/* Position card — IN COINS (the only position display) */}
      <div className="mt-5">
        <SectionTitle right="counted in coins">Your position</SectionTitle>
        {btcPos ? (
          <div className="purple-card rounded-[var(--radius)] p-5">
            <p className="font-display text-sm font-black tracking-wide">Your Position — in coins</p>
            <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-4">
              <div className="min-w-0">
                <p className="mono text-[20px] leading-none font-bold">{Math.round(posCoinsIn).toLocaleString()}</p>
                <p className="mt-1 text-xs text-[#c9bdf5]">Coins in</p>
              </div>
              <div className="min-w-0">
                <p className="mono text-[20px] leading-none font-bold">{Math.round(posValueCoins).toLocaleString()}</p>
                <p className="mt-1 text-xs text-[#c9bdf5]">Current value (coins)</p>
              </div>
              <div className="min-w-0">
                <p className="mono text-[20px] leading-none font-bold" style={{ color: posPl >= 0 ? "var(--accent)" : "var(--red)" }}>
                  {posPl >= 0 ? "+" : "−"}{Math.abs(Math.round(posPl)).toLocaleString()}
                </p>
                <p className="mt-1 text-xs text-[#c9bdf5]">P/L (coins)</p>
              </div>
              <div className="min-w-0">
                <p className="mono text-[20px] leading-none font-bold" style={{ color: posPl >= 0 ? "var(--accent)" : "var(--red)" }}>
                  {posPlPct >= 0 ? "+" : ""}{posPlPct.toFixed(2)}%
                </p>
                <p className="mt-1 text-xs text-[#c9bdf5]">P/L %</p>
              </div>
            </div>
            <div className="mt-4 space-y-2 border-t border-white/15 pt-3 text-sm">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[#c9bdf5]">You hold</span>
                <span className="mono font-bold">{fmtQty(btcPos.qty)} BTC</span>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[#c9bdf5]">Average entry</span>
                <span className="mono font-bold">${fmtPrice(btcPos.avg_cost)}</span>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[#c9bdf5]">Free coins</span>
                <span className="mono font-bold">{balance.toLocaleString()} coins</span>
              </div>
            </div>
            {/* OCO bracket — attached to this position, lives on the
                chart as TP / SL dashed lines. One bracket per
                position; whichever leg the live price touches first
                closes the whole position and cancels the other. */}
            <div className="mt-4 border-t border-white/15 pt-3">
              {bracket ? (
                <div>
                  <p className="font-display text-sm font-black tracking-wide">Bracket guarding this position</p>
                  <div className="mt-2 space-y-2 text-sm">
                    <div className="flex items-baseline justify-between gap-2">
                      <span style={{ color: "var(--accent)" }} className="font-bold">Take-profit</span>
                      <span className="mono font-bold">${fmtPrice(bracket.take_profit)}</span>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <span style={{ color: "var(--red)" }} className="font-bold">Stop-loss</span>
                      <span className="mono font-bold">${fmtPrice(bracket.stop_loss)}</span>
                    </div>
                  </div>
                  <p className="mono mt-2 text-[11px] leading-relaxed text-[#c9bdf5]">
                    Whichever level the live price touches first closes the whole position at the live price — the other leg cancels itself.
                  </p>
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      onClick={() => setOrdersOpen(true)}
                      aria-label="Manage the bracket in the orders list"
                      className="flex-1 rounded-full bg-white/10 py-2.5 font-display text-sm font-black tracking-wide text-white"
                    >
                      Manage
                    </button>
                    <button
                      type="button"
                      disabled={deleteBracketMut.isPending}
                      onClick={() => deleteBracketMut.mutate(bracket.id)}
                      aria-label={`Cancel bracket: take-profit $${fmtPrice(bracket.take_profit)}, stop-loss $${fmtPrice(bracket.stop_loss)}`}
                      className="flex-1 rounded-full py-2.5 font-display text-sm font-black tracking-wide text-[var(--red)] disabled:opacity-40"
                      style={{ boxShadow: "inset 0 0 0 1px var(--red)" }}
                    >
                      Cancel bracket
                    </button>
                  </div>
                </div>
              ) : bracketFormOpen ? (
                <div>
                  <p className="font-display text-sm font-black tracking-wide">Set a bracket — take-profit &amp; stop-loss</p>
                  <p className="mono mt-1 text-[11px] leading-relaxed text-[#c9bdf5]">
                    Take-profit above your entry ${fmtPrice(btcPos.avg_cost)}, stop-loss below it. You can also pin both legs from the chart with the TP / SL chips.
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <div>
                      <label className="mono text-[10px] font-bold tracking-widest uppercase" style={{ color: "var(--accent)" }} htmlFor="bracket-tp">Take-profit $</label>
                      <input
                        id="bracket-tp"
                        aria-label="Take-profit price in dollars"
                        inputMode="decimal"
                        {...FIELDS.createBracket.takeProfit}
                        className="mono mt-1 w-full rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-white"
                        value={bracketTp}
                        onChange={(e) => setBracketTp(e.target.value)}
                      />
                    </div>
                    <div>
                      <label className="mono text-[10px] font-bold tracking-widest uppercase" style={{ color: "var(--red)" }} htmlFor="bracket-sl">Stop-loss $</label>
                      <input
                        id="bracket-sl"
                        aria-label="Stop-loss price in dollars"
                        inputMode="decimal"
                        {...FIELDS.createBracket.stopLoss}
                        className="mono mt-1 w-full rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-white"
                        value={bracketSl}
                        onChange={(e) => setBracketSl(e.target.value)}
                      />
                    </div>
                  </div>
                  {bracketError ? (
                    <p className="mono mt-2 text-xs leading-relaxed" style={{ color: "var(--red)" }} role="alert">{bracketError}</p>
                  ) : null}
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      disabled={createBracketMut.isPending}
                      onClick={submitBracketForm}
                      aria-label="Set the bracket with these take-profit and stop-loss levels"
                      className="flex-1 rounded-full bg-[var(--accent)] py-2.5 font-display text-sm font-black tracking-wide text-[var(--accent-ink)] disabled:opacity-40"
                    >
                      Set bracket
                    </button>
                    <button
                      type="button"
                      onClick={() => { setBracketFormOpen(false); setBracketError(""); }}
                      aria-label="Close the bracket form without setting a bracket"
                      className="flex-1 rounded-full bg-white/10 py-2.5 font-display text-sm font-black tracking-wide text-white"
                    >
                      Not now
                    </button>
                  </div>
                </div>
              ) : (
                <div>
                  <button
                    type="button"
                    onClick={openBracketForm}
                    aria-label="Set a bracket: take-profit and stop-loss levels guarding this position"
                    className="w-full rounded-full bg-[var(--accent)] py-2.5 font-display text-sm font-black tracking-wide text-[var(--accent-ink)]"
                  >
                    Set bracket — TP / SL
                  </button>
                  <p className="mono mt-2 text-[11px] leading-relaxed text-[#c9bdf5]">
                    Guard this position: a take-profit above and a stop-loss below. First touch closes it all; the other leg cancels itself.
                  </p>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="rounded-[var(--radius)] bg-[var(--surface2)] px-4 py-4">
            <p className="font-display text-sm font-black">No BTC position yet — 0 coins in BTC</p>
            <p className="mt-1 text-sm text-[var(--dim)]">
              Your bankroll is {balance.toLocaleString()} free coins. Spend coins below to open
              your first position at the live price — selling credits coins straight back.
            </p>
          </div>
        )}
      </div>

      {/* Coin trade panel — spend coins to buy, sell back into coins */}
      <div className="mt-5">
        <SectionTitle right="one wallet for trades and duel wagers">Trade ticket</SectionTitle>
      </div>
      <div id="trade-ticket" className={`elev scroll-mt-20 ${cardCls} p-4`}>
        <p className="font-display flex items-center gap-2 font-extrabold">
          <Icon name="bolt" size={18} className="text-[var(--accent)]" /> Trade with coins — BTC/USD
        </p>
        <p className="mono mt-1 text-xs leading-relaxed text-[var(--dim)]">
          One wallet for everything: coins buy BTC here and escrow your duel
          wagers in Battle. Coins sitting in BTC aren't free to wager until
          you sell. Every trade feeds your duel score.
        </p>
        <div className="mt-3">
          <SlidingSegmented<"buy" | "sell">
            options={[["buy", "BUY WITH COINS"], ["sell", "SELL FOR COINS"]]}
            value={side}
            onChange={setSide}
            ariaLabel="Trade side"
            pillFor={(v) => (v === "buy" ? "var(--accent)" : "var(--red)")}
            textFor={(v) => (v === "buy" ? "var(--accent-ink)" : "#ffffff")}
            rounded="rounded-[var(--radius)]"
          />
        </div>

        <p className="mono mt-3 text-xs text-[var(--dim)]">
          {side === "buy"
            ? `Free coins: ${balance.toLocaleString()} — pick how many to spend`
            : `Position value: ${Math.round(posValueCoins).toLocaleString()} coins — pick how many coins' worth to sell`}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2" role="group" aria-label="Coin amount quick picks">
          {chips.map((amt) => {
            const selected = customCoins.trim() === "" && coinPick === amt;
            return (
              <button
                key={`${amt}-${selected}`}
                type="button"
                aria-pressed={selected}
                onClick={() => { setCoinPick(amt); setCustomCoins(""); }}
                className={`rounded-full px-4 py-2 font-display text-sm font-extrabold ${selected ? "chip-pop" : ""}`}
                style={selected
                  ? { background: "var(--accent)", color: "var(--accent-ink)" }
                  : { background: "var(--surface2)", color: "var(--text)", boxShadow: "inset 0 0 0 1px var(--border)" }}
              >
                {amt}
              </button>
            );
          })}
          <button
            type="button"
            aria-label={side === "buy" ? "Max: spend all free coins" : "Max: sell the whole position value"}
            onClick={() => {
              if (side === "buy") { setCustomCoins(balance > 0 ? String(balance) : ""); }
              else if (maxSell > 0) { setCustomCoins(String(maxSell)); }
            }}
            className="rounded-full px-4 py-2 font-display text-sm font-extrabold"
            style={{ background: "var(--surface2)", color: "var(--gold)", boxShadow: "inset 0 0 0 1px var(--border)" }}
          >
            Max
          </button>
          <label className="sr-only" htmlFor="trade-coins-custom">Custom coin amount</label>
          <input
            id="trade-coins-custom"
            inputMode="numeric"
            {...FIELDS.buyBtcWithCoins.coins}
            className="mono w-28 rounded-full border border-[var(--border)] bg-[var(--surface2)] px-3 py-2"
            placeholder="Coins"
            value={customCoins}
            onChange={(e) => setCustomCoins(e.target.value)}
          />
        </div>
        <p className="mono mt-2.5 text-xs text-[var(--dim)]" aria-live="polite">
          {livePrice
            ? side === "buy"
              ? `${coinAmount.toLocaleString()} coins ≈ ${estBtc.toFixed(6)} BTC at $${fmtPrice(livePrice)}`
              : `${coinAmount.toLocaleString()} coins' worth ≈ ${estBtc.toFixed(6)} BTC at $${fmtPrice(livePrice)}`
            : "Live price needed to preview — it loads with the chart."}
        </p>
        <button
          type="button"
          className="mt-3 w-full rounded-[var(--radius)] py-3.5 font-display text-base font-black tracking-wide disabled:opacity-40"
          style={side === "buy" ? { background: "var(--accent)", color: "var(--accent-ink)" } : { background: "var(--red)", color: "#fff" }}
          disabled={buyMut.isPending || sellMut.isPending || (side === "buy" ? balance <= 0 : !btcPos)}
          onClick={onExecute}
        >
          {side === "buy" ? `BUY BTC — SPEND ${coinAmount.toLocaleString()} COINS` : `SELL — GET ${coinAmount.toLocaleString()} COINS`}
        </button>
        {side === "sell" && btcPos ? (
          <button
            type="button"
            className="mt-2 w-full rounded-[var(--radius)] border border-[var(--red)] py-3 font-display text-sm font-black tracking-wide text-[var(--red)] disabled:opacity-40"
            disabled={sellMut.isPending}
            onClick={() => doSell({ closeAll: true })}
            aria-label="Close all: sell the entire BTC position for its current coin value"
          >
            Close all — sell everything ({Math.round(posValueCoins).toLocaleString()} coins)
          </button>
        ) : null}
        {side === "buy" && balance <= 0 ? (
          <p className="mono mt-2 text-xs text-[var(--dim)]">No free coins right now — sell BTC or win a duel to refill the wallet.</p>
        ) : null}
      </div>

      {trades.length > 0 ? (
        <div className="mt-4">
          <p className="mb-2 text-xs font-semibold tracking-wide text-[var(--dim)] uppercase">
            Trade history — tap a trade for its coach's review
          </p>
          <div className={`overflow-hidden ${cardCls}`} style={{ borderRadius: "var(--radius)" }}>
            {trades.slice(0, 10).map((t, i) => (
              <button
                key={t.id}
                type="button"
                aria-label={`Coach's review for this ${t.side} trade on ${fmtDate(t.created_at)}`}
                onClick={() =>
                  setCoachTarget(
                    t.side === "sell" ? { sellId: t.id } : { buyId: t.id },
                  )
                }
                className={`flex w-full items-baseline justify-between gap-2 bg-[var(--surface)] px-4 py-2.5 text-left ${i > 0 ? "border-t border-[var(--border)]" : ""}`}
              >
                <span className="mono min-w-0 text-sm break-words">
                  <span className="font-semibold" style={{ color: t.side === "buy" ? "var(--gain)" : "var(--loss)" }}>
                    {t.side.toUpperCase()}
                  </span>{" "}
                  {fmtQty(t.qty)} BTC/USD @ ${fmtPrice(t.price)}
                  <span className="text-[var(--dim)]"> · {Math.round(t.qty * t.price).toLocaleString()} coins</span>
                  {t.note ? <span className="text-[var(--dim)]"> · {t.note}</span> : null}
                </span>
                <span className="mono shrink-0 text-xs text-[var(--dim)]">
                  {fmtDate(t.created_at)}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {alertsOpen ? (
        <BottomSheet
          label="Alerts"
          title="Alerts"
          subtitle="One-shot BTC/USD alerts, checked while the app is open. Price alerts watch the live Coinbase spot price; indicator alerts watch the real Coinbase hourly candles, computed with the settings each alert was set with. An alert fires once, then clears itself."
          onClose={() => setAlertsOpen(false)}
        >
          <p className={`${labelCls} mt-5`}>Indicator alerts</p>
          {indicatorAlerts.length === 0 ? (
            <p className="mt-2 rounded-2xl bg-[var(--surface2)] px-4 py-4 text-sm text-[var(--dim)]">
              None set. Tap the gear on an indicator's chart chip to open its
              settings — RSI, MACD, and the EMA section each carry their own{" "}
              <span className="font-bold" style={{ color: "#c9bdf5" }}>Alert me</span>{" "}
              button, bound to the settings shown there.
            </p>
          ) : (
            <div className="mt-2 space-y-2">
              {indicatorAlerts.map((a) => (
                <div
                  key={a.id}
                  className="flex items-center gap-3 rounded-2xl bg-[var(--surface2)] px-4 py-3"
                >
                  <span
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-full"
                    style={{
                      background: "rgba(124,92,255,0.16)",
                      color: "#c9bdf5",
                    }}
                    aria-hidden
                  >
                    <Icon name="signal" size={15} strokeWidth={2.2} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="mono text-sm font-bold break-words">
                      {indicatorAlertLabel(a)}
                    </p>
                    <p className="mono text-[11px] text-[var(--faint)]">
                      Set {fmtDetroitTime(new Date(a.created_at).getTime() / 1000)} ET · watches these exact settings, even if yours change
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={deleteIndAlertMut.isPending}
                    onClick={() => deleteIndAlertMut.mutate(a.id)}
                    aria-label={`Delete indicator alert: ${indicatorAlertLabel(a)}`}
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface)] text-[var(--red)] disabled:opacity-40"
                    style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
                  >
                    <Icon name="x" size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <p className={`${labelCls} mt-5`}>Price alerts</p>
          {priceAlerts.length === 0 ? (
            <p className="mt-2 rounded-2xl bg-[var(--surface2)] px-4 py-4 text-sm text-[var(--dim)]">
              None set. Scrub the chart to a price, release, and tap{" "}
              <span className="font-bold text-[var(--gold)]">+ Alert</span> to set one.
            </p>
          ) : (
            <div className="mt-2 space-y-2">
              {priceAlerts.map((a) => (
                <div
                  key={a.id}
                  className="flex items-center gap-3 rounded-2xl bg-[var(--surface2)] px-4 py-3"
                >
                  <span
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-sm font-bold"
                    style={{
                      background: "rgba(255,201,60,0.14)",
                      color: "var(--gold)",
                    }}
                    aria-hidden
                  >
                    {a.direction === "up" ? "▲" : "▼"}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="mono text-sm font-bold break-words">
                      ${fmtPrice(a.level)}{" "}
                      <span className="text-[var(--dim)]">
                        · crossing {a.direction}
                      </span>
                    </p>
                    <p className="mono text-[11px] text-[var(--faint)]">
                      Set {fmtDetroitTime(new Date(a.created_at).getTime() / 1000)} ET
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={deleteAlertMut.isPending}
                    onClick={() => deleteAlertMut.mutate(a.id)}
                    aria-label={`Delete alert: BTC crossing ${a.direction} through $${fmtPrice(a.level)}`}
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface)] text-[var(--red)] disabled:opacity-40"
                    style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
                  >
                    <Icon name="x" size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <p className="mono mt-4 text-[10px] leading-relaxed text-[var(--faint)]">
            Price alerts {priceAlerts.length} of 3 · Indicator alerts {indicatorAlerts.length} of 3 — each kind has its own max of 3 · deleting an alert means it never fires
          </p>
        </BottomSheet>
      ) : null}

      {ordersOpen ? (
        <BottomSheet
          label="Orders"
          title="Orders"
          subtitle="One-shot BTC/USD orders and the bracket on your position, checked against the live Coinbase spot price while the app is open. When the live price touches a level, it fills once at that live price — whole coins, no trade fee, same as a market trade — then clears itself. A bracket leg that fills cancels the other leg in the same step."
          onClose={() => setOrdersOpen(false)}
        >
          {bracket ? (
            <div className="mt-4 rounded-2xl bg-[var(--surface2)] px-4 py-3">
              <div className="flex items-center gap-3">
                <span
                  className="mono grid h-9 w-9 shrink-0 place-items-center rounded-full text-[10px] font-bold"
                  style={{ background: "rgba(198,241,53,0.14)", color: "var(--accent)" }}
                  aria-hidden
                >
                  OCO
                </span>
                <div className="min-w-0 flex-1">
                  <p className="mono text-sm font-bold break-words">
                    Bracket on your BTC position{" "}
                    <span className="text-[var(--dim)]">· entry ${fmtPrice(bracket.entry_price)}</span>
                  </p>
                  <p className="mono text-[11px] text-[var(--faint)]">
                    Set {fmtDetroitTime(new Date(bracket.created_at).getTime() / 1000)} ET · first touch closes the whole position
                  </p>
                </div>
                <button
                  type="button"
                  disabled={deleteBracketMut.isPending}
                  onClick={() => deleteBracketMut.mutate(bracket.id)}
                  aria-label={`Cancel bracket: take-profit $${fmtPrice(bracket.take_profit)}, stop-loss $${fmtPrice(bracket.stop_loss)}`}
                  className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface)] text-[var(--red)] disabled:opacity-40"
                  style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
                >
                  <Icon name="x" size={14} />
                </button>
              </div>
              <div className="mt-3 space-y-1.5 border-t border-[var(--border)] pt-2.5">
                <p className="mono flex items-baseline justify-between gap-2 text-sm">
                  <span className="font-bold" style={{ color: "var(--accent)" }}>Take-profit</span>
                  <span className="font-bold">${fmtPrice(bracket.take_profit)}</span>
                </p>
                <p className="mono flex items-baseline justify-between gap-2 text-sm">
                  <span className="font-bold" style={{ color: "var(--red)" }}>Stop-loss</span>
                  <span className="font-bold">${fmtPrice(bracket.stop_loss)}</span>
                </p>
              </div>
            </div>
          ) : null}
          {limitOrders.length === 0 ? (
            <p className="mt-4 rounded-2xl bg-[var(--surface2)] px-4 py-5 text-center text-sm text-[var(--dim)]">
              {bracket
                ? "No active limit orders — your bracket above is guarding the position."
                : <>No active limit orders. Scrub the chart to a price, release, and tap{" "}
                  <span className="font-bold text-[var(--accent)]">Buy</span> or{" "}
                  <span className="font-bold text-[var(--red)]">Sell</span> at that level to set one.</>}
            </p>
          ) : (
            <div className="mt-4 space-y-2">
              {limitOrders.map((o) => (
                <div
                  key={o.id}
                  className="flex items-center gap-3 rounded-2xl bg-[var(--surface2)] px-4 py-3"
                >
                  <span
                    className="mono grid h-9 w-9 shrink-0 place-items-center rounded-full text-[11px] font-bold"
                    style={
                      o.side === "buy"
                        ? { background: "rgba(198,241,53,0.14)", color: "var(--accent)" }
                        : { background: "rgba(255,82,82,0.14)", color: "var(--red)" }
                    }
                    aria-hidden
                  >
                    {o.side === "buy" ? "BUY" : "SELL"}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="mono text-sm font-bold break-words">
                      ${fmtPrice(o.level)}{" "}
                      <span className="text-[var(--dim)]">
                        · {o.side === "buy" ? "spend" : "sell"} {o.coins.toLocaleString()} coins
                      </span>
                    </p>
                    <p className="mono text-[11px] text-[var(--faint)]">
                      Set {fmtDetroitTime(new Date(o.created_at).getTime() / 1000)} ET · fills at the live price on touch
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={deleteOrderMut.isPending}
                    onClick={() => deleteOrderMut.mutate(o.id)}
                    aria-label={`Delete limit order: ${o.side} ${o.coins} coins at $${fmtPrice(o.level)}`}
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface)] text-[var(--red)] disabled:opacity-40"
                    style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
                  >
                    <Icon name="x" size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <p className="mono mt-4 text-[10px] leading-relaxed text-[var(--faint)]">
            {limitOrders.length} of 3 limit orders active{bracket ? " · bracket active" : ""} · deleting an order means it never fills · cancelling the bracket clears both legs at once
          </p>
        </BottomSheet>
      ) : null}

      {readOpen ? (
        <BottomSheet
          label="Read My Chart"
          title="Read My Chart"
          subtitle={`A computed pre-trade read of the ${candles.length} real Coinbase candles in view (${range} view) and your live indicator settings. The support and resistance lines are on your chart while this sheet is open.`}
          onClose={() => setReadOpen(false)}
        >
          {!chartRead ? (
            <p className="mt-4 rounded-2xl bg-[var(--surface2)] px-4 py-5 text-center text-sm text-[var(--dim)]">
              Coinbase candles aren't loaded right now, so there's nothing honest to read. The read is computed from the same candles the chart draws — once they're back, so is the read.
            </p>
          ) : (
            <>
              {/* Verdict */}
              <div className="purple-card mt-4 rounded-[var(--radius)] p-4">
                <div className="flex items-center gap-2.5">
                  <span
                    className="mono rounded-full px-3 py-1.5 text-sm font-black tracking-wide uppercase"
                    style={
                      chartRead.verdict === "buy"
                        ? { background: "var(--accent)", color: "var(--accent-ink)" }
                        : chartRead.verdict === "sell"
                          ? { background: "var(--red)", color: "#ffffff" }
                          : { background: "var(--gold)", color: "#1a1200" }
                    }
                  >
                    {chartRead.verdict === "wait" ? "Wait" : chartRead.verdict}
                  </span>
                  <span className="mono text-sm font-bold text-[#d8cff7]">
                    {chartRead.confidence}% confidence
                  </span>
                  <span className="mono ml-auto text-[11px] text-[#b7a6ff]">
                    BTC ${fmtPrice(chartRead.lastPrice)}
                  </span>
                </div>
                <div className="mt-3 h-2.5 overflow-hidden rounded-full bg-black/30">
                  <div
                    className="bar-anim h-full rounded-full"
                    style={{
                      width: `${chartRead.confidence}%`,
                      background:
                        chartRead.verdict === "buy"
                          ? "var(--accent)"
                          : chartRead.verdict === "sell"
                            ? "var(--red)"
                            : "var(--gold)",
                    }}
                  />
                </div>
                <p className="mt-2.5 text-sm leading-relaxed text-[#e6e0fa]">{chartRead.trendLine}</p>
                <p className="mono mt-2 flex items-start gap-1.5 text-[12px] leading-relaxed font-semibold text-[var(--gold)]">
                  <Icon name="target" size={14} className="mt-px shrink-0" />
                  {chartRead.flipLine}
                </p>
              </div>

              {/* Key levels */}
              <p className={`${labelCls} mt-5`}>Key levels — from these candles</p>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <div className="rounded-2xl bg-[var(--surface2)] px-4 py-3">
                  <p className="mono text-[10px] font-bold tracking-widest uppercase" style={{ color: "var(--gold)" }}>
                    Resistance
                  </p>
                  <p className="mono mt-1 text-lg leading-none font-bold">${fmtPrice(chartRead.resistance)}</p>
                  <p className="mono mt-1 text-[11px] text-[var(--dim)]">
                    {chartRead.resistanceDistPct >= 0 ? "+" : ""}{chartRead.resistanceDistPct.toFixed(2)}% above price · gold line on the chart
                  </p>
                </div>
                <div className="rounded-2xl bg-[var(--surface2)] px-4 py-3">
                  <p className="mono text-[10px] font-bold tracking-widest uppercase" style={{ color: "var(--teal)" }}>
                    Support
                  </p>
                  <p className="mono mt-1 text-lg leading-none font-bold">${fmtPrice(chartRead.support)}</p>
                  <p className="mono mt-1 text-[11px] text-[var(--dim)]">
                    {chartRead.supportDistPct.toFixed(2)}% below price · teal line on the chart
                  </p>
                </div>
              </div>
              <p className="mono mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
                Nearest swing high / low in the visible window (a candle whose high or low tops its 5-candle neighbourhood), falling back to the window's high / low when no swing sits on that side.
              </p>

              {/* Indicator readings — the player's LIVE settings */}
              <p className={`${labelCls} mt-5`}>Your indicators, right now</p>
              <div className="mt-2 space-y-2">
                <div className="flex items-baseline justify-between gap-2 rounded-2xl bg-[var(--surface2)] px-4 py-3">
                  <span className="mono text-sm font-bold">{rsiLabel(indSettings)}</span>
                  <span className="mono text-sm font-bold" style={{ color: chartRead.rsi != null && chartRead.rsi >= 70 ? "var(--red)" : chartRead.rsi != null && chartRead.rsi <= 30 ? "var(--accent)" : "var(--text)" }}>
                    {chartRead.rsi != null
                      ? `${chartRead.rsi.toFixed(1)} — ${chartRead.rsi >= 70 ? "overbought" : chartRead.rsi <= 30 ? "oversold" : "mid-range"}`
                      : "warming up"}
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-2 rounded-2xl bg-[var(--surface2)] px-4 py-3">
                  <span className="mono text-sm font-bold">{emaLabel(indSettings)}</span>
                  <span className="mono text-sm font-bold">
                    {chartRead.ema != null
                      ? `$${fmtPrice(chartRead.ema)} — price ${chartRead.priceVsEmaPct != null ? `${chartRead.priceVsEmaPct >= 0 ? "+" : "−"}${Math.abs(chartRead.priceVsEmaPct).toFixed(2)}% ${chartRead.priceVsEmaPct >= 0 ? "above" : "below"}` : ""}`
                      : "warming up"}
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-2 rounded-2xl bg-[var(--surface2)] px-4 py-3">
                  <span className="mono text-sm font-bold">{macdLabel(indSettings)}</span>
                  <span className="mono text-sm font-bold" style={{ color: chartRead.macdHist != null && chartRead.macdHist < 0 ? "var(--red)" : "var(--accent)" }}>
                    {chartRead.macdHist != null
                      ? `Histogram ${chartRead.macdHist >= 0 ? "+" : "−"}${Math.abs(chartRead.macdHist).toFixed(1)} — ${chartRead.macdHist >= 0 ? "momentum up" : "momentum down"}`
                      : "warming up"}
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-2 rounded-2xl bg-[var(--surface2)] px-4 py-3">
                  <span className="mono text-sm font-bold">{stochLabel(indSettings)}</span>
                  <span className="mono text-sm font-bold">
                    {chartRead.stochK != null
                      ? `%K ${chartRead.stochK.toFixed(1)}${chartRead.stochK >= 80 ? " — overbought zone" : chartRead.stochK <= 20 ? " — oversold zone" : ""}`
                      : "warming up"}
                  </span>
                </div>
              </div>
              <p className="mono mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
                Every reading uses your live settings — change {rsiLabel(indSettings)} in the indicator sheet and this read recomputes on the new period.
              </p>

              {/* Strongest pattern */}
              <p className={`${labelCls} mt-5`}>Strongest pattern</p>
              {chartRead.pattern ? (
                <div className="mt-2 flex items-center gap-3 rounded-2xl bg-[var(--surface2)] px-3 py-3">
                  <PatternMini candles={candles.slice(chartRead.pattern.start, chartRead.pattern.end + 1)} />
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-display text-[15px] leading-tight font-black break-words">{chartRead.pattern.name}</span>
                      <PatternBiasChip bias={chartRead.pattern.bias} />
                    </p>
                    <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">{chartRead.pattern.explainer}</p>
                  </div>
                </div>
              ) : (
                <p className="mt-2 rounded-2xl bg-[var(--surface2)] px-4 py-3 text-sm text-[var(--dim)]">
                  No classic candlestick pattern in these candles right now — Pattern Radar agrees.
                </p>
              )}

              {/* How the verdict was reached */}
              <p className={`${labelCls} mt-5`}>How this read was reached</p>
              <div className="mt-2 space-y-1.5">
                {chartRead.reasons.map((r) => (
                  <p key={r} className="mono text-[12px] leading-relaxed text-[var(--dim)]">
                    · {r}
                  </p>
                ))}
                <p className="mono text-[12px] leading-relaxed font-bold text-[var(--text)]">
                  Tally {chartRead.score >= 0 ? "+" : "−"}{Math.abs(chartRead.score)} → {chartRead.verdict.toUpperCase()} read · confidence counts how strongly the signals agree
                </p>
              </div>

              <p className="mono mt-4 rounded-2xl border border-[var(--border)] px-4 py-3 text-[11px] leading-relaxed text-[var(--dim)]">
                This is a computed read from the game's own indicators over the real Coinbase candles in view — not an analyst's opinion and not a promise. It can be wrong: indicators describe the candles that already happened, and the next candle owes them nothing. Opening this read changed no coins, positions, or orders.
              </p>
            </>
          )}
        </BottomSheet>
      ) : null}

      {patternsOpen ? (
        <BottomSheet
          label="Pattern Radar"
          title="Pattern Radar"
          subtitle={`Live scan of the ${candles.length} real Coinbase candles on your chart (${range} view) — recomputed from the candles every time you open it; nothing is stored.${lastForming ? " The newest candle is still forming, so it isn't scanned yet." : ""} Tap a pattern to highlight its candles on the chart.`}
          onClose={() => setPatternsOpen(false)}
        >
          {candles.length < 2 ? (
            <p className="mt-4 rounded-2xl bg-[var(--surface2)] px-4 py-5 text-center text-sm text-[var(--dim)]">
              Coinbase candles aren't loaded right now, so there's nothing to scan. The radar reads the same candles the chart draws — once they're back, so is the scan.
            </p>
          ) : patternGroups.length === 0 ? (
            <p className="mt-4 rounded-2xl bg-[var(--surface2)] px-4 py-5 text-center text-sm text-[var(--dim)]">
              No classic patterns in these candles right now. The radar rescans the live candles every time you open it — check again after the next candles close.
            </p>
          ) : (
            <div className="mt-4 space-y-2">
              {patternGroups.map((g) => {
                const primary = g.hits[0]!;
                const expanded = radarExpandedEnd === g.end;
                return (
                  <div key={`radar-${g.end}`} className="rounded-2xl bg-[var(--surface2)] px-3 py-3">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => pickPattern(primary)}
                        aria-label={`Highlight ${primary.name} on the chart — ${primary.explainer}`}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        <PatternMini candles={candles.slice(primary.start, primary.end + 1)} />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="font-display text-[15px] leading-tight font-black break-words">{primary.name}</span>
                            <PatternBiasChip bias={primary.bias} />
                          </span>
                          <span className="mono mt-0.5 block text-[11px] text-[var(--dim)]">
                            {radarTierLabel(primary.tier)} · {fmtDetroitTime(candles[primary.end]?.t ?? 0)} ET
                          </span>
                          <span className="mono mt-0.5 block text-[11px] leading-relaxed text-[#c9bdf5]">
                            {radarRsiLine(primary)}
                          </span>
                        </span>
                        <Icon name="chevron" size={15} className="shrink-0 text-[var(--faint)]" />
                      </button>
                      {g.hits.length > 1 ? (
                        <button
                          type="button"
                          onClick={() => setRadarExpandedEnd(expanded ? null : g.end)}
                          aria-expanded={expanded}
                          aria-label={
                            expanded
                              ? `Hide the other ${g.hits.length - 1} ${g.hits.length - 1 === 1 ? "pattern" : "patterns"} that fired on the same candle`
                              : `Show ${g.hits.length - 1} more ${g.hits.length - 1 === 1 ? "pattern" : "patterns"} that fired on the same candle`
                          }
                          className="mono shrink-0 rounded-full bg-[var(--gold)] px-2.5 py-1.5 text-[11px] font-bold text-[#1a1200]"
                        >
                          +{g.hits.length - 1}
                        </button>
                      ) : null}
                    </div>
                    {expanded && g.hits.length > 1 ? (
                      <div className="mt-2.5 space-y-1.5 border-t border-[var(--border)] pt-2.5">
                        <p className="mono text-[10px] font-bold tracking-widest text-[var(--faint)] uppercase">
                          Also fired on this candle
                        </p>
                        {g.hits.slice(1).map((h) => (
                          <button
                            key={`radar-${g.end}-${h.kind}`}
                            type="button"
                            onClick={() => pickPattern(h)}
                            aria-label={`Highlight ${h.name} on the chart — ${h.explainer}`}
                            className="flex w-full items-center gap-3 rounded-xl bg-[var(--surface)] px-2.5 py-2 text-left"
                          >
                            <PatternMini candles={candles.slice(h.start, h.end + 1)} />
                            <span className="min-w-0 flex-1">
                              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="font-display text-sm leading-tight font-black break-words">{h.name}</span>
                                <PatternBiasChip bias={h.bias} />
                              </span>
                              <span className="mono mt-0.5 block text-[11px] text-[var(--dim)]">
                                {radarTierLabel(h.tier)} · {fmtDetroitTime(candles[h.end]?.t ?? 0)} ET
                              </span>
                              <span className="mono mt-0.5 block text-[11px] leading-relaxed text-[#c9bdf5]">
                                {radarRsiLine(h)}
                              </span>
                            </span>
                            <Icon name="chevron" size={14} className="shrink-0 text-[var(--faint)]" />
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
          <p className="mono mt-4 text-[10px] leading-relaxed text-[var(--faint)]">
            Strongest first — three-candle signals, then two-candle, then single-candle. Every pattern is checked against the exact candles on your chart with the standard definitions: real-body vs wick proportions, body containment, and candle order. RSI context uses your live {rsiLabel(indSettings)} setting.
          </p>
        </BottomSheet>
      ) : null}

      {coachTarget ? (
        <CoachReviewSheet
          target={coachTarget}
          trades={trades}
          settings={indSettings}
          fallbackPrice={livePrice}
          onClose={() => setCoachTarget(null)}
        />
      ) : null}

      {indFocus ? (
        <IndicatorSettingsSheet
          draft={indSettings}
          focus={indFocus}
          saving={saveIndMut.isPending}
          error={indError}
          indicatorAlerts={indicatorAlerts}
          alertError={indAlertError}
          alertBusy={createIndAlertMut.isPending}
          onSetIndicatorAlert={(kind, bound) =>
            createIndAlertMut.mutate({ kind, ...bound })
          }
          onDraft={setIndSettings}
          onSave={() => saveIndMut.mutate(indSettings)}
          onClose={closeIndSheet}
        />
      ) : null}
    </section>
  );
}

// ---------- duel rooms: create + manage ----------

function DuelsSection({
  duels,
  balance,
  setFeedback,
  showToast,
  refresh,
  challengeReq,
  wagerReq,
  celebrationDuelId,
}: {
  duels: State["duels"];
  balance: number;
  setFeedback: (s: string) => void;
  showToast: (s: string) => void;
  refresh: () => void;
  challengeReq: { name: string; nonce: number } | null;
  wagerReq: { wager: number; nonce: number } | null;
  // The duel whose win is being celebrated right now (App's duel
  // moments watcher sets it for ~1.35s on the win transition only).
  celebrationDuelId: number | null;
}) {
  const [opponent, setOpponent] = useState("");
  // Featured-room "Enter" buttons land here with the rival prefilled.
  useEffect(() => {
    if (challengeReq) setOpponent(challengeReq.name);
  }, [challengeReq]);
  const [wager, setWager] = useState("100");
  // Stakes-ladder "Enter now" buttons land here with the tier wager set.
  useEffect(() => {
    if (wagerReq) setWager(String(wagerReq.wager));
  }, [wagerReq]);
  const [duration, setDuration] = useState("30 min");
  const [scores, setScores] = useState<
    Record<number, { you: string; opp: string; winner: "you" | "opponent" }>
  >({});

  const createMut = useMutation({
    mutationFn: () =>
      api.createDuel({
        opponent,
        wager: Number(wager),
        durationLabel: duration,
      }),
    onSuccess: (r) => {
      if (r.ok) {
        showToast(r.message);
        setOpponent("");
      } else {
        setFeedback(r.message);
      }
      refresh();
    },
    onError: () => setFeedback("That didn't go through — try again."),
  });

  // One-tap rematch: the server re-challenges the same bot rival at
  // the same stakes in one step (new stake escrowed, bot escrow
  // matched, duel starts active — the App's duel-moments watcher
  // plays the VS intro when the new live duel lands). A refusal
  // (rate limit, not enough coins) lands on the feedback line
  // verbatim — never a silent failure, never a half-started duel.
  const rematchMut = useMutation({
    mutationFn: (duelId: number) => api.rematchDuel({ duelId }),
    onSuccess: (r) => {
      if (r.ok) showToast(r.message);
      else setFeedback(r.message);
      refresh();
    },
    onError: () => setFeedback("The rematch didn't go through — no coins moved. Try again."),
  });

  const onCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!opponent.trim() || !(Number(wager) > 0)) {
      setFeedback("Name an opponent and a wager above zero.");
      return;
    }
    createMut.mutate();
  };

  // Duel-scoped actions call the API directly and share the same
  // feedback + refresh handling.
  const startDuel = (id: number) =>
    api.startDuel({ id }).then((r) => {
      setFeedback(r.message);
      refresh();
    });
  const voidDuel = (id: number) =>
    api.voidDuel({ id }).then((r) => {
      setFeedback(r.message);
      refresh();
    });
  const completeDuel = (d: Duel) => {
    const s = scores[d.id] ?? { you: "", opp: "", winner: "you" as const };
    const you = Number(s.you);
    const opp = Number(s.opp);
    if (!(you >= 0) || !(opp >= 0) || s.you === "" || s.opp === "") {
      setFeedback("Enter both final scores to complete the duel.");
      return;
    }
    api
      .completeDuel({
        id: d.id,
        winner: s.winner,
        yourScore: you,
        oppScore: opp,
      })
      .then((r) => {
        setFeedback(r.message);
        refresh();
      });
  };

  const statusColor = (s: string) =>
    s === "active"
      ? "var(--accent)"
      : s === "completed"
        ? "var(--dim)"
        : s === "void"
          ? "var(--red)"
          : "var(--text)";

  const wagerNum = Number(wager);
  const potPreview = Number.isFinite(wagerNum) && wagerNum > 0 ? wagerNum * 2 : 0;

  return (
    <section className="mt-5">
      <SectionTitle right="create a room, manage your duels">
        My duels
      </SectionTitle>

      <form
        id="create-duel"
        onSubmit={onCreate}
        className={`scroll-mt-20 ${cardCls} elev p-4`}
        style={{ borderColor: "var(--border-strong)" }}
      >
        <p className="font-display flex items-center gap-2 font-extrabold">
          <Icon name="swords" size={18} className="text-[var(--accent)]" /> Open a room — BTC/USD duel
        </p>
        <p className="mono mt-1 text-xs leading-relaxed text-[var(--dim)]">
          Your wager escrows from your wallet on create (balance: {balance.toLocaleString()} coins).
          The bot rival matches it on accept and the pot becomes a real 2× your wager — winner
          takes it, voiding refunds you. Your score comes from your BTC position and BTC trades only.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="duel-opponent" className={labelCls}>
              Opponent (bot rival)
            </label>
            <input
              id="duel-opponent"
              className={inputCls}
              placeholder="Rival's name"
              {...FIELDS.createDuel.opponent}
              value={opponent}
              onChange={(e) => setOpponent(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="duel-duration" className={labelCls}>
              Duration
            </label>
            <select
              id="duel-duration"
              className={inputCls}
              value={duration}
              onChange={(e) => setDuration(e.target.value)}
            >
              <option>30 min</option>
              <option>4 hours</option>
              <option>24 hours</option>
            </select>
          </div>
        </div>
        <div className="mt-3">
          <span className={labelCls} id="wager-label">Wager (coins)</span>
          <div className="flex flex-wrap items-center gap-2" role="group" aria-labelledby="wager-label">
            {[50, 100, 250].map((amt) => {
              const selected = wager === String(amt);
              return (
                <button
                  key={`${amt}-${selected}`}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setWager(String(amt))}
                  className={`rounded-full px-4 py-2 font-display text-sm font-extrabold ${selected ? "chip-pop" : ""}`}
                  style={
                    selected
                      ? { background: "var(--accent)", color: "var(--accent-ink)" }
                      : { background: "var(--surface2)", color: "var(--text)", boxShadow: "inset 0 0 0 1px var(--border)" }
                  }
                >
                  {amt}
                </button>
              );
            })}
            <input
              id="duel-wager"
              aria-label="Wager in coins"
              inputMode="numeric"
              {...FIELDS.createDuel.wager}
              className="mono w-28 rounded-full border border-[var(--border)] bg-[var(--surface2)] px-3 py-2"
              value={wager}
              onChange={(e) => setWager(e.target.value)}
            />
            <span className="mono ml-auto text-xs font-bold" style={{ color: "var(--gold)" }}>
              {potPreview > 0 ? `Pot pays ${potPreview} coins` : "Pot = 2× wager"}
            </span>
          </div>
        </div>
        <button
          type="submit"
          className="mt-4 w-full rounded-[var(--radius)] bg-[var(--accent)] py-3 font-display text-sm font-black tracking-wide text-[var(--accent-ink)] disabled:opacity-40"
          disabled={createMut.isPending}
        >
          ESCROW &amp; OPEN ROOM
        </button>
      </form>

      {duels.length === 0 ? (
        <p className="mt-4 text-sm text-[var(--dim)]">
          No rooms yet this season. Open your first one above — duels are the core loop of the league.
        </p>
      ) : (
        <div className="mt-4 space-y-3">
          {duels.map((d) => {
            const s = scores[d.id] ?? {
              you: "",
              opp: "",
              winner: "you" as const,
            };
            const live = d.status === "open" || d.status === "active";
            return (
              <div
                key={d.id}
                className={`${cardCls} relative overflow-hidden p-4`}
                style={
                  d.status === "completed"
                    ? { borderColor: d.winner === "you" ? "var(--gold-deep)" : "rgba(255,82,82,0.45)" }
                    : undefined
                }
              >
                <span
                  aria-hidden
                  className="absolute top-0 bottom-0 left-0 w-[6px]"
                  style={{
                    background:
                      d.status === "completed"
                        ? d.winner === "you"
                          ? "var(--gold)"
                          : "var(--red)"
                        : "var(--accent)",
                    opacity: d.status === "void" ? 0.25 : 1,
                  }}
                />
                {/* Victory burst — only on the duel whose win just
                    landed (App consumes the win transition once);
                    a loss never renders it. */}
                {celebrationDuelId === d.id && d.winner === "you" ? (
                  <VictoryBurst />
                ) : null}
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="font-display font-bold">
                    You vs {d.opponent}
                    <span
                      className="mono ml-2 text-xs font-semibold uppercase"
                      style={{ color: statusColor(d.status) }}
                    >
                      {d.status}
                    </span>
                  </p>
                  <p className="mono text-sm text-[var(--dim)]">
                    {d.wager} coins · {d.duration_label} · pot{" "}
                    <span style={{ color: "var(--gold)" }}>{d.wager + d.opponent_escrow}</span>
                  </p>
                </div>
                <p className="mono mt-1 text-xs text-[var(--dim)]">
                  Escrow — you: {d.wager} coins · {d.opponent} (bot):{" "}
                  {d.opponent_escrow > 0
                    ? `${d.opponent_escrow} coins matched${d.opponent_escrow_at ? ` · ${fmtDate(d.opponent_escrow_at)}` : ""}`
                    : "pending — recorded when the bot accepts"}
                </p>
                {d.status === "completed" ? (
                  <p className="mono mt-1 text-sm">
                    Final score{" "}
                    {d.your_score != null ? <ScoreCountUp value={d.your_score} /> : "—"} –{" "}
                    {d.opp_score != null ? <ScoreCountUp value={d.opp_score} /> : "—"} ·{" "}
                    {d.winner === "you" ? (
                      <span className="font-bold" style={{ color: "var(--gold)" }}>
                        VICTORY — you took the pot
                      </span>
                    ) : (
                      <span className="font-bold" style={{ color: "var(--red)" }}>
                        DEFEAT — {d.opponent} took the pot
                      </span>
                    )}
                  </p>
                ) : null}
                {d.status === "completed" ? (
                  <div className="mt-3">
                    <button
                      type="button"
                      disabled={rematchMut.isPending}
                      onClick={() => rematchMut.mutate(d.id)}
                      aria-label={`Rematch ${d.opponent} at the same stakes — ${d.wager} coins, ${d.duration_label}. Only the new stake is charged.`}
                      className="w-full rounded-full bg-[var(--accent)] py-3 font-display text-sm font-black tracking-wide text-[var(--accent-ink)] disabled:opacity-40"
                    >
                      Rematch — same stakes ({d.wager} coins)
                    </button>
                    <p className="mono mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
                      Run it back against {d.opponent} right now — the VS intro plays and a new duel starts. Only the new {d.wager}-coin stake is charged; this finished duel stays settled.
                    </p>
                  </div>
                ) : null}
                {live ? (
                  <div className="mt-3 flex flex-wrap items-end gap-2">
                    {d.status === "open" ? (
                      <button
                        type="button"
                        className={ghostBtn}
                        onClick={() => startDuel(d.id)}
                      >
                        {d.opponent} (bot) accepts &amp; matches escrow
                      </button>
                    ) : null}
                    <div>
                      <label
                        htmlFor={`score-you-${d.id}`}
                        className={labelCls}
                      >
                        Your score
                      </label>
                      <input
                        id={`score-you-${d.id}`}
                        inputMode="decimal"
                        {...FIELDS.completeDuel.yourScore}
                        className="mono w-24 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface2)] px-2 py-2"
                        value={s.you}
                        onChange={(e) =>
                          setScores((m) => ({
                            ...m,
                            [d.id]: { ...s, you: e.target.value },
                          }))
                        }
                      />
                    </div>
                    <div>
                      <label
                        htmlFor={`score-opp-${d.id}`}
                        className={labelCls}
                      >
                        Their score
                      </label>
                      <input
                        id={`score-opp-${d.id}`}
                        inputMode="decimal"
                        {...FIELDS.completeDuel.oppScore}
                        className="mono w-24 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface2)] px-2 py-2"
                        value={s.opp}
                        onChange={(e) =>
                          setScores((m) => ({
                            ...m,
                            [d.id]: { ...s, opp: e.target.value },
                          }))
                        }
                      />
                    </div>
                    <div>
                      <label
                        htmlFor={`winner-${d.id}`}
                        className={labelCls}
                      >
                        Winner
                      </label>
                      <select
                        id={`winner-${d.id}`}
                        className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface2)] px-2 py-2"
                        value={s.winner}
                        onChange={(e) =>
                          setScores((m) => ({
                            ...m,
                            [d.id]: {
                              ...s,
                              winner: e.target.value as "you" | "opponent",
                            },
                          }))
                        }
                      >
                        <option value="you">You</option>
                        <option value="opponent">{d.opponent}</option>
                      </select>
                    </div>
                    <button
                      type="button"
                      className={`${primaryBtn} inline-flex items-center gap-1.5`}
                      onClick={() =>
                        api.autoCompleteDuel({ id: d.id }).then((r) => {
                          if (r.ok) showToast(r.message);
                          else setFeedback(r.message);
                          refresh();
                        })
                      }
                    >
                      <Icon name="bolt" size={15} strokeWidth={2} /> Auto-score from my BTC trades
                    </button>
                    <button
                      type="button"
                      className={ghostBtn}
                      onClick={() => completeDuel(d)}
                    >
                      Complete manually & pay pot
                    </button>
                    <button
                      type="button"
                      className={ghostBtn}
                      onClick={() => voidDuel(d.id)}
                    >
                      Void (refund)
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

// ---------- wallet: the coin ledger (Profile) ----------
// Ledger/history only: the balance itself lives in the app bar and
// the Home hero, so it is not repeated here, and the owner-only
// Adjust wallet form is not part of the player view (the action
// stays available server-side).

function WalletSection({
  txns,
}: {
  txns: State["walletTxns"];
}) {
  return (
    <section className="mt-5">
      <SectionTitle right="every coin move is a ledger row">Wallet history</SectionTitle>
      <div className={`${cardCls} p-4`}>
        <p className="font-display flex items-center gap-2 font-bold">
          <Icon name="wallet" size={17} className="text-[var(--gold)]" /> Coin ledger
        </p>
        {txns.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--dim)]">
            No transactions yet.
          </p>
        ) : (
          <div className="mt-2 space-y-1.5">
            {txns.slice(0, 12).map((t) => (
              <div
                key={t.id}
                className="flex items-baseline justify-between gap-2"
              >
                <span className="min-w-0 flex-1 break-words text-sm">{t.label}</span>
                <span className="mono shrink-0 text-[11px] text-[var(--faint)]">{fmtDate(t.created_at)}</span>
                {t.amount === 0 ? (
                  <span className="mono shrink-0 text-xs font-semibold text-[var(--dim)]">
                    bot side
                  </span>
                ) : (
                  <span
                    className="mono shrink-0 text-sm font-semibold"
                    style={{
                      color: t.amount >= 0 ? "var(--gain)" : "var(--loss)",
                    }}
                  >
                    {t.amount >= 0 ? "+" : ""}
                    {t.amount}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

// ---------- welcome-tour replay overlay ----------
// A full-screen overlay, held to the same scroll discipline as the
// sheets: it used to be an absolutely-positioned div INSIDE the
// scrolling page, so its scroll gestures moved the page with it.
// Now it is fixed, the page behind it is locked by the shared sheet
// lock, and its own column (data-sheet-scroll) is the only scroller.
function TourOverlay({ onDone }: { onDone: () => void }) {
  useSheetScrollLock();
  return (
    <div
      className="fixed inset-0 z-40 bg-[var(--bg)]"
      role="dialog"
      aria-modal="true"
      aria-label="How it works — welcome tour"
    >
      <div
        data-sheet-scroll
        className="sheet-scroll mx-auto h-full w-full max-w-[430px] touch-pan-y overflow-y-auto overscroll-contain px-4 pt-6 pb-10"
      >
        <HowItWorks onDone={onDone} doneLabel="Back to the game" />
      </div>
    </div>
  );
}

// ---------- shared bottom sheet + detail sheets ----------
// One sheet shell for every detail view in the game — duel rooms,
// player cards, badges, trophies — built on the exact pattern the
// avatar picker and indicator settings already use: spring/pop
// entrance (.sheet-in), backdrop tap, Escape, close button, and a
// swipe-down drag on the handle all dismiss. The sheet's content
// scrolls inside the sheet (overscroll contained) while the page
// behind it is scroll-locked, so the page never moves under a sheet.
// The App holds ONE detail-sheet state, so a rapid double-tap can
// only ever open one sheet — opening another replaces it.

function BottomSheet({
  label,
  title,
  subtitle,
  onClose,
  children,
}: {
  label: string;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const [dragY, setDragY] = useState<number | null>(null);
  const dragStart = useRef<number | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Lock the page behind the sheet while it is open — the shared
  // lock targets the shell's real scroll container (the old effect
  // here locked only body/documentElement, which never scroll in
  // this shell, so the page still moved under the sheet), swallows
  // touch/wheel/scroll-key gestures aimed outside the sheet, and
  // restores the page's exact scroll position on close. The sheet's
  // own container keeps its independent inner scroll.
  useSheetScrollLock();

  const onDragStart = (e: ReactPointerEvent) => {
    dragStart.current = e.clientY;
    setDragY(0);
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onDragMove = (e: ReactPointerEvent) => {
    if (dragStart.current == null) return;
    setDragY(Math.max(0, e.clientY - dragStart.current));
  };
  const onDragEnd = () => {
    if (dragStart.current == null) return;
    const dy = dragY ?? 0;
    dragStart.current = null;
    setDragY(null);
    if (dy > 90) onClose();
  };
  const dragging = dragY != null;

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={label}>
      <button
        type="button"
        aria-label={`Dismiss ${label}`}
        className="backdrop-in absolute inset-0 h-full w-full cursor-default bg-black/70"
        onClick={onClose}
      />
      <div className="pointer-events-none relative mx-auto flex h-full w-full max-w-[430px] flex-col justify-end">
        <div
          data-sheet-scroll
          className={`sheet-scroll pointer-events-auto max-h-[88vh] touch-pan-y overflow-y-auto overscroll-contain rounded-t-[24px] border-t border-r border-l border-[var(--border-strong)] bg-[var(--surface)] px-5 pt-2 pb-8 ${dragging ? "" : "sheet-in"}`}
          style={
            dragging
              ? { transform: `translateY(${dragY}px)`, animation: "none" }
              : undefined
          }
        >
          {/* Drag handle — swipe down here (or tap the backdrop) to dismiss */}
          <div
            className="cursor-grab touch-none px-2 pt-1.5 pb-2 active:cursor-grabbing"
            onPointerDown={onDragStart}
            onPointerMove={onDragMove}
            onPointerUp={onDragEnd}
            onPointerCancel={onDragEnd}
          >
            <span className="mx-auto block h-1.5 w-11 rounded-full bg-[var(--border-strong)]" aria-hidden />
          </div>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="font-display text-xl leading-tight font-black break-words">{title}</h2>
              {subtitle ? (
                <p className="mt-0.5 text-sm break-words text-[var(--dim)]">{subtitle}</p>
              ) : null}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={`Close ${label}`}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface2)] text-[var(--dim)]"
              style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
            >
              <Icon name="x" size={15} />
            </button>
          </div>
          {children}
        </div>
      </div>
    </div>
  );
}

// Which detail sheet is open — exactly one at a time, app-wide.
type DetailSheet =
  | { kind: "room"; room: RoomDef }
  | { kind: "player"; row: StandingRow }
  | { kind: "badge"; badge: Badge }
  | { kind: "trophy"; trophy: Trophy }
  | { kind: "quests" }
  | { kind: "pattern" }
  | { kind: "dailypick" }
  | { kind: "setup" }
  | { kind: "duel"; duelId: number }
  | { kind: "activity" }
  | { kind: "levels" }
  | { kind: "shop" };

// One line of a recent-duels list: opponent (or the room's stakes),
// when, and how it stands — all from the stored duel record.
function RecentDuelRow({ d, showOpponent }: { d: Duel; showOpponent: boolean }) {
  const result =
    d.status === "completed"
      ? d.winner === "you"
        ? { text: `Won the ${d.wager + d.opponent_escrow}-coin pot`, color: "var(--gold)" }
        : { text: `${d.opponent} took the pot`, color: "var(--red)" }
      : d.status === "active"
        ? { text: "Live now", color: "var(--accent)" }
        : d.status === "open"
          ? { text: "Open — waiting on accept", color: "var(--text)" }
          : { text: "Void — wager refunded", color: "var(--dim)" };
  return (
    <div className="flex items-center gap-3 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="font-display text-sm font-bold break-words">
          {showOpponent ? `vs ${d.opponent}` : `${d.wager}-coin room`}
          <span className="mono ml-2 text-[11px] font-semibold text-[var(--dim)]">
            {d.duration_label} · {fmtDate(d.created_at)}
          </span>
        </p>
        <p className="mono mt-0.5 text-[11px] font-semibold" style={{ color: result.color }}>
          {result.text}
        </p>
      </div>
      <span className="mono shrink-0 text-xs text-[var(--dim)]">{d.wager} coins</span>
    </div>
  );
}

// ---------- duel room sheet (Battle — tap a room card) ----------
// The room in full: the stakes ladder it sits on, its duration, the
// bot field in the room, and your real record against that field —
// overall and at this room's exact stakes. Join runs the same server
// flow as the duel creator (createDuel: escrow out of your wallet,
// ledger entry, the duel opens in the live room above).

function RoomSheet({
  room,
  duels,
  balance,
  onClose,
  onJoined,
}: {
  room: RoomDef;
  duels: State["duels"];
  balance: number;
  onClose: () => void;
  onJoined: (message: string) => void;
}) {
  const [rivalName, setRivalName] = useState(RIVALS[0]?.name ?? "");
  const [error, setError] = useState("");
  const completed = duels.filter((d) => d.status === "completed");
  const fieldWins = completed.filter((d) => d.winner === "you").length;
  const fieldLosses = completed.length - fieldWins;
  const atStakes = completed.filter((d) => d.wager === room.wager);
  const stakesWins = atStakes.filter((d) => d.winner === "you").length;
  const stakesLosses = atStakes.length - stakesWins;
  const canAfford = balance >= room.wager;

  const joinMut = useMutation({
    mutationFn: () =>
      api.createDuel({
        opponent: rivalName,
        wager: room.wager,
        durationLabel: room.duration,
      }),
    onSuccess: (r) => {
      if (r.ok) {
        onJoined(r.message);
      } else {
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e.message || "That didn't go through — check your connection and try again."),
  });

  return (
    <BottomSheet
      label={`${room.name} room details`}
      title={room.name}
      subtitle={`${room.tag} · BTC/USD · winner takes the pot`}
      onClose={onClose}
    >
      <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">{room.note}</p>

      {/* Stakes ladder — every room, this one lit */}
      <p className={`${labelCls} mt-5`}>Stakes ladder</p>
      <div className="overflow-hidden rounded-2xl" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}>
        {ROOMS.map((r, i) => {
          const here = r.name === room.name;
          return (
            <div
              key={r.name}
              className={`flex items-center gap-3 px-3.5 py-2.5 ${i > 0 ? "border-t border-[var(--border)]" : ""}`}
              style={here ? { background: "var(--surface2)" } : undefined}
            >
              <span className="min-w-0 flex-1">
                <span className="font-display block text-sm font-extrabold break-words">
                  {r.name}
                  {here ? (
                    <span className="mono ml-2 rounded-full bg-[var(--accent)] px-1.5 py-0.5 align-middle text-[9px] font-bold text-[var(--accent-ink)] uppercase">this room</span>
                  ) : null}
                </span>
                <span className="mono block text-[11px] text-[var(--dim)]">{r.duration} duels</span>
              </span>
              <span className="mono shrink-0 text-right text-xs text-[var(--dim)]">
                wager {r.wager}
                <span className="block text-sm font-bold" style={{ color: here ? "var(--accent)" : "var(--text)" }}>
                  pot {r.wager * 2}
                </span>
              </span>
            </div>
          );
        })}
      </div>

      {/* Your record — real finished duels only */}
      <p className={`${labelCls} mt-5`}>Your record</p>
      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-2xl bg-[var(--surface2)] px-3 py-3 text-center">
          <p className="mono font-display text-lg leading-none font-black">
            {completed.length > 0 ? `${fieldWins}W – ${fieldLosses}L` : "—"}
          </p>
          <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Vs the field</p>
        </div>
        <div className="rounded-2xl bg-[var(--surface2)] px-3 py-3 text-center">
          <p className="mono font-display text-lg leading-none font-black">
            {atStakes.length > 0 ? `${stakesWins}W – ${stakesLosses}L` : "—"}
          </p>
          <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">At {room.wager}-coin stakes</p>
        </div>
      </div>
      {completed.length === 0 ? (
        <p className="mono mt-2 text-[11px] text-[var(--dim)]">
          No finished duels yet — your record against this field starts with your first result.
        </p>
      ) : null}

      {/* Who's in the room — pick your rival from the field */}
      <p className={`${labelCls} mt-5`}>In this room — pick your rival</p>
      <div className="space-y-2" role="radiogroup" aria-label="Choose your rival for this room">
        {RIVALS.map((r) => {
          const selected = rivalName === r.name;
          return (
            <button
              key={`${r.name}-${selected}`}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => setRivalName(r.name)}
              className={`flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left ${selected ? "chip-pop" : ""}`}
              style={
                selected
                  ? { background: "var(--surface3)", boxShadow: "inset 0 0 0 2px var(--accent)" }
                  : { background: "var(--surface2)", boxShadow: "inset 0 0 0 1px var(--border)" }
              }
            >
              <AvatarFace avatarId={botAvatarId(r.name)} ring={botRingHex(r.name)} size={40} />
              <span className="min-w-0 flex-1">
                <span className="font-display block text-sm font-extrabold break-words">{r.name}</span>
                <span className="block text-[11px] break-words text-[var(--dim)]">{r.style}</span>
              </span>
              <span className="mono shrink-0 text-right text-[11px] text-[var(--dim)]">
                MMR {r.mmr}
                <span className="block">{r.winRate}% wins</span>
              </span>
            </button>
          );
        })}
      </div>

      {error ? (
        <p role="alert" className="mono mt-4 rounded-2xl border border-[var(--red)] px-3 py-2.5 text-[13px] text-[var(--red)]">
          {error}
        </p>
      ) : null}

      <button
        type="button"
        className="mt-5 w-full rounded-full bg-[var(--accent)] py-3.5 font-display text-base font-black tracking-wide text-[var(--accent-ink)] uppercase disabled:opacity-40"
        disabled={joinMut.isPending || !canAfford || !rivalName}
        onClick={() => joinMut.mutate()}
      >
        {joinMut.isPending
          ? "Opening the room…"
          : `Join — escrow ${room.wager} coins vs ${rivalName}`}
      </button>
      <p className="mono mt-2 text-center text-[11px] leading-relaxed text-[var(--dim)]">
        {canAfford
          ? `${room.duration} duel · your ${room.wager} coins escrow from your wallet (${balance.toLocaleString()} free); ${rivalName} matches on accept and the pot becomes ${room.wager * 2}.`
          : `You need ${room.wager} free coins to join — you have ${balance.toLocaleString()}. Sell BTC or finish a duel to free some up.`}
      </p>
    </BottomSheet>
  );
}

// ---------- duel detail sheet (Battle — tap the pinned scoreboard) ----------
// One live duel in full, opened from the pinned scoreboard: the same
// live coin-swing matchup the scoreboard pins (your BTC P/L in coins
// at the live Coinbase price vs the bot rival's 0 — bot rivals hold
// no BTC position, so there is no rival swing to invent), the exact
// flip line, the escrow / pot record, your live projected score
// build-up (the same five league components the live room shows),
// and the duel's own actions — accept, auto-score & finish, void —
// running the exact server flows the live room runs.

function DuelSheet({
  duel,
  positions,
  trades,
  onClose,
  setFeedback,
  showToast,
  refresh,
}: {
  duel: Duel;
  positions: State["positions"];
  trades: number;
  onClose: () => void;
  setFeedback: (s: string) => void;
  showToast: (s: string) => void;
  refresh: () => void;
}) {
  const livePrice = useLiveBtcPrice();
  const { swing, retPct } = coinSwing(positions, livePrice);
  const btcPositions = positions.filter((p) => p.symbol.toUpperCase() === "BTC");
  const winPos = btcPositions.filter(
    (p) => (livePrice ?? p.current_price) > p.avg_cost,
  ).length;
  const preview = computeScore({
    returnsPct: retPct,
    sharpe: 1,
    winRate: btcPositions.length ? (winPos / btcPositions.length) * 100 : 50,
    trades,
    winner: false,
  });
  const youLead = swing > 0;
  const rivalLead = swing < 0;
  const flipCoins = Math.floor(Math.abs(swing)) + 1;
  const flipLine = youLead
    ? `Rival needs +${flipCoins.toLocaleString()} coins to flip you`
    : rivalLead
      ? `You need +${flipCoins.toLocaleString()} coins to flip ${duel.opponent}`
      : "Dead even — the next coin of swing flips it";
  const pot = duel.wager + duel.opponent_escrow;
  const live = duel.status === "open" || duel.status === "active";

  return (
    <BottomSheet
      label={`Duel details: you vs ${duel.opponent}`}
      title={`You vs ${duel.opponent}`}
      subtitle={`${duel.status === "active" ? "Live duel" : duel.status === "open" ? "Room open — waiting on accept" : duel.status} · BTC/USD · ${duel.duration_label} · opened ${fmtDate(duel.created_at)}`}
      onClose={onClose}
    >
      {/* Live coin-swing matchup — the scoreboard's numbers, in full */}
      <div className="glow-teal mt-4 rounded-[var(--radius)] bg-[var(--surface)] px-4 py-3">
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
          <div className="min-w-0 text-center">
            <p className="font-display text-xs font-black">YOU</p>
            <p
              className="mono font-display mt-1 text-3xl leading-none font-black"
              style={{ color: swing >= 0 ? "var(--accent)" : "var(--red)" }}
            >
              {fmtSwing(swing)}
            </p>
            <p className="mono mt-1 text-[10px] text-[var(--dim)]">
              coin swing · {retPct >= 0 ? "+" : ""}{retPct.toFixed(1)}% on BTC
            </p>
          </div>
          <p className="font-display text-xl font-black">VS</p>
          <div className="min-w-0 text-center">
            <p className="font-display text-xs font-black break-words">{duel.opponent.toUpperCase()}</p>
            <p className="mono font-display mt-1 text-3xl leading-none font-black">0</p>
            <p className="mono mt-1 text-[10px] text-[var(--dim)]">coin swing · bot, no BTC position</p>
          </div>
        </div>
        <p
          className="mono mt-3 text-center text-[13px] font-bold break-words"
          style={{ color: youLead ? "var(--accent)" : rivalLead ? "var(--red)" : "var(--dim)" }}
        >
          {flipLine}
        </p>
        <p className="mono mt-1.5 text-center text-[11px] leading-relaxed text-[var(--dim)]">
          {livePrice
            ? `Marked live at BTC/USD $${fmtPrice(livePrice)} · Coinbase`
            : "Live Coinbase price unreachable — marked at your stored position price."}
        </p>
      </div>

      {/* Escrow / pot — the stored duel record */}
      <div className="mt-3 grid grid-cols-3 gap-px overflow-hidden rounded-[var(--radius)] bg-[var(--border)] text-center" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}>
        <div className="bg-[var(--surface)] px-2 py-2.5">
          <p className="text-[10px] font-semibold tracking-wide text-[var(--dim)] uppercase">Your escrow</p>
          <p className="mono mt-0.5 text-sm font-bold">{duel.wager} coins</p>
        </div>
        <div className="bg-[var(--surface)] px-2 py-2.5">
          <p className="text-[10px] font-semibold tracking-wide text-[var(--dim)] uppercase">Pot</p>
          <p className="mono mt-0.5 text-sm font-bold text-[var(--accent)]">{pot} coins</p>
        </div>
        <div className="bg-[var(--surface)] px-2 py-2.5">
          <p className="text-[10px] font-semibold tracking-wide text-[var(--dim)] uppercase">{duel.opponent} (bot) escrow</p>
          <p className="mono mt-0.5 text-sm font-bold">
            {duel.opponent_escrow > 0 ? `${duel.opponent_escrow} coins` : "pending"}
          </p>
        </div>
      </div>

      {/* Your live projected score — the five league components */}
      <p className={`${labelCls} mt-5`}>Your live projected score — {preview.total.toFixed(1)}</p>
      <div className="space-y-1.5">
        {preview.parts.map((p) => (
          <div key={p.key} className="flex items-center gap-2">
            <span className="mono w-4 text-xs font-bold">{p.key}</span>
            <span className="w-24 shrink-0 text-[11px] break-words text-[var(--dim)]">{p.label}</span>
            <div className="h-2.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--surface2)]">
              <div className="bar-anim h-full bg-[var(--accent)]" style={{ width: `${clamp(p.raw, 0, 100)}%` }} />
            </div>
            <span className="mono w-10 text-right text-xs">{p.raw.toFixed(0)}</span>
          </div>
        ))}
      </div>
      <p className="mono mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
        {duel.opponent}'s score is revealed at the finish — the server scores both sides
        from the record when the duel ends.
      </p>

      {duel.status === "completed" ? (
        <p className="mono mt-4 text-sm font-semibold" style={{ color: duel.winner === "you" ? "var(--gold)" : "var(--red)" }}>
          Final score {duel.your_score != null ? duel.your_score.toFixed(1) : "—"} –{" "}
          {duel.opp_score != null ? duel.opp_score.toFixed(1) : "—"} ·{" "}
          {duel.winner === "you" ? `Victory — you took the ${pot}-coin pot.` : `${duel.opponent} took the pot.`}
        </p>
      ) : null}

      {duel.status === "completed" ? (
        <div className="mt-4">
          <button
            type="button"
            aria-label={`Rematch ${duel.opponent} at the same stakes — ${duel.wager} coins, ${duel.duration_label}. Only the new stake is charged.`}
            className="w-full rounded-full bg-[var(--accent)] py-3 font-display text-sm font-black tracking-wide text-[var(--accent-ink)]"
            onClick={() =>
              api.rematchDuel({ duelId: duel.id }).then((r) => {
                if (r.ok) {
                  showToast(r.message);
                  refresh();
                  onClose();
                } else {
                  setFeedback(r.message);
                }
              })
            }
          >
            Rematch — same stakes ({duel.wager} coins)
          </button>
          <p className="mono mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
            One tap starts a new duel vs {duel.opponent} — only the new stake is charged; this duel stays settled.
          </p>
        </div>
      ) : null}

      {live ? (
        <div className="mt-4 flex flex-wrap gap-2">
          {duel.status === "open" ? (
            <button
              type="button"
              className={primaryBtn}
              onClick={() =>
                api.startDuel({ id: duel.id }).then((r) => {
                  setFeedback(r.message);
                  refresh();
                  onClose();
                })
              }
            >
              {duel.opponent} (bot) accepts &amp; matches escrow
            </button>
          ) : null}
          <button
            type="button"
            className={`${primaryBtn} inline-flex items-center gap-1.5`}
            onClick={() =>
              api.autoCompleteDuel({ id: duel.id }).then((r) => {
                if (r.ok) showToast(r.message);
                else setFeedback(r.message);
                refresh();
                onClose();
              })
            }
          >
            <Icon name="bolt" size={15} strokeWidth={2} /> Auto-score &amp; finish
          </button>
          <button
            type="button"
            className={ghostBtn}
            onClick={() =>
              api.voidDuel({ id: duel.id }).then((r) => {
                setFeedback(r.message);
                refresh();
                onClose();
              })
            }
          >
            Void (refund)
          </button>
        </div>
      ) : null}

      <p className="mono mt-4 text-[11px] leading-relaxed text-[var(--dim)]">
        Coin swing is your BTC position's profit or loss in coins at the live Coinbase
        price — the same swing Home reports on your position. {duel.opponent} is a bot
        rival and holds no BTC position, so its live coin swing is 0; the pot above is
        what settles when the duel is scored. Your swing is the same on every live duel —
        each one scores this same BTC position — and the final result is settled by the
        league score formula at the finish; the flip line tracks the live coin swing only.
      </p>
    </BottomSheet>
  );
}

// ---------- player card sheet (League row / Profile card) ----------
// A player's full card from the game's own state: seeded bot avatar
// for rivals, your stored avatar for you; rank and record off the
// same standings table; recent duels from the stored duel history.
// Bots play on published league cards — they hold no coin wallet, so
// the coins line says so instead of inventing a balance.

function PlayerSheet({
  row,
  handle,
  homeMarket,
  balance,
  totalWon,
  trades,
  duels,
  traderLevel,
  onClose,
  onChallenge,
}: {
  row: StandingRow;
  handle: string;
  homeMarket: string;
  balance: number;
  totalWon: number;
  trades: number;
  duels: State["duels"];
  traderLevel: TraderLevel | null;
  onClose: () => void;
  onChallenge: (name: string) => void;
}) {
  const rival = row.you ? undefined : RIVALS.find((r) => r.name === row.name);
  const displayName = row.you ? handle : row.name;
  const level = levelOf(row.mmr);
  const tier = tierOf(row.mmr);
  const played = row.w + row.l;
  const recent = [...duels]
    .filter((d) => row.you || d.opponent === row.name)
    .sort((a, b) => b.id - a.id)
    .slice(0, 4);

  return (
    <BottomSheet
      label={`${displayName} player card`}
      title={displayName}
      subtitle={
        row.you
          ? `That's you · ${homeMarket ? `${homeMarket} · ` : ""}Season 1`
          : `Bot rival · ${rival?.style ?? "League card"}`
      }
      onClose={onClose}
    >
      <div className="purple-card mt-4 flex items-center gap-4 rounded-[var(--radius)] p-4">
        {row.you ? (
          <AvatarWithLevel avatarId={row.avatarId} ring={row.ring} size={76} gold={row.rank === 1} level={traderLevel?.level ?? null} />
        ) : (
          <AvatarFace avatarId={row.avatarId} ring={row.ring} size={76} gold={row.rank === 1} />
        )}
        <div className="min-w-0">
          <p className="mono text-[11px] font-bold tracking-[0.16em] text-[var(--gold)] uppercase">
            Rank #{row.rank} of {RIVALS.length + 1}
          </p>
          <p className="font-display mt-0.5 text-lg leading-tight font-black">
            {row.you && traderLevel
              ? `${traderLevel.level_name} · Trader Level ${traderLevel.level}`
              : `${tier} · Level ${level}`}
          </p>
          <p className="mt-1 text-xs leading-relaxed break-words text-[#d8cff7]">
            {row.you
              ? "Your card is live from your stored record — every number below is real."
              : (rival?.tagline ?? "A bot rival on the league's published card.")}
          </p>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-3 gap-2 text-center">
        <div className="rounded-2xl bg-[var(--surface2)] px-2 py-3">
          <p className="mono font-display text-xl leading-none font-black">{row.mmr}</p>
          <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">MMR</p>
        </div>
        <div className="rounded-2xl bg-[var(--surface2)] px-2 py-3">
          <p className="mono font-display text-xl leading-none font-black">
            {played > 0 ? `${row.w} – ${row.l}` : "—"}
          </p>
          <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Duel record</p>
        </div>
        <div className="rounded-2xl bg-[var(--surface2)] px-2 py-3">
          <p className="mono font-display text-xl leading-none font-black">
            {played > 0 ? `${Math.round(row.winRate)}%` : "—"}
          </p>
          <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Win rate</p>
        </div>
      </div>

      {row.you ? (
        <>
          <div className="mt-2 grid grid-cols-3 gap-2 text-center">
            <div className="rounded-2xl bg-[var(--surface2)] px-2 py-3">
              <p className="mono font-display text-xl leading-none font-black text-[var(--gold)]">{balance.toLocaleString()}</p>
              <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Free coins</p>
            </div>
            <div className="rounded-2xl bg-[var(--surface2)] px-2 py-3">
              <p className="mono font-display text-xl leading-none font-black text-[var(--gold)]">{totalWon.toLocaleString()}</p>
              <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Total won</p>
            </div>
            <div className="rounded-2xl bg-[var(--surface2)] px-2 py-3">
              <p className="mono font-display text-xl leading-none font-black">{trades}</p>
              <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Trades</p>
            </div>
          </div>
          {traderLevel ? (
            <div className="mt-4">
              <div className="flex justify-between text-[11px] font-semibold text-[var(--dim)]">
                <span>
                  {traderLevel.next_level_name
                    ? `XP to ${traderLevel.next_level_name}`
                    : "Legend — top of the ladder"}
                </span>
                <span className="mono">
                  {traderLevel.xp_span != null
                    ? `${traderLevel.xp_into_level}/${traderLevel.xp_span} XP`
                    : `${traderLevel.xp.toLocaleString()} XP`}
                </span>
              </div>
              <div className="mt-1 h-2.5 overflow-hidden rounded-full bg-[var(--surface2)]">
                <div
                  className="bar-anim h-full rounded-full bg-[var(--accent)]"
                  style={{ width: `${Math.max(traderLevel.progress * 100, traderLevel.xp > 0 ? 4 : 0)}%` }}
                />
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <p className="mono mt-3 text-[11px] leading-relaxed text-[var(--dim)]">
          Coins: bot rivals play on league cards — no coin wallet in this edition. Their MMR,
          record, and win rate above are the published card the auto-scorer plays against.
        </p>
      )}

      <p className={`${labelCls} mt-5`}>
        {row.you ? "Your recent duels" : `Your duels vs ${row.name}`}
      </p>
      {recent.length === 0 ? (
        <p className="text-sm text-[var(--dim)]">
          {row.you
            ? "No duels yet — your history starts with your first room."
            : `No duels against ${row.name} yet — your first meeting is still to come.`}
        </p>
      ) : (
        <div className="divide-y divide-[var(--border)]">
          {recent.map((d) => (
            <RecentDuelRow key={d.id} d={d} showOpponent={!row.you} />
          ))}
        </div>
      )}

      {!row.you ? (
        <button
          type="button"
          onClick={() => onChallenge(row.name)}
          className="mt-5 w-full rounded-full py-3.5 font-display text-base font-black tracking-wide uppercase"
          style={{ background: "var(--teal)", color: "#03211c", boxShadow: "0 0 26px rgba(0,229,199,0.35)" }}
        >
          Challenge {row.name}
        </button>
      ) : null}
    </BottomSheet>
  );
}

// ---------- badge / trophy sheet (Trophy Shelf, Profile card) ----------
// What the piece is, how it was earned (or what earns it), and a
// progress bar: for a locked piece, progress toward earning it; for
// an earned trophy, progress to the next tier up the shelf ladder.
// Every number comes from the player's real record.

function BadgeSheet({ badge, onClose }: { badge: Badge; onClose: () => void }) {
  return (
    <BottomSheet
      label={`Badge details: ${badge.name}`}
      title={badge.name}
      subtitle={badge.earned ? "Badge · earned" : "Badge · locked"}
      onClose={onClose}
    >
      <div className="mt-4 flex items-center gap-4">
        <span
          className="hex-badge grid h-16 w-16 shrink-0 place-items-center"
          style={{
            background: badge.earned ? "linear-gradient(150deg,#d9ff5c,#8fbf14)" : "var(--surface3)",
            color: badge.earned ? "#0a0f00" : "var(--faint)",
          }}
          aria-hidden
        >
          <Icon name={badge.earned ? "medal" : "lock"} size={28} />
        </span>
        <p className="min-w-0 text-sm leading-relaxed break-words text-[var(--dim)]">{badge.desc}</p>
      </div>
      <p className={`${labelCls} mt-5`}>{badge.earned ? "How you earned it" : "What earns it"}</p>
      <p className="text-sm font-semibold">{badge.req}</p>
      <div className="mt-4 flex justify-between text-[11px] font-semibold text-[var(--dim)]">
        <span>{badge.earned ? "Requirement met" : "Progress"}</span>
        <span className="mono">{badge.progressLabel}</span>
      </div>
      <div className="mt-1 h-2.5 overflow-hidden rounded-full bg-[var(--surface2)]">
        <div
          className="bar-anim h-full rounded-full"
          style={{
            width: `${Math.max(badge.earned ? 100 : badge.progress * 100, badge.earned ? 100 : 2)}%`,
            background: badge.earned ? "var(--gold)" : "var(--accent)",
          }}
        />
      </div>
      <p className="mono mt-3 text-[11px] leading-relaxed text-[var(--dim)]">
        {badge.earned
          ? "This badge is lit on your card and shelf — it's computed from your stored record, so it stays earned."
          : "Badges light up the moment your stored record meets the requirement — nothing here is decorative."}
      </p>
    </BottomSheet>
  );
}

function TrophySheet({ trophy, wins, onClose }: { trophy: Trophy; wins: number; onClose: () => void }) {
  const earned = wins >= trophy.need;
  const next = TROPHIES.find((t) => t.need > trophy.need);
  // The bar always points at the next tier: this trophy while it's
  // locked, the next shelf tier once this one is earned.
  const barTarget = earned && next ? next : trophy;
  const barFrac = clamp(wins / barTarget.need, 0, 1);
  return (
    <BottomSheet
      label={`Trophy details: ${trophy.label}`}
      title={trophy.label}
      subtitle={earned ? "Trophy · on your shelf" : "Trophy · locked"}
      onClose={onClose}
    >
      <div className="mt-4 flex items-center gap-4">
        <span
          className="grid h-16 w-16 shrink-0 place-items-center rounded-full"
          style={{
            background: "var(--surface2)",
            color: earned ? "var(--gold)" : "var(--faint)",
            boxShadow: `inset 0 0 0 1px ${earned ? "var(--gold-deep)" : "var(--border)"}`,
          }}
          aria-hidden
        >
          <Icon name="trophy" size={30} strokeWidth={earned ? 2 : 1.5} />
        </span>
        <p className="min-w-0 text-sm leading-relaxed break-words text-[var(--dim)]">{trophy.desc}</p>
      </div>
      <p className={`${labelCls} mt-5`}>{earned ? "How you earned it" : "What earns it"}</p>
      <p className="text-sm font-semibold">
        Win {trophy.need} duel{trophy.need > 1 ? "s" : ""} — you have {wins} win{wins === 1 ? "" : "s"} on your record.
      </p>
      <div className="mt-4 flex justify-between gap-2 text-[11px] font-semibold text-[var(--dim)]">
        <span className="break-words">
          {earned
            ? next
              ? `Next tier: ${next.label}`
              : "Top of the shelf"
            : `Progress to ${trophy.label}`}
        </span>
        <span className="mono shrink-0">
          {earned && !next
            ? `${wins} wins`
            : `${Math.min(wins, barTarget.need)} of ${barTarget.need} wins`}
        </span>
      </div>
      <div className="mt-1 h-2.5 overflow-hidden rounded-full bg-[var(--surface2)]">
        <div
          className="bar-anim h-full rounded-full"
          style={{
            width: `${Math.max(barFrac * 100, 2)}%`,
            background: "var(--gold)",
          }}
        />
      </div>
      <p className="mono mt-3 text-[11px] leading-relaxed text-[var(--dim)]">
        Trophies are counted from your finished, won duels only — voids never count.
      </p>
    </BottomSheet>
  );
}

// ---------- league activity sheet (League — Activity row) ----------
// The feed behind the League tab's Activity row. Every entry was
// derived server-side from a real record — a completed duel, a
// standings rank the table actually held, a badge or trophy the
// record earned, a streak day that was played or saved — so this
// sheet renders the server's entries verbatim and invents nothing.
// Tapping an entry opens the sheet it points at: the duel sheet for
// a result, the player card for a rank move, the badge / trophy
// sheet for an unlock, the quests sheet for a streak milestone.

function LeagueActivitySheet({
  entries,
  youAvatarId,
  youRing,
  onClose,
  onOpenDuel,
  onOpenPlayer,
  onOpenBadge,
  onOpenTrophy,
  onOpenStreak,
  onOpenPick,
}: {
  entries: LeagueEntry[];
  youAvatarId: AvatarId;
  youRing: string;
  onClose: () => void;
  onOpenDuel: (entry: LeagueEntry) => void;
  onOpenPlayer: (subject: string) => void;
  onOpenBadge: (name: string) => void;
  onOpenTrophy: (label: string) => void;
  onOpenStreak: () => void;
  onOpenPick: () => void;
}) {
  const iconFor = (e: LeagueEntry): { name: IconName; color: string } => {
    switch (e.kind) {
      case "duel":
        return { name: "swords", color: "var(--gold)" };
      case "rank":
        return {
          name: "chart",
          color: e.direction === "down" ? "var(--red)" : "var(--accent)",
        };
      case "badge":
        return { name: "medal", color: "var(--gold)" };
      case "trophy":
        return { name: "trophy", color: "var(--gold)" };
      case "streak":
        return { name: "flame", color: "var(--gold)" };
      case "pick":
        return { name: "bitcoin", color: "var(--accent)" };
    }
  };
  const open = (e: LeagueEntry) => {
    if (e.kind === "duel") onOpenDuel(e);
    else if (e.kind === "rank" && e.subject) onOpenPlayer(e.subject);
    else if (e.kind === "badge" && e.badge_name) onOpenBadge(e.badge_name);
    else if (e.kind === "trophy" && e.trophy_label) onOpenTrophy(e.trophy_label);
    else if (e.kind === "streak") onOpenStreak();
    else if (e.kind === "pick") onOpenPick();
  };
  const labelFor = (e: LeagueEntry): string => {
    switch (e.kind) {
      case "duel":
        return `${e.headline}. ${e.detail}. Opens the duel details.`;
      case "rank":
        return `${e.headline}. ${e.detail}. Opens the player card.`;
      case "badge":
        return `${e.headline}. ${e.detail}. Opens the badge details.`;
      case "trophy":
        return `${e.headline}. ${e.detail}. Opens the trophy details.`;
      case "streak":
        return `${e.headline}. ${e.detail}. Opens daily quests and your streak.`;
      case "pick":
        return `${e.headline}. ${e.detail}. Opens the Daily Direction Pick.`;
    }
  };
  return (
    <BottomSheet
      label="League activity"
      title="League activity"
      subtitle="Duel results, rank moves, unlocks, and streaks — every line traces to a stored record, newest first."
      onClose={onClose}
    >
      {entries.length === 0 ? (
        <p className="mt-4 rounded-[var(--radius)] bg-[var(--surface2)] p-4 text-sm leading-relaxed text-[var(--dim)]">
          Nothing on the wire yet. Finish a duel, move in the standings, earn a
          badge, or build a streak and it lands here the moment it's on your
          record.
        </p>
      ) : (
        <div
          className="mt-4 overflow-hidden rounded-[var(--radius)]"
          style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
        >
          {entries.map((e, i) => {
            const icon = iconFor(e);
            const showAvatar =
              (e.kind === "duel" || e.kind === "rank") && e.subject != null;
            return (
              <button
                key={e.id}
                type="button"
                onClick={() => open(e)}
                aria-label={labelFor(e)}
                className={`flex w-full items-center gap-3 bg-[var(--surface)] px-4 py-3 text-left ${i > 0 ? "border-t border-[var(--border)]" : ""}`}
              >
                {showAvatar && e.subject ? (
                  <AvatarFace
                    avatarId={
                      e.subject === "you" ? youAvatarId : botAvatarId(e.subject)
                    }
                    ring={e.subject === "you" ? youRing : botRingHex(e.subject)}
                    size={36}
                  />
                ) : (
                  <span
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface2)]"
                    style={{
                      color: icon.color,
                      boxShadow: "inset 0 0 0 1px var(--border)",
                    }}
                    aria-hidden
                  >
                    <Icon name={icon.name} size={16} />
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="font-display block text-sm leading-snug font-extrabold break-words">
                    {e.headline}
                  </span>
                  <span className="mt-0.5 block text-xs leading-snug break-words text-[var(--dim)]">
                    {e.detail}
                  </span>
                  <span className="mono mt-0.5 block text-[11px] text-[var(--faint)]">
                    {fmtDetroitTime(Math.floor(new Date(e.at).getTime() / 1000))} · Detroit
                  </span>
                </span>
                <Icon name="chevron" size={16} className="shrink-0 text-[var(--faint)]" />
              </button>
            );
          })}
        </div>
      )}
      <p className="mono mt-3 text-[11px] leading-relaxed text-[var(--dim)]">
        For you and the bot rivals alike, derived from the same records the
        standings, the trophy shelf, and the streak already read. Nothing here
        is posted or shared — it's your league's own wire.
      </p>
    </BottomSheet>
  );
}

// ---------- daily quests sheet (Home — quests row / streak flame) ----------
// Today's three quests with live progress bars and coin rewards, the
// streak card, the at-risk freeze buyback, and milestone celebrations.
// Every number on this sheet comes from the server's quest state,
// which is derived from the real trades / duels / claims record —
// claiming and buying a freeze are server actions that move real
// coins through the wallet ledger.

// ---------- Pattern Hunter — daily chart quiz (Home) ----------
// Three rounds a day, each a real historical BTC/USD snippet from
// Coinbase with the right edge cut off. The server built the rounds,
// stored the correct answers, and pays the rewards through the
// ledger — this sheet only asks, shows, and reveals. The reveal
// extends the same chart with the real candles that followed the
// cut (gold dashed line), states the actual outcome, and ties it to
// the player's own indicator line the server computed from their
// live settings. One play per day: a finished day opens on the
// score summary, and answered rounds can never be answered again.

function fmtDetroitDate(epochSec: number): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Detroit",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(epochSec * 1000));
}

const fmtOutcomePct = (n: number) =>
  `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)}%`;

// The snippet chart: plain candles for the 24 hours shown; when the
// reveal's next candles are passed, they draw after a gold dashed
// cut line so "what happened next" reads off the same chart.
function SnippetChart({
  snippet,
  next,
}: {
  snippet: Candle[];
  next?: Candle[];
}) {
  const reveal = next != null && next.length > 0;
  const all = reveal ? [...snippet, ...next] : snippet;
  if (all.length === 0) return null;
  const W = 340;
  const H = 148;
  const PAD = 5;
  const min = Math.min(...all.map((c) => c.low));
  const max = Math.max(...all.map((c) => c.high));
  const span = max - min || 1;
  const step = (W - PAD * 2) / all.length;
  const x = (i: number) => PAD + (i + 0.5) * step;
  const y = (v: number) => PAD + (1 - (v - min) / span) * (H - PAD * 2);
  const bw = Math.max(3, step * 0.62);
  const first = all[0]!;
  const lastC = all[all.length - 1]!;
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="w-full"
      role="img"
      aria-label={`BTC/USD hourly candles, ${fmtDetroitDate(first.t)}${reveal ? ", with the six hours after the cut shown past the gold line" : ""}`}
    >
      {all.map((c, i) => {
        const up = c.close >= c.open;
        const color = up ? "var(--accent)" : "var(--red)";
        const inReveal = reveal && i >= snippet.length;
        return (
          <g key={c.t} opacity={inReveal ? 0.55 : 1}>
            <line
              x1={x(i)}
              x2={x(i)}
              y1={y(c.high)}
              y2={y(c.low)}
              stroke={color}
              strokeWidth={1.2}
            />
            <rect
              x={x(i) - bw / 2}
              y={y(Math.max(c.open, c.close))}
              width={bw}
              height={Math.max(1.5, Math.abs(y(c.open) - y(c.close)))}
              fill={color}
              rx={0.8}
            />
          </g>
        );
      })}
      {reveal ? (
        <line
          x1={x(snippet.length - 1) + step / 2}
          x2={x(snippet.length - 1) + step / 2}
          y1={4}
          y2={H - 4}
          stroke="var(--gold)"
          strokeWidth={1.4}
          strokeDasharray="4 3"
        />
      ) : null}
      <text x={PAD} y={H - 2} fill="var(--faint)" fontSize={8.5} fontFamily="var(--font-mono)">
        ${fmtPrice(min)}
      </text>
      <text
        x={W - PAD}
        y={11}
        textAnchor="end"
        fill="var(--faint)"
        fontSize={8.5}
        fontFamily="var(--font-mono)"
      >
        ${fmtPrice(max)}
      </text>
      <title>{`Last candle shown: ${fmtDetroitTime(lastC.t)}`}</title>
    </svg>
  );
}

// ---------- Daily Direction Pick sheet (Home — pick row) ----------
// One free call a day: UP or DOWN on whether BTC closes the Detroit
// day above where it opened it (midnight to midnight). The server
// owns everything that matters — the noon-Detroit lock, the
// one-pick-per-day rule, and settlement against the real Coinbase
// hourly candles at the two midnights, paying exactly 10 coins
// through the ledger on a correct call and never debiting on a
// miss. This sheet only shows the server's state, takes the tap,
// and renders the stored history verbatim.

function DailyPickSheet({
  pickState,
  onClose,
  onPicked,
  onRefused,
}: {
  pickState: DailyPickState;
  onClose: () => void;
  onPicked: (msg: string) => void;
  onRefused: (msg: string) => void;
}) {
  const [error, setError] = useState("");
  const pickMut = useMutation({
    mutationFn: (pick: "up" | "down") => api.makeDailyPick({ pick }),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        onPicked(r.message);
        onClose();
      } else {
        // A refusal (window closed, already picked) is shown in
        // the sheet AND on the persistent feedback line, so the
        // reason is never a silent failure.
        setError(r.message);
        onRefused(r.message);
      }
    },
    onError: (e) =>
      setError(e.message || "That pick didn't save — check your connection and try again."),
  });
  const today = pickState.today;
  const pctOf = (r: NonNullable<DailyPickRow>) =>
    r.reference_price != null && r.settlement_price != null && r.reference_price > 0
      ? ((r.settlement_price - r.reference_price) / r.reference_price) * 100
      : null;
  const historyRow = (r: NonNullable<DailyPickRow>) => {
    const pct = pctOf(r);
    return (
      <div key={r.day_key} className="rounded-2xl bg-[var(--surface2)] px-4 py-3">
        <div className="flex items-center gap-2">
          <p className="font-display min-w-0 flex-1 text-sm font-extrabold break-words">
            {fmtDate(`${r.day_key}T12:00:00`)} — you called {r.pick.toUpperCase()}
          </p>
          {r.settled ? (
            <span
              className="mono shrink-0 rounded-full bg-[var(--surface3)] px-2.5 py-1 text-[11px] font-bold"
              style={{ color: r.correct ? "var(--accent)" : "var(--dim)" }}
            >
              {r.correct ? "+10 coins" : "Missed · +0"}
            </span>
          ) : (
            <span className="mono shrink-0 rounded-full bg-[var(--surface3)] px-2.5 py-1 text-[11px] font-bold text-[var(--gold)]">
              Settles midnight
            </span>
          )}
        </div>
        {r.settled && r.reference_price != null && r.settlement_price != null ? (
          <p className="mono mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
            BTC ${fmtPrice(r.reference_price)} → ${fmtPrice(r.settlement_price)}
            {pct != null ? ` (${pct >= 0 ? "+" : "−"}${Math.abs(pct).toFixed(2)}%)` : ""} · midnight to midnight, Detroit ·{" "}
            {r.correct ? "the house paid 10 coins" : "nothing lost — the pick is free"}
          </p>
        ) : r.reference_price != null ? (
          <p className="mono mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
            Day opened at ${fmtPrice(r.reference_price)} (Coinbase, midnight Detroit) — the close at midnight decides it.
          </p>
        ) : null}
      </div>
    );
  };

  return (
    <BottomSheet
      label="Daily Direction Pick"
      title="Daily Direction Pick"
      subtitle="One free call a day — BTC up or down by midnight, Detroit time. Right pays 10 coins from the house; wrong costs nothing. No stake, ever."
      onClose={onClose}
    >
      {today?.settled ? (
        <div className={`${today.correct ? "gold-wash" : "purple-card"} mt-4 rounded-[var(--radius)] p-4`}>
          <p className="font-display text-lg leading-tight font-black">
            {today.correct
              ? `You called ${today.pick.toUpperCase()} — and took the 10 coins`
              : `You called ${today.pick.toUpperCase()} — BTC went ${today.outcome ?? "the other way"}`}
          </p>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            {today.reference_price != null && today.settlement_price != null
              ? `Settled on the real Coinbase prices: $${fmtPrice(today.reference_price)} at midnight to $${fmtPrice(today.settlement_price)} at midnight, Detroit. `
              : ""}
            {today.correct
              ? "The 10 coins are in your wallet through the ledger."
              : "Nothing was debited — a missed pick never costs coins."}{" "}
            A fresh pick opens at midnight.
          </p>
        </div>
      ) : today ? (
        <div className="purple-card mt-4 rounded-[var(--radius)] p-4">
          <p className="mono text-[11px] font-bold tracking-[0.18em] text-[var(--gold)] uppercase">
            {pickState.detroit_hour < 12 ? "Picked — locks at noon" : "Locked in"}
          </p>
          <p className="font-display mt-1.5 text-2xl leading-none font-black">
            {today.pick === "up" ? "▲ UP" : "▼ DOWN"}
            <span className="ml-2 text-base font-bold text-[#d8cff7]">by midnight</span>
          </p>
          <p className="mt-2 text-sm leading-relaxed text-[#d8cff7]">
            {today.reference_price != null
              ? `Today opened at $${fmtPrice(today.reference_price)} (Coinbase, midnight Detroit). `
              : ""}
            {pickState.detroit_hour < 12
              ? "Your call is in — it locks at noon Detroit and can't be changed. "
              : "The window closed at noon, so this call is final. "}
            It settles against the real Coinbase price at midnight tonight: above the open pays 10 coins, below pays nothing and costs nothing.
          </p>
        </div>
      ) : pickState.can_pick ? (
        <div className="mt-4">
          <p className="font-display text-base font-black">BTC up or down by midnight?</p>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            Today opened at midnight Detroit on Coinbase. Make the call before noon — it locks at noon and can't be changed, then settles on tonight's real midnight close.
          </p>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={pickMut.isPending}
              onClick={() => pickMut.mutate("up")}
              aria-label="Pick UP — BTC closes today above where it opened at midnight Detroit"
              className="rounded-[var(--radius)] bg-[var(--accent)] py-4 font-display text-lg font-black tracking-wide text-[var(--accent-ink)] disabled:opacity-40"
            >
              ▲ UP
            </button>
            <button
              type="button"
              disabled={pickMut.isPending}
              onClick={() => pickMut.mutate("down")}
              aria-label="Pick DOWN — BTC closes today below where it opened at midnight Detroit"
              className="rounded-[var(--radius)] bg-[var(--red)] py-4 font-display text-lg font-black tracking-wide text-white disabled:opacity-40"
            >
              ▼ DOWN
            </button>
          </div>
          <p className="mono mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
            Free — no coins leave your wallet for a pick, win or lose.
          </p>
        </div>
      ) : (
        <div className="mt-4 rounded-[var(--radius)] bg-[var(--surface2)] p-4">
          <p className="font-display text-base font-black">Today's pick is gone</p>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            The window closes at noon Detroit — a call made after that would be made with half the day already known, so the game doesn't take it. A fresh pick opens at midnight.
          </p>
        </div>
      )}

      {error ? (
        <p role="alert" className="mono mt-3 text-[13px] leading-relaxed font-semibold text-[var(--red)]">
          {error}
        </p>
      ) : null}

      {pickState.history.length > 0 ? (
        <>
          <p className={`${labelCls} mt-5`}>Your pick history</p>
          <div className="mt-2 space-y-2">
            {pickState.history.map((r) => historyRow(r))}
          </div>
        </>
      ) : (
        <p className="mono mt-4 text-[11px] leading-relaxed text-[var(--dim)]">
          No past picks yet — your settled calls land here, and in the League activity feed the morning after.
        </p>
      )}

      <p className="mono mt-4 text-[10px] leading-relaxed text-[var(--faint)]">
        How it settles: the server compares the real Coinbase hourly candle opens at the day's two Detroit midnights — never an intraday price, never a price you send. One pick per day, locked at noon, settled once. A flat close (the exact same price) counts as a miss for both calls.
      </p>
    </BottomSheet>
  );
}

// ---------- Setup of the Day sheet (Home) ----------
// Today's one computed BTC/USD idea in full: the bias headline and
// its one line of reasoning, the entry zone / stop / target with
// the risk quoted honestly, and the exact indicator readings the
// levels were derived from — every number computed server-side from
// the real Coinbase candles that closed before midnight Detroit
// and the player's live RSI / EMA periods. The sheet says plainly
// what it is: a computed setup from the game's own indicators, not
// an analyst's opinion and not a promise, and it can be wrong. The
// only action is Copy to Chart — a purely local hand-off that draws
// the levels on the player's Trade chart; opening this sheet or
// copying moves no coins, positions, or orders.
function SetupSheet({
  setupState,
  onClose,
  onCopy,
}: {
  setupState: DailySetupState;
  onClose: () => void;
  onCopy: (s: DailySetup) => void;
}) {
  const s = setupState.setup;
  const long = s?.bias === "long";
  const levelRow = (
    label: string,
    color: string,
    value: string,
    note: string,
  ) => (
    <div className="flex items-baseline gap-3 py-2.5">
      <span
        className="mono w-[86px] shrink-0 text-[11px] font-bold tracking-widest uppercase"
        style={{ color }}
      >
        {label}
      </span>
      <span className="mono min-w-0 flex-1 text-[15px] font-bold break-words">
        {value}
      </span>
      <span className="mono shrink-0 text-right text-[11px] font-semibold text-[var(--dim)]">
        {note}
      </span>
    </div>
  );
  const readingRow = (label: string, value: string) => (
    <div className="flex items-baseline justify-between gap-3 py-1.5">
      <span className="text-[13px] font-semibold text-[var(--dim)]">{label}</span>
      <span className="mono text-right text-[13px] font-bold">{value}</span>
    </div>
  );

  return (
    <BottomSheet
      label="Setup of the Day"
      title="Setup of the Day"
      subtitle={`One BTC/USD idea for ${fmtDate(`${setupState.day_key}T12:00:00`)} — computed from real Coinbase candles and your own indicator settings. Not an analyst's opinion.`}
      onClose={onClose}
    >
      {s ? (
        <>
          <div className="purple-card mt-4 rounded-[var(--radius)] p-4">
            <p
              className="mono text-[11px] font-bold tracking-[0.18em] uppercase"
              style={{ color: long ? "var(--accent)" : "var(--red)" }}
            >
              {long ? "▲ Long idea" : "▼ Short idea"}
            </p>
            <p className="font-display mt-1.5 text-2xl leading-tight font-black">
              {s.headline.replace(/^(Long|Short) — /, "")}
            </p>
            <p className="mt-2 text-sm leading-relaxed text-[#d8cff7]">
              {s.reasoning}
            </p>
          </div>

          <p className={`${labelCls} mt-5`}>The levels</p>
          <div className="mt-1 divide-y divide-[var(--border)] rounded-2xl bg-[var(--surface2)] px-4 py-1.5">
            {levelRow(
              "Entry zone",
              "var(--violet)",
              `$${fmtPrice(s.entry_low)} – $${fmtPrice(s.entry_high)}`,
              long ? "buy the zone" : "sell the zone",
            )}
            {levelRow(
              "Stop",
              "var(--red)",
              `$${fmtPrice(s.stop)}`,
              `${s.risk_pct.toFixed(2)}% risk`,
            )}
            {levelRow(
              "Target",
              "var(--accent)",
              `$${fmtPrice(s.target)}`,
              `+${s.reward_pct.toFixed(2)}% · 1 : ${s.rr.toFixed(2)} R`,
            )}
          </div>
          <p className="mono mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
            Risk and reward are measured from the middle of the entry zone
            (${fmtPrice(s.entry_mid)}). BTC closed the night at $
            {fmtPrice(s.last_price)} — the last candle in the read ended{" "}
            {fmtDetroitTime(s.last_candle_t)} ET.
          </p>

          <p className={`${labelCls} mt-5`}>The readings behind it</p>
          <div className="mt-1 rounded-2xl bg-[var(--surface2)] px-4 py-2">
            {readingRow(
              `Your RSI(${s.rsi_period})`,
              s.rsi != null
                ? `${s.rsi.toFixed(1)} — ${s.rsi_zone}`
                : "not enough candles",
            )}
            {readingRow(
              `Your EMA(${s.ema_period})`,
              s.ema != null
                ? `$${fmtPrice(s.ema)} — close ${s.price_vs_ema_pct != null ? `${s.price_vs_ema_pct >= 0 ? "+" : "−"}${Math.abs(s.price_vs_ema_pct).toFixed(2)}% ${s.price_vs_ema_pct >= 0 ? "above" : "below"}` : ""}`
                : "not enough candles",
            )}
            {readingRow(
              "ATR(14), hourly",
              `$${fmtPrice(s.atr)} — sizes the zone and the stop buffer`,
            )}
            {readingRow(
              "Swing low / high (48 candles)",
              `$${fmtPrice(s.support)} / $${fmtPrice(s.resistance)} — the stop and target anchors`,
            )}
          </div>

          <p className="mt-4 rounded-2xl bg-[var(--surface2)] px-4 py-3 text-[13px] leading-relaxed text-[var(--dim)]">
            This is a computed setup from the game's own indicators — the
            same RSI and EMA periods on your Trade chart — not an analyst's
            opinion and not a promise of anything. It can be wrong: on
            plenty of days the stop is the level that fills. Whether to
            trade it, and with how many coins, is your call.
          </p>

          <button
            type="button"
            onClick={() => onCopy(s)}
            aria-label="Copy today's setup to my Trade chart — draws the entry zone, stop and target as lines on the chart; places no order and spends no coins"
            className="font-display mt-4 w-full rounded-[var(--radius)] bg-[var(--accent)] py-4 text-lg font-black tracking-wide text-[var(--accent-ink)]"
          >
            Copy to Chart
          </button>
          <p className="mono mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
            Drops the entry zone, stop and target onto your Trade chart as
            lines you can move — scrub the chart and pin a price to move
            any line, then trade the idea with the Buy / Sell chips.
            Copying places no order and spends no coins.
          </p>

          <p className="mono mt-4 text-[10px] leading-relaxed text-[var(--faint)]">
            How it's built: the server reads the {s.candle_count} hourly
            Coinbase candles that closed before midnight Detroit today and
            applies your live RSI({s.rsi_period}) / EMA({s.ema_period})
            settings — change them on the Trade chart and today's readings
            re-derive from the same candles. Entry zone: from the midnight
            close toward the swing level, at most half an ATR deep. Stop:
            just beyond that swing level plus a quarter-ATR buffer. Target:
            the swing level on the other side. One setup per Detroit day —
            at midnight a fresh one replaces it and yesterday's is gone.
            Opening this sheet or copying the setup writes nothing: no
            coins, positions, or orders move.
          </p>
        </>
      ) : (
        <div className="mt-4 rounded-[var(--radius)] bg-[var(--surface2)] p-4">
          <p className="font-display text-base font-black">
            Today's setup isn't available
          </p>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            {setupState.message}
          </p>
        </div>
      )}
    </BottomSheet>
  );
}

function PatternHunterSheet({
  patternState,
  onClose,
  onAnswered,
}: {
  patternState: PatternState;
  onClose: () => void;
  onAnswered: () => void;
}) {
  const rounds = patternState.rounds;
  const firstOpen = rounds.findIndex((r) => !r.answered);
  const [roundIdx, setRoundIdx] = useState(firstOpen === -1 ? 0 : firstOpen);
  const [showSummary, setShowSummary] = useState(firstOpen === -1);
  const [reveal, setReveal] = useState<PatternAnswer | null>(null);
  const [error, setError] = useState("");

  const answerMut = useMutation({
    mutationFn: (choice: string) =>
      api.answerPatternRound({ roundIndex: roundIdx, choice }),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        setReveal(r);
        onAnswered();
      } else {
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e.message || "That didn't go through — check your connection and try again."),
  });

  const round: PatternRound | undefined = rounds[roundIdx];
  const answeredCount = rounds.filter((r) => r.answered).length;
  const correctSoFar = rounds.filter((r) => r.correct === true).length;

  const advance = () => {
    setReveal(null);
    setError("");
    const nextOpen = rounds.findIndex(
      (r, i) => i > roundIdx && !r.answered,
    );
    if (nextOpen === -1) {
      setShowSummary(true);
    } else {
      setRoundIdx(nextOpen);
    }
  };

  return (
    <BottomSheet
      label="Pattern Hunter"
      title="Pattern Hunter"
      subtitle={`Today · ${fmtDate(`${patternState.date}T12:00:00`)} · real BTC/USD history from Coinbase`}
      onClose={onClose}
    >
      {showSummary ? (
        <>
          <div
            className={`${patternState.correct_count === 3 ? "gold-wash" : "purple-card"} mt-4 rounded-[var(--radius)] p-4`}
          >
            <p className="font-display text-lg leading-tight font-black">
              {patternState.correct_count === 3
                ? "Perfect day — 3 for 3"
                : `You went ${patternState.correct_count} of 3 today`}
            </p>
            <p className="mt-1 text-sm leading-snug text-[var(--dim)]">
              {patternState.coins_earned > 0
                ? `+${patternState.coins_earned} coins landed in your wallet through the ledger.`
                : "No coins today — and wrong answers cost nothing."}{" "}
              Today's quiz is locked; a fresh set of real charts lands at
              midnight, Detroit time.
            </p>
          </div>
          <div className="mt-4 flex flex-col gap-2.5">
            {rounds.map((r) => (
              <div
                key={r.round_index}
                className="rounded-2xl border border-[var(--border)] bg-[var(--surface2)] p-3.5"
              >
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="font-display text-sm leading-tight font-bold break-words">
                      Round {r.round_index + 1} — {r.question}
                    </p>
                    <p className="mono mt-1 text-[11px] leading-snug font-semibold text-[var(--dim)]">
                      You said {r.chosen ?? "—"} · it was{" "}
                      {r.reveal?.correct_choice ?? "—"}
                      {r.kind === "direction" && r.reveal
                        ? ` (${fmtOutcomePct(r.reveal.outcome_pct)} over the next 6 hours)`
                        : ""}
                    </p>
                    {r.reveal ? (
                      <p className="mt-1 text-xs leading-snug text-[var(--dim)]">
                        {r.reveal.indicator_line}
                      </p>
                    ) : null}
                  </div>
                  {r.correct ? (
                    <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface3)] px-2.5 py-1 text-[11px] font-bold text-[var(--accent)]">
                      <Icon name="check" size={12} strokeWidth={2.6} />
                      +{r.reward}
                    </span>
                  ) : (
                    <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface3)] px-2.5 py-1 text-[11px] font-bold text-[var(--red)]">
                      <Icon name="x" size={12} strokeWidth={2.6} />
                      +0
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
      ) : round ? (
        <>
          {/* Round progress */}
          <div className="mt-4 flex items-center gap-2">
            {rounds.map((r, i) => (
              <span
                key={r.round_index}
                className="grid h-7 w-7 place-items-center rounded-full text-[11px] font-bold"
                style={{
                  background:
                    i === roundIdx
                      ? "var(--gold)"
                      : r.answered
                        ? "var(--surface3)"
                        : "var(--surface2)",
                  color:
                    i === roundIdx
                      ? "var(--accent-ink)"
                      : r.answered
                        ? r.correct
                          ? "var(--accent)"
                          : "var(--red)"
                        : "var(--faint)",
                  boxShadow:
                    i === roundIdx
                      ? undefined
                      : "inset 0 0 0 1px var(--border)",
                }}
                aria-hidden
              >
                {r.answered ? (
                  r.correct ? (
                    <Icon name="check" size={12} strokeWidth={3} />
                  ) : (
                    <Icon name="x" size={12} strokeWidth={3} />
                  )
                ) : (
                  i + 1
                )}
              </span>
            ))}
            <span className="mono ml-1 text-[11px] font-semibold text-[var(--dim)]">
              Round {roundIdx + 1} of 3 · {correctSoFar} correct so far
            </span>
          </div>

          <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">
            A real piece of BTC/USD history, right edge cut off. Read the
            chart and make the call — 5 coins per correct read, 25 for a
            perfect day. Wrong answers cost nothing.
          </p>

          {/* The snippet */}
          <div className="mt-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface2)] p-3">
            {round.snippet.length > 0 ? (
              <>
                <SnippetChart
                  snippet={round.snippet}
                  next={reveal ? reveal.next : undefined}
                />
                <p className="mono mt-1.5 text-[11px] font-semibold text-[var(--dim)]">
                  BTC/USD · {fmtDetroitDate(round.snippet[0]!.t)} · 24 hourly
                  candles
                  {reveal
                    ? " · gold line = the cut — the faded candles are what really happened next"
                    : " · the chart is cut off at the right edge"}
                </p>
              </>
            ) : (
              <p className="text-sm leading-relaxed text-[var(--dim)]">
                This chart couldn't load from Coinbase just now — your
                round is saved. Close the sheet and reopen it in a moment.
              </p>
            )}
          </div>

          {reveal ? (
            <>
              <div
                className="mt-3 rounded-[var(--radius)] border p-4"
                style={{
                  borderColor: reveal.correct
                    ? "rgba(198,241,53,0.55)"
                    : "rgba(255,82,82,0.55)",
                  background: "var(--surface)",
                }}
              >
                <div className="flex items-center gap-2.5">
                  <span
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-full"
                    style={{
                      background: reveal.correct
                        ? "var(--accent)"
                        : "var(--red)",
                      color: "var(--accent-ink)",
                    }}
                    aria-hidden
                  >
                    <Icon
                      name={reveal.correct ? "check" : "x"}
                      size={17}
                      strokeWidth={2.8}
                    />
                  </span>
                  <p className="font-display leading-tight font-black">
                    {reveal.correct
                      ? `Correct read — +${reveal.reward} coins`
                      : "Not this time — no coins lost"}
                  </p>
                </div>
                <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                  {round.kind === "direction" ? (
                    <>
                      BTC moved {fmtOutcomePct(reveal.outcome_pct ?? 0)} over
                      the next 6 hours — the answer was{" "}
                      <span className="font-bold text-[var(--text)]">
                        {reveal.correct_choice}
                      </span>
                      .
                    </>
                  ) : (
                    <>
                      The pattern was{" "}
                      <span className="font-bold text-[var(--text)]">
                        {reveal.correct_choice}
                      </span>
                      . After the cut, BTC moved{" "}
                      {fmtOutcomePct(reveal.outcome_pct ?? 0)} over the next 6
                      hours.
                    </>
                  )}
                </p>
                {reveal.indicator_line ? (
                  <p className="mono mt-2 flex items-start gap-1.5 text-[11px] leading-snug font-semibold text-[var(--dim)]">
                    <Icon name="signal" size={13} className="mt-px shrink-0" />
                    {reveal.indicator_line}
                  </p>
                ) : null}
                {reveal.perfect_bonus > 0 ? (
                  <p className="mono mt-2 text-[11px] font-bold text-[var(--gold)]">
                    Perfect day — the 10-coin bonus is in this round's payout
                    (25 total).
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                className={`${primaryBtn} mt-3 w-full`}
                onClick={advance}
              >
                {answeredCount >= 3 || reveal.day_complete
                  ? "See today's score"
                  : "Next round"}
              </button>
            </>
          ) : round.snippet.length > 0 ? (
            <>
              <p className="font-display mt-4 text-lg leading-tight font-black">
                {round.question}
              </p>
              <div className="mt-2.5 flex flex-col gap-2">
                {round.choices.map((choice) => (
                  <button
                    key={choice}
                    type="button"
                    disabled={answerMut.isPending}
                    onClick={() => answerMut.mutate(choice)}
                    aria-label={`Answer round ${roundIdx + 1}: ${choice}`}
                    className="w-full rounded-2xl border border-[var(--border)] bg-[var(--surface2)] px-4 py-3.5 text-left font-display text-[15px] font-extrabold disabled:opacity-50"
                  >
                    {round.kind === "direction"
                      ? choice === "Up"
                        ? "▲ Up"
                        : choice === "Down"
                          ? "▼ Down"
                          : "→ Sideways"
                      : choice}
                  </button>
                ))}
              </div>
              {answerMut.isPending ? (
                <p className="mono mt-2 text-[11px] font-semibold text-[var(--dim)]">
                  Checking your read against the real candles…
                </p>
              ) : null}
            </>
          ) : null}

          {error ? (
            <p role="status" className="mono mt-3 text-[13px] font-semibold text-[var(--red)]">
              {error}
            </p>
          ) : null}
        </>
      ) : null}

      <p className="mt-4 text-xs leading-relaxed text-[var(--faint)]">
        Every snippet is a real stretch of BTC/USD hourly candles from
        Coinbase — the date under each chart is when it actually
        happened. One quiz per day; rewards pay into your wallet through
        the ledger, once per round.
      </p>
    </BottomSheet>
  );
}

function QuestSheet({
  questState,
  balance,
  onClose,
  onPaid,
}: {
  questState: QuestState;
  balance: number;
  onClose: () => void;
  onPaid: (message: string) => void;
}) {
  const [error, setError] = useState("");
  const streak = questState.streak;
  const buybackCost = streak.buyback_cost ?? 0;

  const claimMut = useMutation({
    mutationFn: (questKey: string) => api.claimQuestReward({ questKey }),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        onPaid(r.message);
      } else {
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e.message || "That didn't go through — check your connection and try again."),
  });

  const freezeMut = useMutation({
    mutationFn: () => api.buyStreakFreeze({}),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        onPaid(r.message);
      } else {
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e.message || "That didn't go through — check your connection and try again."),
  });

  return (
    <BottomSheet
      label="Daily quests"
      title="Daily quests"
      subtitle={`Today · ${fmtDate(`${questState.date}T12:00:00`)} · new board at midnight, Detroit time`}
      onClose={onClose}
    >
      {/* Streak card */}
      <div className="purple-card mt-4 rounded-[var(--radius)] p-4">
        <div className="flex items-center gap-3">
          <Icon
            name="flame"
            size={32}
            className={
              streak.at_risk
                ? "shrink-0 text-[var(--red)]"
                : streak.days > 0
                  ? "shrink-0 text-[var(--gold)]"
                  : "shrink-0 text-[var(--faint)]"
            }
          />
          <div className="min-w-0">
            <p className="font-display text-lg leading-tight font-black">
              {streak.days}-day streak
            </p>
            <p className="mt-0.5 text-[13px] leading-snug text-[var(--dim)]">
              {streak.played_today
                ? "You've played today — the streak is safe."
                : streak.days > 0
                  ? "Make a trade or enter a duel today to keep it alive."
                  : "Make a trade or enter a duel to start your streak."}
            </p>
          </div>
        </div>
        <p className="mono mt-3 flex items-start gap-1.5 text-[11px] leading-snug font-semibold text-[var(--dim)]">
          <Icon name="shield" size={13} className="mt-px shrink-0" />
          {streak.freeze_used_this_week
            ? "This week's streak freeze has been used — a missed day now costs coins to save."
            : "Weekly streak freeze ready — one missed day a week is forgiven free."}
        </p>
      </div>

      {/* Streak at risk — buy the freeze back or lose the streak */}
      {streak.at_risk ? (
        <div
          className="mt-3 rounded-[var(--radius)] border bg-[var(--surface)] p-4"
          style={{ borderColor: "rgba(255,82,82,0.55)" }}
        >
          <p className="font-display font-extrabold text-[var(--red)]">
            Your streak is on the line
          </p>
          <p className="mt-1 text-sm leading-snug text-[var(--dim)]">
            You missed a day and this week's free freeze is already used.
            Buy the freeze back to keep your {streak.days}-day streak —
            otherwise it resets.
          </p>
          <button
            type="button"
            className={`${primaryBtn} mt-3 w-full`}
            disabled={freezeMut.isPending || balance < buybackCost}
            onClick={() => freezeMut.mutate()}
          >
            {freezeMut.isPending
              ? "Buying…"
              : `Buy streak freeze — ${buybackCost} coins`}
          </button>
          {balance < buybackCost ? (
            <p className="mono mt-2 text-[11px] font-semibold text-[var(--dim)]">
              You need {buybackCost} free coins — you have {balance.toLocaleString()}.
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Milestone celebration */}
      {streak.milestone != null ? (
        <div className="gold-wash mt-3 flex items-center gap-3 rounded-[var(--radius)] p-4">
          <Icon name="trophy" size={28} className="shrink-0 text-[var(--gold)]" />
          <div className="min-w-0">
            <p className="font-display leading-tight font-black">
              {streak.milestone}-day streak milestone
            </p>
            <p className="mt-0.5 text-[13px] leading-snug text-[var(--dim)]">
              You reached a {streak.milestone}-day streak — showing up
              every day is the whole game.
            </p>
          </div>
        </div>
      ) : null}

      {/* Today's quests */}
      <p className="font-display mt-5 mb-2.5 text-[13px] font-extrabold tracking-[0.16em] uppercase">
        Today's quests
      </p>
      <div className="flex flex-col gap-2.5">
        {questState.quests.map((q) => {
          const pct = Math.min(100, (q.progress / Math.max(q.target, 1)) * 100);
          return (
            <div
              key={q.key}
              className="rounded-2xl border border-[var(--border)] bg-[var(--surface2)] p-3.5"
            >
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="font-display text-sm leading-tight font-bold break-words">
                    {q.title}
                  </p>
                  <p className="mono mt-1 text-[11px] font-semibold text-[var(--dim)]">
                    {Math.min(q.progress, q.target)} of {q.target}
                  </p>
                </div>
                <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface3)] px-2.5 py-1 text-[11px] font-bold text-[var(--gold)]">
                  <Icon name="coin" size={12} />
                  {q.reward}
                </span>
                {q.claimed ? (
                  <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface3)] px-2.5 py-1 text-[11px] font-bold text-[var(--accent)]">
                    <Icon name="check" size={12} strokeWidth={2.6} />
                    Claimed
                  </span>
                ) : q.complete ? (
                  <button
                    type="button"
                    className="shrink-0 rounded-full bg-[var(--accent)] px-3.5 py-1.5 font-display text-xs font-black text-[var(--accent-ink)] disabled:opacity-40"
                    disabled={claimMut.isPending}
                    onClick={() => claimMut.mutate(q.key)}
                  >
                    {claimMut.isPending && claimMut.variables === q.key
                      ? "Claiming…"
                      : "Claim"}
                  </button>
                ) : null}
              </div>
              <div className="mt-2.5 h-2 overflow-hidden rounded-full bg-[var(--surface3)]">
                <div
                  className="bar-anim h-full rounded-full"
                  style={{
                    width: `${pct}%`,
                    background: q.complete ? "var(--accent)" : "var(--violet)",
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>

      {error ? (
        <p role="status" className="mono mt-3 text-[13px] font-semibold text-[var(--red)]">
          {error}
        </p>
      ) : null}

      <p className="mt-4 text-xs leading-relaxed text-[var(--faint)]">
        Progress counts straight from today's trades and duels. Rewards
        land in your wallet the moment you claim them — once per quest,
        per day.
      </p>
    </BottomSheet>
  );
}

// ---------- avatar picker (bottom sheet, opened from the Profile
// player card) ----------
// Pick an illustrated avatar + ring color, preview it live in the
// sheet, and Save to store it on the player card server-side
// (updateAvatar) so the choice survives reloads and shows in the app
// bar, standings, and the VS room. Dismisses on backdrop tap, the
// close button, Escape, or a swipe-down drag on the sheet's handle.

function AvatarPickerSheet({
  currentAvatarId,
  currentRingId,
  onClose,
  onSaved,
}: {
  currentAvatarId: string;
  currentRingId: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [selAvatar, setSelAvatar] = useState<AvatarId>(avatarById(currentAvatarId).id);
  const [selRing, setSelRing] = useState<RingColorId>(
    RING_COLORS.find((r) => r.id === currentRingId)?.id ?? "lime",
  );
  const [error, setError] = useState("");
  const [dragY, setDragY] = useState<number | null>(null);
  const dragStart = useRef<number | null>(null);

  // Same shared lock as every other sheet: page frozen behind,
  // gestures scroll this sheet's own data-sheet-scroll area only.
  useSheetScrollLock();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const saveMut = useMutation({
    mutationFn: (args: { avatarId: AvatarId; ringColor: RingColorId }) =>
      api.updateAvatar(args),
    onSuccess: (r) => {
      if (r.ok) {
        onSaved(r.message);
      } else {
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e.message || "Avatar didn't save — check your connection and try again."),
  });

  const onDragStart = (e: ReactPointerEvent) => {
    dragStart.current = e.clientY;
    setDragY(0);
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onDragMove = (e: ReactPointerEvent) => {
    if (dragStart.current == null) return;
    setDragY(Math.max(0, e.clientY - dragStart.current));
  };
  const onDragEnd = () => {
    if (dragStart.current == null) return;
    const dy = dragY ?? 0;
    dragStart.current = null;
    setDragY(null);
    if (dy > 90) onClose();
  };

  const dragging = dragY != null;

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="Choose your avatar">
      <button
        type="button"
        aria-label="Dismiss avatar picker"
        className="backdrop-in absolute inset-0 h-full w-full cursor-default bg-black/70"
        onClick={onClose}
      />
      <div className="pointer-events-none relative mx-auto flex h-full w-full max-w-[430px] flex-col justify-end">
        <div
          data-sheet-scroll
          className={`sheet-scroll pointer-events-auto max-h-[88vh] touch-pan-y overflow-y-auto overscroll-contain rounded-t-[24px] border-t border-r border-l border-[var(--border-strong)] bg-[var(--surface)] px-5 pt-2 pb-8 ${dragging ? "" : "sheet-in"}`}
          style={
            dragging
              ? { transform: `translateY(${dragY}px)`, animation: "none" }
              : undefined
          }
        >
          {/* Drag handle — swipe down here (or tap the backdrop) to dismiss */}
          <div
            className="cursor-grab touch-none px-2 pt-1.5 pb-2 active:cursor-grabbing"
            onPointerDown={onDragStart}
            onPointerMove={onDragMove}
            onPointerUp={onDragEnd}
            onPointerCancel={onDragEnd}
          >
            <span className="mx-auto block h-1.5 w-11 rounded-full bg-[var(--border-strong)]" aria-hidden />
          </div>
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-xl font-black">Choose your avatar</h2>
              <p className="mt-0.5 text-sm text-[var(--dim)]">
                It shows on your card, the standings, and in the duel room.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close avatar picker"
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--surface2)] text-[var(--dim)]"
              style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
            >
              <Icon name="x" size={15} />
            </button>
          </div>

          {/* Live preview */}
          <div className="purple-card mt-4 flex items-center gap-4 rounded-[var(--radius)] p-4">
            <AvatarFace avatarId={selAvatar} ring={ringHex(selRing)} size={76} />
            <div className="min-w-0">
              <p className="font-display text-lg leading-tight font-black">
                {avatarById(selAvatar).name}
              </p>
              <p className="mono mt-0.5 text-xs text-[var(--dim)]">
                {RING_COLORS.find((r) => r.id === selRing)?.label ?? "Lime"} ring
              </p>
              <p className="mt-1 text-xs text-[var(--dim)]">
                {selAvatar === currentAvatarId && selRing === currentRingId
                  ? "That's your current look."
                  : "Preview — tap Save to wear it."}
              </p>
            </div>
          </div>

          {/* Avatar grid */}
          <div className="mt-4 grid grid-cols-4 gap-2" role="group" aria-label="Avatars">
            {AVATARS.map((a) => {
              const selected = selAvatar === a.id;
              return (
                <button
                  key={`${a.id}-${selected}`}
                  type="button"
                  aria-pressed={selected}
                  aria-label={`Avatar: ${a.name}`}
                  onClick={() => setSelAvatar(a.id)}
                  className={`flex flex-col items-center gap-1 rounded-2xl px-1 py-2 ${selected ? "chip-pop" : ""}`}
                  style={
                    selected
                      ? { background: "var(--surface3)", boxShadow: "inset 0 0 0 2px var(--accent)" }
                      : { background: "var(--surface2)", boxShadow: "inset 0 0 0 1px var(--border)" }
                  }
                >
                  <AvatarFace avatarId={a.id} ring={ringHex(selRing)} size={46} />
                  <span className="max-w-full text-[10px] leading-tight font-bold break-words" style={{ color: selected ? "var(--text)" : "var(--dim)" }}>
                    {a.name}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Ring color */}
          <p className={`${labelCls} mt-4`}>Ring color</p>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Ring color">
            {RING_COLORS.map((r) => {
              const selected = selRing === r.id;
              return (
                <button
                  key={`${r.id}-${selected}`}
                  type="button"
                  aria-pressed={selected}
                  aria-label={`Ring color: ${r.label}`}
                  onClick={() => setSelRing(r.id)}
                  className={`flex items-center gap-2 rounded-full py-2 pr-3.5 pl-2 text-xs font-bold ${selected ? "chip-pop" : ""}`}
                  style={
                    selected
                      ? { background: "var(--surface3)", color: "var(--text)", boxShadow: `inset 0 0 0 2px ${r.hex}` }
                      : { background: "var(--surface2)", color: "var(--dim)", boxShadow: "inset 0 0 0 1px var(--border)" }
                  }
                >
                  <span className="h-4 w-4 rounded-full" style={{ background: r.hex }} aria-hidden />
                  {r.label}
                </button>
              );
            })}
          </div>

          {error ? (
            <p role="alert" className="mono mt-4 rounded-2xl border border-[var(--red)] px-3 py-2.5 text-[13px] text-[var(--red)]">
              {error}
            </p>
          ) : null}

          <button
            type="button"
            className="mt-5 w-full rounded-full bg-[var(--accent)] py-3.5 font-display text-base font-black tracking-wide text-[var(--accent-ink)] uppercase disabled:opacity-40"
            disabled={saveMut.isPending}
            onClick={() => saveMut.mutate({ avatarId: selAvatar, ringColor: selRing })}
          >
            {saveMut.isPending ? "Saving…" : "Save avatar"}
          </button>
          <button
            type="button"
            className="mt-2 w-full py-2 text-center text-sm font-bold text-[var(--dim)]"
            onClick={onClose}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------- cosmetics shop (Profile → Customize) ----------
// Display catalog for the shop sheet: premium avatar rings, player-
// card frames, and standings nameplates, bought with coins and kept
// forever. Ids, kinds, and prices mirror the server catalog
// (server/src/actions.ts COSMETIC_CATALOG) — the server charges from
// its own list, so the price shown here is the price that leaves the
// wallet. `equip` is the value the server stores when the item is
// worn. Purely cosmetic: nothing here touches a duel, trade, or stat.

type CosmeticKind = "ring" | "frame" | "nameplate";
interface ShopItem {
  id: string;
  kind: CosmeticKind;
  name: string;
  blurb: string;
  price: number;
  equip: string;
}

const SHOP_ITEMS: ShopItem[] = [
  { id: "ring-teal", kind: "ring", name: "Teal ring", blurb: "A teal ring around your avatar everywhere it shows.", price: 50, equip: "teal" },
  { id: "ring-frost", kind: "ring", name: "Frost ring", blurb: "An ice-white ring around your avatar everywhere it shows.", price: 60, equip: "frost" },
  { id: "ring-crimson", kind: "ring", name: "Crimson ring", blurb: "A bold red ring around your avatar everywhere it shows.", price: 75, equip: "crimson" },
  { id: "ring-ember", kind: "ring", name: "Ember ring", blurb: "A hot orange ring around your avatar everywhere it shows.", price: 100, equip: "ember" },
  { id: "frame-lime", kind: "frame", name: "Lime Surge frame", blurb: "Your player card edged in glowing lime.", price: 40, equip: "lime" },
  { id: "frame-violet", kind: "frame", name: "Violet Aura frame", blurb: "Your player card edged in glowing violet.", price: 60, equip: "violet" },
  { id: "frame-gold", kind: "frame", name: "Champion Gold frame", blurb: "Your player card edged in glowing champion gold.", price: 100, equip: "gold" },
  { id: "plate-violet", kind: "nameplate", name: "Violet nameplate", blurb: "Your name in violet on the standings rows.", price: 25, equip: "violet" },
  { id: "plate-gold", kind: "nameplate", name: "Gold nameplate", blurb: "Your name in gold on the standings rows.", price: 50, equip: "gold" },
  { id: "plate-glow", kind: "nameplate", name: "Lime Glow nameplate", blurb: "Your name in glowing lime on the standings rows.", price: 75, equip: "glow" },
];

// Player-card frame → the card's edge treatment. "default" is the
// teal glow the card has always worn; bought frames swap it.
function cardFrameClass(frame: string | undefined): string {
  switch (frame) {
    case "lime":
      return "glow-lime";
    case "violet":
      return "glow-violet";
    case "gold":
      return "gold-frame";
    default:
      return "glow-teal";
  }
}

// Standings nameplate → the style on your name in the rows.
function nameplateStyle(style: string | undefined): CSSProperties | undefined {
  switch (style) {
    case "gold":
      return { color: "var(--gold)" };
    case "violet":
      return { color: "#b7a6ff" };
    case "glow":
      return { color: "var(--accent)", textShadow: "0 0 10px rgba(198,241,53,0.55)" };
    default:
      return undefined;
  }
}

function CosmeticsSheet({
  name,
  avatarId,
  ringId,
  frame,
  nameplate,
  owned,
  levelGranted,
  levelUnlocks,
  balance,
  onClose,
  onChanged,
}: {
  name: string;
  avatarId: string;
  ringId: string;
  frame: string;
  nameplate: string;
  owned: string[];
  // Items that arrived as Trader Level unlocks (owned at price 0)
  // and the ladder rung each shop item unlocks at — so an earned
  // item reads as a level reward here, never as a purchase, and an
  // unowned one names the free way to earn it.
  levelGranted: string[];
  levelUnlocks: Record<string, { level: number; levelName: string }>;
  balance: number;
  onClose: () => void;
  onChanged: (message: string) => void;
}) {
  const [error, setError] = useState("");
  const ownedSet = new Set(owned);
  const levelGrantedSet = new Set(levelGranted);

  const buyMut = useMutation({
    mutationFn: (itemId: string) => api.buyCosmetic({ itemId }),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        onChanged(r.message);
      } else {
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e.message || "The purchase didn't go through — check your connection and try again."),
  });
  const equipMut = useMutation({
    mutationFn: (itemId: string) => api.equipCosmetic({ itemId }),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        onChanged(r.message);
      } else {
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e.message || "That didn't equip — check your connection and try again."),
  });
  const busy = buyMut.isPending || equipMut.isPending;

  const equippedOf = (item: ShopItem): boolean =>
    item.kind === "ring"
      ? ringId === item.equip
      : item.kind === "frame"
        ? frame === item.equip
        : nameplate === item.equip;

  const preview = (item: ShopItem) => {
    if (item.kind === "ring") {
      return <AvatarFace avatarId={avatarId} ring={ringHex(item.equip)} size={52} />;
    }
    if (item.kind === "frame") {
      return (
        <span
          className={`${cardFrameClass(item.equip)} grid h-[52px] w-[52px] shrink-0 place-items-center rounded-2xl bg-[var(--surface2)]`}
          aria-hidden
        >
          <AvatarFace avatarId={avatarId} ring={ringHex(ringId)} size={32} />
        </span>
      );
    }
    return (
      <span className="grid h-[52px] w-[52px] shrink-0 place-items-center rounded-2xl bg-[var(--surface2)] px-1" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }} aria-hidden>
        <span className="font-display max-w-full text-center text-[11px] leading-tight font-extrabold break-words" style={nameplateStyle(item.equip)}>
          {name}
        </span>
      </span>
    );
  };

  const itemRow = (item: ShopItem) => {
    const isOwned = ownedSet.has(item.id);
    const isEquipped = equippedOf(item);
    const afford = balance >= item.price;
    return (
      <div key={item.id} className="flex items-center gap-3 rounded-2xl bg-[var(--surface2)] p-3" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}>
        {preview(item)}
        <div className="min-w-0 flex-1">
          <p className="font-display text-[15px] leading-tight font-extrabold break-words">{item.name}</p>
          <p className="mt-0.5 text-xs leading-snug break-words text-[var(--dim)]">{item.blurb}</p>
          {isOwned && levelGrantedSet.has(item.id) ? (
            <p className="mono mt-1 text-[11px] font-semibold text-[var(--accent)]">
              Level reward — earned free{levelUnlocks[item.id] ? ` at Level ${levelUnlocks[item.id]!.level} · ${levelUnlocks[item.id]!.levelName}` : ""}
            </p>
          ) : !isOwned && levelUnlocks[item.id] ? (
            <p className="mono mt-1 text-[11px] font-semibold text-[var(--accent)]">
              Or earn it free at Level {levelUnlocks[item.id]!.level} · {levelUnlocks[item.id]!.levelName}
            </p>
          ) : null}
          {!isOwned && !afford ? (
            <p className="mono mt-1 text-[11px] font-semibold text-[var(--red)]">
              Need {item.price - balance} more coins
            </p>
          ) : null}
        </div>
        {isEquipped ? (
          <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent)] px-3 py-2 text-[11px] font-bold text-[var(--accent-ink)] uppercase">
            <Icon name="check" size={12} strokeWidth={2.6} /> Equipped
          </span>
        ) : isOwned ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => equipMut.mutate(item.id)}
            aria-label={`Equip the ${item.name}`}
            className="shrink-0 rounded-full border border-[var(--border-strong)] bg-[var(--surface3)] px-4 py-2 text-xs font-bold disabled:opacity-40"
          >
            Equip
          </button>
        ) : (
          <button
            type="button"
            disabled={busy || !afford}
            onClick={() => buyMut.mutate(item.id)}
            aria-label={`Buy the ${item.name} for ${item.price} coins`}
            className="mono flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--accent)] px-3.5 py-2 text-xs font-bold text-[var(--accent-ink)] disabled:opacity-40"
          >
            <Icon name="coin" size={13} />
            {item.price}
          </button>
        )}
      </div>
    );
  };

  // The free default look for frames / nameplates — always owned,
  // equips back to the look the game shipped with.
  const defaultRow = (kind: "frame" | "nameplate") => {
    const isEquipped = kind === "frame" ? frame === "default" : nameplate === "default";
    return (
      <div className="flex items-center gap-3 rounded-2xl bg-[var(--surface2)] p-3" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}>
        {kind === "frame" ? (
          <span className="glow-teal grid h-[52px] w-[52px] shrink-0 place-items-center rounded-2xl bg-[var(--surface2)]" aria-hidden>
            <AvatarFace avatarId={avatarId} ring={ringHex(ringId)} size={32} />
          </span>
        ) : (
          <span className="grid h-[52px] w-[52px] shrink-0 place-items-center rounded-2xl bg-[var(--surface2)] px-1" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }} aria-hidden>
            <span className="font-display max-w-full text-center text-[11px] leading-tight font-extrabold break-words">{name}</span>
          </span>
        )}
        <div className="min-w-0 flex-1">
          <p className="font-display text-[15px] leading-tight font-extrabold">
            {kind === "frame" ? "Default frame" : "Default nameplate"}
          </p>
          <p className="mt-0.5 text-xs leading-snug text-[var(--dim)]">
            {kind === "frame" ? "The teal glow your card started with." : "Your name in plain white on the standings rows."}
          </p>
        </div>
        {isEquipped ? (
          <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent)] px-3 py-2 text-[11px] font-bold text-[var(--accent-ink)] uppercase">
            <Icon name="check" size={12} strokeWidth={2.6} /> Equipped
          </span>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => equipMut.mutate(kind === "frame" ? "frame-default" : "plate-default")}
            aria-label={`Equip the default ${kind === "frame" ? "card frame" : "nameplate"}`}
            className="shrink-0 rounded-full border border-[var(--border-strong)] bg-[var(--surface3)] px-4 py-2 text-xs font-bold disabled:opacity-40"
          >
            Equip
          </button>
        )}
      </div>
    );
  };

  const sections: Array<{ kind: CosmeticKind; title: string }> = [
    { kind: "ring", title: "Ring colors" },
    { kind: "frame", title: "Player-card frames" },
    { kind: "nameplate", title: "Nameplates" },
  ];

  return (
    <BottomSheet
      label="Customize — cosmetics shop"
      title="Customize"
      subtitle="Rings, card frames, and nameplates — bought with coins or earned free at Trader Levels, kept forever."
      onClose={onClose}
    >
      <div className="mt-4 flex items-center justify-between rounded-2xl bg-[var(--surface2)] px-4 py-3" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}>
        <span className="text-sm font-semibold text-[var(--dim)]">Your free coins</span>
        <span className="mono flex items-center gap-1.5 font-display text-lg font-black">
          <Icon name="coin" size={16} className="text-[var(--gold)]" />
          {balance.toLocaleString()}
        </span>
      </div>

      {sections.map((s) => (
        <div key={s.kind}>
          <p className={`${labelCls} mt-5`}>{s.title}</p>
          <div className="space-y-2">
            {s.kind !== "ring" ? defaultRow(s.kind) : null}
            {SHOP_ITEMS.filter((i) => i.kind === s.kind).map(itemRow)}
          </div>
        </div>
      ))}

      {error ? (
        <p role="alert" className="mono mt-4 rounded-2xl border border-[var(--red)] px-3 py-2.5 text-[13px] text-[var(--red)]">
          {error}
        </p>
      ) : null}

      <p className="mono mt-5 text-[11px] leading-relaxed text-[var(--dim)]">
        Purely cosmetic — nothing in this shop changes a duel, a trade, or a stat. Every
        coin purchase is charged through your wallet ledger, like every other coin move;
        level rewards are granted free by your XP and never touch your wallet. Equipping
        is free forever. The five standard ring colors stay free in the avatar picker.
      </p>
    </BottomSheet>
  );
}

// ---------- Trader Levels sheet (Profile — tap the progress ring) ----------
// Everything here renders the server's getTraderLevel response
// verbatim: the exact XP, the per-source counts and amounts, the
// fixed ladder with its thresholds, and what the next level unlocks.
// XP is derived from the stored record — trades, duel wins, quest
// claims, quiz rounds, streak days — so this sheet can only ever
// show what the record proves. Unlocks are cosmetics from the shop
// catalog, granted free at the level (never coins, never power).

function LevelsSheet({
  info,
  name,
  avatarId,
  ring,
  owned,
  onClose,
  onOpenShop,
}: {
  info: TraderLevel;
  name: string;
  avatarId: string;
  ring: string;
  owned: string[];
  onClose: () => void;
  onOpenShop: () => void;
}) {
  const ownedSet = new Set(owned);
  const nextRung = info.ladder.find((r) => r.level === info.next_level) ?? null;
  return (
    <BottomSheet
      label="Trader Levels"
      title="Trader Levels"
      subtitle="Earned from real play only — trades, duel wins, quests, quiz reads, and streak days."
      onClose={onClose}
    >
      {/* You, now: ring + exact XP + the next unlock */}
      <div className="purple-card mt-4 flex items-center gap-4 rounded-[var(--radius)] p-4">
        <LevelRing progress={info.progress} size={88}>
          <AvatarFace avatarId={avatarId} ring={ring} size={76} />
        </LevelRing>
        <div className="min-w-0 flex-1">
          <p className="mono text-[11px] font-bold tracking-[0.16em] text-[var(--gold)] uppercase">
            Level {info.level} of {info.ladder.length}
          </p>
          <p className="font-display mt-0.5 text-xl leading-tight font-black">
            {info.level_name}
          </p>
          <p className="mono mt-1 text-xs font-semibold text-[#d8cff7]">
            {info.xp.toLocaleString()} XP total
            {info.next_threshold != null
              ? ` · ${info.xp_into_level}/${info.xp_span} toward ${info.next_level_name}`
              : " · top of the ladder"}
          </p>
          {nextRung?.unlock_item_name ? (
            <p className="mt-1.5 text-xs leading-snug break-words text-[#d8cff7]">
              Next unlock: <span className="font-bold text-white">{nextRung.unlock_item_name}</span>
              {" "}at Level {nextRung.level} · {nextRung.name} — free, no coins.
            </p>
          ) : null}
        </div>
      </div>

      {/* Where the XP came from — the documented amounts, counted
          from the record by the server. */}
      <p className={`${labelCls} mt-5`}>How XP is earned</p>
      <div className="overflow-hidden rounded-2xl" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}>
        {info.sources.map((s, i) => (
          <div
            key={s.key}
            className={`flex items-center gap-3 bg-[var(--surface2)] px-3.5 py-2.5 ${i > 0 ? "border-t border-[var(--border)]" : ""}`}
          >
            <div className="min-w-0 flex-1">
              <p className="font-display text-sm leading-tight font-bold break-words">{s.label}</p>
              <p className="mono mt-0.5 text-[11px] font-semibold text-[var(--dim)]">
                +{s.each} XP each · {s.count.toLocaleString()} on your record
              </p>
            </div>
            <span className="mono shrink-0 text-sm font-bold text-[var(--accent)]">
              {s.xp.toLocaleString()} XP
            </span>
          </div>
        ))}
        <div className="flex items-center gap-3 border-t border-[var(--border)] bg-[var(--surface3)] px-3.5 py-2.5">
          <p className="font-display min-w-0 flex-1 text-sm font-bold">Total XP</p>
          <span className="mono shrink-0 text-sm font-black">{info.xp.toLocaleString()} XP</span>
        </div>
      </div>
      <p className="mono mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
        Counted by the server from your stored record — every trade row, every duel win,
        every claimed quest, every Pattern Hunter round you aced, and every counted streak
        day (a day with a trade or a duel, or a day a freeze covered). Nothing you tap can
        add XP by itself.
      </p>

      {/* The fixed ladder, Rookie → Legend */}
      <p className={`${labelCls} mt-5`}>The ladder</p>
      <div className="space-y-2">
        {info.ladder.map((r) => {
          const isCurrent = r.level === info.level;
          const unlockOwned = r.unlock_item_id != null && ownedSet.has(r.unlock_item_id);
          return (
            <div
              key={r.level}
              className="flex items-center gap-3 rounded-2xl bg-[var(--surface2)] p-3"
              style={{
                boxShadow: isCurrent
                  ? "inset 0 0 0 1px var(--accent), 0 0 18px rgba(198,241,53,0.12)"
                  : "inset 0 0 0 1px var(--border)",
                opacity: r.reached || isCurrent ? 1 : 0.75,
              }}
            >
              <span
                className="mono grid h-10 w-10 shrink-0 place-items-center rounded-full text-sm font-black"
                style={{
                  background: r.reached ? "var(--accent)" : "var(--surface3)",
                  color: r.reached ? "var(--accent-ink)" : "var(--dim)",
                }}
                aria-hidden
              >
                {r.level}
              </span>
              <div className="min-w-0 flex-1">
                <p className="font-display text-[15px] leading-tight font-extrabold break-words">
                  {r.name}
                  {isCurrent ? (
                    <span className="mono ml-2 rounded-full bg-[var(--accent)] px-1.5 py-0.5 align-middle text-[9px] font-bold text-[var(--accent-ink)] uppercase">you</span>
                  ) : null}
                </p>
                <p className="mono mt-0.5 text-[11px] font-semibold text-[var(--dim)]">
                  {r.threshold.toLocaleString()} XP
                  {r.unlock_item_name
                    ? ` · unlocks ${r.unlock_item_name}`
                    : " · where every trader starts"}
                </p>
              </div>
              {r.unlock_item_name ? (
                unlockOwned ? (
                  <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent)] px-2.5 py-1.5 text-[10px] font-bold text-[var(--accent-ink)] uppercase">
                    <Icon name="check" size={11} strokeWidth={2.6} /> Yours
                  </span>
                ) : r.reached ? (
                  <span className="mono shrink-0 rounded-full bg-[var(--surface3)] px-2.5 py-1.5 text-[10px] font-bold text-[var(--dim)] uppercase">
                    Unlocked
                  </span>
                ) : (
                  <span className="mono flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface3)] px-2.5 py-1.5 text-[10px] font-bold text-[var(--dim)] uppercase">
                    <Icon name="lock" size={11} /> Locked
                  </span>
                )
              ) : null}
            </div>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onOpenShop}
        className="mt-5 w-full rounded-full bg-[var(--surface3)] py-3.5 font-display text-sm font-black tracking-wide uppercase"
        style={{ boxShadow: "inset 0 0 0 1px var(--border-strong)" }}
        aria-label="Open Customize — equip your unlocked cosmetics"
      >
        Equip your unlocks in Customize
      </button>
      <p className="mono mt-4 text-[11px] leading-relaxed text-[var(--dim)]">
        Levels grant cosmetics only — a ring, a card frame, a nameplate — never coins and
        never duel or trade power. An unlock is yours the moment your XP reaches its level:
        it appears in Customize as owned, equips free, and shows everywhere your avatar does.
      </p>
      <p className="mono mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
        {name} · Season 1 ladder — fixed thresholds, the same for every trader.
      </p>
    </BottomSheet>
  );
}

// ---------- the collectible player card ----------

function PlayerCard({
  name,
  avatarId,
  ring,
  frame,
  mmr,
  balance,
  wins,
  losses,
  trades,
  xpInfo,
  tier,
  totalWon,
  badges,
  onChallenge,
  onAvatarTap,
  onOpenLevels,
  onOpenCard,
  onBadgeTap,
}: {
  name: string;
  avatarId: string;
  ring: string;
  frame: string;
  mmr: number;
  balance: number;
  wins: number;
  losses: number;
  trades: number;
  xpInfo: TraderLevel | null;
  tier: string;
  totalWon: number;
  badges: Badge[];
  onChallenge: () => void;
  onAvatarTap: () => void;
  onOpenLevels: () => void;
  onOpenCard: () => void;
  onBadgeTap: (b: Badge) => void;
}) {
  const completed = wins + losses;
  const wr = completed > 0 ? Math.round((wins / completed) * 100) : null;
  return (
    <section>
      <div
        className={`${cardFrameClass(frame)} elev-pop cursor-pointer overflow-hidden rounded-[var(--radius)] bg-[var(--surface)]`}
        role="button"
        tabIndex={0}
        aria-label={`Your player card — ${name}, ${tier} tier${xpInfo ? `, Trader Level ${xpInfo.level} ${xpInfo.level_name}` : ""}. Opens your full player card.`}
        onClick={onOpenCard}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            onOpenCard();
          }
        }}
      >
        <div className="relative px-5 pt-6 pb-5">
          <div className="flex items-center justify-between">
            <span className="mono rounded-full bg-[var(--surface2)] px-3 py-1 text-[10px] font-bold tracking-[0.18em] uppercase">
              Season 1 · Player card
            </span>
            <span className="mono rounded-full bg-[var(--surface2)] px-3 py-1 text-[10px] font-bold tracking-[0.18em] text-[var(--gold)] uppercase">
              {tier} tier
            </span>
          </div>
          <div className="relative mx-auto mt-5 w-fit">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenLevels();
              }}
              className="block rounded-full"
              aria-label={
                xpInfo
                  ? `Trader Level ${xpInfo.level} ${xpInfo.level_name} — ${xpInfo.xp.toLocaleString()} XP${xpInfo.next_level_name && xpInfo.next_threshold != null ? `, ${xpInfo.next_threshold - xpInfo.xp} XP to ${xpInfo.next_level_name}` : ", top of the ladder"}. Opens your Trader Levels.`
                  : "Trader Levels — loading your XP. Opens your Trader Levels."
              }
            >
              <LevelRing progress={xpInfo?.progress ?? 0} size={120}>
                <AvatarFace avatarId={avatarId} ring={ring} size={104} />
              </LevelRing>
            </button>
            {xpInfo ? (
              <span className="mono absolute -right-2 -bottom-1 grid h-8 w-8 place-items-center rounded-full bg-[var(--accent)] text-[13px] font-black text-[var(--accent-ink)]" style={{ boxShadow: "0 0 14px rgba(198,241,53,0.5)" }} aria-label={`Trader Level ${xpInfo.level}`}>
                {xpInfo.level}
              </span>
            ) : null}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onAvatarTap();
              }}
              className="mono absolute -bottom-1 -left-2 rounded-full bg-[var(--surface3)] px-2 py-1 text-[9px] font-bold tracking-widest text-[var(--dim)] uppercase"
              style={{ boxShadow: "inset 0 0 0 1px var(--border-strong)" }}
              aria-label={`Change avatar — currently ${avatarById(avatarId).name}. Opens the avatar picker.`}
            >
              Edit
            </button>
          </div>
          <p className="font-display mt-3 text-center text-[30px] leading-none font-black">
            {name}
          </p>
          <p className="mt-1.5 text-center text-sm font-semibold text-[var(--accent)]">
            {xpInfo
              ? `${xpInfo.level_name} · Trader Level ${xpInfo.level}`
              : `${tier} tier`}
          </p>
          <p className="mono mt-1 text-center text-[11px] text-[var(--dim)]">
            MMR {mmr} · {trades} trades on record · {balance.toLocaleString()} coins
          </p>
          {xpInfo ? (
            <div className="mx-auto mt-3 max-w-[280px]">
              <div className="flex justify-between text-[11px] font-semibold text-[var(--dim)]">
                <span>
                  {xpInfo.next_level_name
                    ? `XP to ${xpInfo.next_level_name}`
                    : "Legend — top of the ladder"}
                </span>
                <span className="mono">
                  {xpInfo.xp_span != null
                    ? `${xpInfo.xp_into_level}/${xpInfo.xp_span} XP`
                    : `${xpInfo.xp.toLocaleString()} XP`}
                </span>
              </div>
              <div className="mt-1 h-2.5 overflow-hidden rounded-full bg-[var(--surface2)]">
                <div
                  className="bar-anim h-full rounded-full bg-[var(--accent)]"
                  style={{ width: `${Math.max(xpInfo.progress * 100, xpInfo.xp > 0 ? 4 : 0)}%` }}
                />
              </div>
            </div>
          ) : null}
          <div className="mt-5 grid grid-cols-3 gap-2 text-center">
            <div className="rounded-2xl bg-[var(--surface2)] px-2 py-3">
              <p className="mono font-display text-xl leading-none font-black">{wins} – {losses}</p>
              <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Duel Record</p>
            </div>
            <div className="rounded-2xl bg-[var(--surface2)] px-2 py-3">
              <p className="mono font-display text-xl leading-none font-black">{wr != null ? `${wr}%` : "—"}</p>
              <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Win Rate</p>
            </div>
            <div className="rounded-2xl bg-[var(--surface2)] px-2 py-3">
              <p className="mono font-display text-xl leading-none font-black text-[var(--gold)]">{totalWon.toLocaleString()}</p>
              <p className="mt-1.5 text-[10px] font-bold tracking-widest text-[var(--dim)] uppercase">Total Won</p>
            </div>
          </div>
          <p className="mono mt-2 text-center text-[11px] text-[var(--dim)]">
            {completed === 0
              ? "No finished duels yet — record, win rate, and total won start with your first result. (1 void duel on file, fully refunded.)"
              : "From your finished duels only — voids never count."}
          </p>
          {/* Hex badges — tap one for its detail sheet */}
          <div className="mt-4 flex flex-wrap justify-center gap-2.5" role="list" aria-label="Badges">
            {badges.map((b) => (
              <button
                key={b.name}
                type="button"
                role="listitem"
                className="flex w-[68px] flex-col items-center"
                aria-label={`${b.earned ? `Badge earned: ${b.name}` : `Badge locked: ${b.name} — ${b.req}`}. Opens the badge details.`}
                onClick={(e) => {
                  e.stopPropagation();
                  onBadgeTap(b);
                }}
              >
                <span
                  className="hex-badge grid h-12 w-12 place-items-center"
                  style={{
                    background: b.earned ? "linear-gradient(150deg,#d9ff5c,#8fbf14)" : "var(--surface3)",
                    color: b.earned ? "#0a0f00" : "var(--faint)",
                  }}
                >
                  <Icon name={b.earned ? "medal" : "lock"} size={20} />
                </span>
                <p className="mt-1.5 text-center text-[10px] leading-tight font-bold break-words">{b.name}</p>
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onChallenge();
            }}
            className="mt-5 w-full rounded-full py-4 font-display text-base font-black tracking-wide uppercase"
            style={{ background: "var(--teal)", color: "#03211c", boxShadow: "0 0 26px rgba(0,229,199,0.35)" }}
            aria-label="Challenge a rival — go to the Battle tab"
          >
            Challenge Me
          </button>
        </div>
      </div>
    </section>
  );
}

