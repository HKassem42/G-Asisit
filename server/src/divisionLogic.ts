// Pure Weekly Division Ladder rules. Deterministic and side-effect
// free so the week table, zones, and week-end move can be
// proof-tested directly; server/src/actions.ts owns storage, the
// Detroit clock, and applying a judged week's move exactly once.
//
// The rules, in one place:
// - League week: Monday 12:00 AM – Sunday 11:59 PM Detroit. A duel
//   belongs to the week of its Detroit completion day.
// - Divisions: Bronze -> Silver -> Gold -> Sapphire -> Ruby ->
//   Diamond. The player starts in Bronze and moves at most one
//   division per judged week.
// - Weekly points: the sum of a player's BEST 5 finished-duel scores
//   that week (the final score stamped on each finished duel). The
//   cap stops farming: a 6th finished duel only counts if its score
//   beats one of the five already counting. A finished duel with no
//   stored score counts as finished but adds no points.
// - The table is the player plus the six labeled BOT house rivals.
//   A bot's points come ONLY from its real finished duels against
//   the player that week — bots never play each other, so no
//   bot-vs-bot duel or score exists or is invented. A bot the
//   player did not face sits on 0. A finished duel against a
//   non-league opponent counts in the player's row and creates no
//   row of its own.
// - Zones are drawn on the table: green promotion zone = top 2,
//   red demotion zone = bottom 2 (ranks 6–7 of 7). Bots are house
//   rivals and never take a promotion/demotion slot — only the
//   player's division can move, and only when the player finished
//   at least 3 duels that week. A quiet week (under 3) holds the
//   division: no punishment for absence. Bronze cannot demote and
//   Diamond cannot promote; those weeks hold at the floor/ceiling.
// - Live/open and void duels never count.

export const DIVISIONS = [
  "Bronze",
  "Silver",
  "Gold",
  "Sapphire",
  "Ruby",
  "Diamond",
] as const;

export type DivisionName = (typeof DIVISIONS)[number];

export const DIVISION_BEST_N = 5;
export const DIVISION_MIN_DUELS = 3;
export const DIVISION_PROMOTION_RANKS = 2;
export const DIVISION_DEMOTION_RANKS = 2;

export function isDivisionName(v: string): v is DivisionName {
  return (DIVISIONS as readonly string[]).includes(v);
}

export function divisionIndex(name: string): number {
  const i = DIVISIONS.indexOf(name as DivisionName);
  return i >= 0 ? i : 0;
}

// Calendar arithmetic on Detroit day keys (YYYY-MM-DD). Keys are
// plain calendar dates, so UTC date math on the key itself is exact
// and day-key string comparison is chronological comparison.
export function addDaysKey(key: string, delta: number): string {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

// The Monday of the league week containing a Detroit day key.
export function leagueWeekKey(dayKey: string): string {
  const dow = new Date(`${dayKey}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDaysKey(dayKey, -((dow + 6) % 7));
}

export type DivisionDuel = {
  opponent: string;
  status: string; // completed | void | open | active
  winner: string | null; // "you" | "opponent" | null
  yourScore: number | null;
  oppScore: number | null;
  completedDayKey: string | null; // Detroit day key of completion
};

export type DivisionRow = {
  rank: number;
  name: string;
  you: boolean;
  bot: boolean;
  points: number;
  finished: number;
  wins: number;
  losses: number;
  // The scores actually counting toward points, best first (at most
  // DIVISION_BEST_N) — printed in the sheet so the total can be
  // hand-recomputed from the finished-duel record.
  countedScores: number[];
  // Finished-duel scores that did NOT count (past the best-5 cap, or
  // no score stored), best first. A null entry is a finished duel
  // with no stored score.
  uncountedScores: Array<number | null>;
  bestScore: number | null;
  zone: "promotion" | "demotion" | "none";
};

export type DivisionTable = {
  weekKey: string;
  rows: DivisionRow[];
  yourRank: number;
  yourPoints: number;
  yourFinished: number;
  // Finished duels that week against opponents who are not one of
  // the six league bots: they count in the player's row only.
  nonLeagueFinished: number;
  nonLeagueNames: string[];
};

const round1 = (n: number) => Math.round(n * 10) / 10;

// One league week's table from the stored duel record. `botNames`
// is the six house rivals in their published order; `handle` is the
// player's display name for their row.
export function divisionTable(
  duels: DivisionDuel[],
  botNames: string[],
  handle: string,
  weekKey: string,
): DivisionTable {
  const weekEndKey = addDaysKey(weekKey, 6); // Sunday
  const finished = duels.filter(
    (d) =>
      d.status === "completed" &&
      d.winner != null &&
      d.completedDayKey != null &&
      d.completedDayKey >= weekKey &&
      d.completedDayKey <= weekEndKey,
  );
  const leagueNames = new Set(botNames.map((n) => n.trim().toLowerCase()));
  const nonLeague = finished.filter(
    (d) => !leagueNames.has(d.opponent.trim().toLowerCase()),
  );

  const buildRow = (name: string, you: boolean): DivisionRow => {
    const mine = you
      ? finished
      : finished.filter(
          (d) => d.opponent.trim().toLowerCase() === name.trim().toLowerCase(),
        );
    const won = (d: DivisionDuel) =>
      you ? d.winner === "you" : d.winner === "opponent";
    const scores = mine.map((d) => (you ? d.yourScore : d.oppScore));
    const stored = scores
      .filter((s): s is number => s != null)
      .sort((a, b) => b - a);
    const counted = stored.slice(0, DIVISION_BEST_N);
    const uncounted: Array<number | null> = [
      ...stored.slice(DIVISION_BEST_N),
      ...scores.filter((s) => s == null),
    ];
    const wins = mine.filter(won).length;
    return {
      rank: 0, // stamped after the sort
      name,
      you,
      bot: !you,
      points: round1(counted.reduce((a, b) => a + b, 0)),
      finished: mine.length,
      wins,
      losses: mine.length - wins,
      countedScores: counted,
      uncountedScores: uncounted,
      bestScore: stored[0] ?? null,
      zone: "none",
    };
  };

  const rows = [
    ...botNames.map((n) => buildRow(n, false)),
    buildRow(handle, true),
  ];
  // Most weekly points first. A points tie breaks on the best single
  // counting score, then finished duels; a dead tie after that goes
  // to the player over a house rival (bots never take the player's
  // slot), then name — printed in the sheet so a tied table can
  // still be checked by eye. This also keeps a fresh all-zero week
  // from parking the player in the red zone on alphabet alone.
  rows.sort(
    (a, b) =>
      b.points - a.points ||
      (b.bestScore ?? -Infinity) - (a.bestScore ?? -Infinity) ||
      b.finished - a.finished ||
      Number(b.you) - Number(a.you) ||
      a.name.localeCompare(b.name),
  );
  rows.forEach((r, i) => {
    r.rank = i + 1;
    r.zone =
      i < DIVISION_PROMOTION_RANKS
        ? "promotion"
        : i >= rows.length - DIVISION_DEMOTION_RANKS
          ? "demotion"
          : "none";
  });
  const you = rows.find((r) => r.you);
  return {
    weekKey,
    rows,
    yourRank: you?.rank ?? rows.length,
    yourPoints: you?.points ?? 0,
    yourFinished: you?.finished ?? 0,
    nonLeagueFinished: nonLeague.length,
    nonLeagueNames: [...new Set(nonLeague.map((d) => d.opponent))],
  };
}

export type DivisionOutcome = "promoted" | "demoted" | "held";

export type DivisionDecision = {
  outcome: DivisionOutcome;
  fromDivision: DivisionName;
  toDivision: DivisionName;
  rank: number;
  points: number;
  finished: number;
  reason: string;
};

// The week-end move for one judged week (also used, labeled as a
// projection, for the week still running). Exactly one division of
// movement at most, and only the player's.
export function divisionDecision(
  table: DivisionTable,
  currentDivision: string,
): DivisionDecision {
  const from = DIVISIONS[divisionIndex(currentDivision)] ?? "Bronze";
  const idx = divisionIndex(from);
  const base = {
    fromDivision: from,
    rank: table.yourRank,
    points: table.yourPoints,
    finished: table.yourFinished,
  };
  if (table.yourFinished < DIVISION_MIN_DUELS) {
    return {
      ...base,
      outcome: "held",
      toDivision: from,
      reason: `Quiet week — ${table.yourFinished} finished duel${table.yourFinished === 1 ? "" : "s"} (a move needs ${DIVISION_MIN_DUELS}), so ${from} holds. No punishment for absence.`,
    };
  }
  if (table.yourRank <= DIVISION_PROMOTION_RANKS) {
    const next = DIVISIONS[idx + 1];
    if (!next) {
      return {
        ...base,
        outcome: "held",
        toDivision: from,
        reason: `Finished #${table.yourRank} in the promotion zone, but Diamond is the top of the ladder — Diamond holds.`,
      };
    }
    return {
      ...base,
      outcome: "promoted",
      toDivision: next,
      reason: `Finished #${table.yourRank} of ${table.rows.length} in the promotion zone with ${table.yourFinished} finished duels — up one division, ${from} to ${next}.`,
    };
  }
  if (table.yourRank > table.rows.length - DIVISION_DEMOTION_RANKS) {
    const prev = DIVISIONS[idx - 1];
    if (!prev) {
      return {
        ...base,
        outcome: "held",
        toDivision: from,
        reason: `Finished #${table.yourRank} in the demotion zone, but Bronze is the floor of the ladder — Bronze holds.`,
      };
    }
    return {
      ...base,
      outcome: "demoted",
      toDivision: prev,
      reason: `Finished #${table.yourRank} of ${table.rows.length} in the demotion zone with ${table.yourFinished} finished duels — down one division, ${from} to ${prev}.`,
    };
  }
  return {
    ...base,
    outcome: "held",
    toDivision: from,
    reason: `Finished #${table.yourRank} of ${table.rows.length}, outside both zones — ${from} holds.`,
  };
}
