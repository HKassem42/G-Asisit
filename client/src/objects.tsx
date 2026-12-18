// Rendered 3D object set (Stage 3, A2; Massive Upgrade Phase 2
// adds the championship belt and the coin-set Richest Crown) —
// the game's physical objects, drawn as rich layered SVG so they
// stay crisp at 3x: the gold coin, the three stake stacks, the
// crown, the trophy, the lock, the belt, and the richest crown.
// One consistent set: one light from the top-left,
// one camera ~20 degrees above, a soft contact shadow under every
// object, no candy gloss and no heavy bevels. Gold stays reserved
// for money, winnings, and rank; the lock is brushed steel so a
// locked state never reads as a prize.
//
// Every instance mints its own gradient ids (useId) — dozens of
// coins can share a screen (flights, stacks, shelves) and an id
// collision would paint them all with the first coin's gradients.

import { useId } from "react";

function useGradId(prefix: string): string {
  return `${prefix}-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
}

// ---------- the gold coin ----------
// Face lit from the top-left, a darker thickness crescent showing
// at the lower-right edge (the camera sits above the coin, so the
// rim reads as depth), an embossed coin mark, and a contact
// shadow grounding it. This is THE coin — wallet pill, bankroll
// hero, pots, shop prices, and every flight render this object.
export function Coin3D({
  size = 18,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const face = useGradId("coinFace");
  const field = useGradId("coinField");
  const glyph =
    "M27.2 18.4c-.8-1.3-2.2-2-4.1-2-2.4 0-4.1 1.2-4.1 3 0 4.2 8.4 2.2 8.4 5.3 0 1.5-1.6 2.4-3.7 2.4-2.1 0-3.8-.8-4.6-2.2M23.4 14.2v18.4";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      className={className}
      aria-hidden
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        <radialGradient id={face} cx="32%" cy="28%" r="88%">
          <stop offset="0%" stopColor="#ffedb0" />
          <stop offset="38%" stopColor="#ffd34d" />
          <stop offset="64%" stopColor="#ffc93c" />
          <stop offset="100%" stopColor="#e09a00" />
        </radialGradient>
        <radialGradient id={field} cx="34%" cy="30%" r="85%">
          <stop offset="0%" stopColor="#ffdf7e" />
          <stop offset="58%" stopColor="#f5b81e" />
          <stop offset="100%" stopColor="#dd9600" />
        </radialGradient>
      </defs>
      {/* contact shadow */}
      <ellipse cx="24" cy="44.2" rx="14" ry="2.6" fill="#000000" opacity="0.38" />
      {/* thickness: the rim's side wall, offset down-right */}
      <circle cx="25.3" cy="25.3" r="18.6" fill="#8a5a00" />
      <circle
        cx="25.3"
        cy="25.3"
        r="18.6"
        fill="none"
        stroke="#6e4700"
        strokeWidth="1.5"
        strokeDasharray="2.1 2.3"
        opacity="0.85"
      />
      {/* face */}
      <circle cx="23.4" cy="23.4" r="18.6" fill={`url(#${face})`} />
      <circle cx="23.4" cy="23.4" r="18.6" fill="none" stroke="#a8740c" strokeWidth="0.9" />
      {/* rim groove + its top-left light */}
      <circle cx="23.4" cy="23.4" r="16.1" fill="none" stroke="#b97e10" strokeWidth="1" opacity="0.55" />
      <path
        d="M10.6 15.4a16.1 16.1 0 0 1 9.6-7.2"
        fill="none"
        stroke="#fff3c4"
        strokeWidth="1.7"
        strokeLinecap="round"
        opacity="0.9"
      />
      {/* inner field */}
      <circle cx="23.4" cy="23.4" r="13.7" fill={`url(#${field})`} stroke="#c98a00" strokeWidth="0.8" />
      {/* embossed mark: light copy up-left, dark copy on top */}
      <path
        d={glyph}
        transform="translate(-0.8 -0.8)"
        fill="none"
        stroke="#fff3c4"
        strokeWidth="2.3"
        strokeLinecap="round"
        opacity="0.55"
      />
      <path
        d={glyph}
        fill="none"
        stroke="#8a6100"
        strokeWidth="2.3"
        strokeLinecap="round"
      />
      {/* specular kiss from the top-left light */}
      <ellipse
        cx="15.8"
        cy="13.6"
        rx="7"
        ry="3.8"
        transform="rotate(-32 15.8 13.6)"
        fill="#ffffff"
        opacity="0.26"
      />
    </svg>
  );
}

// ---------- stake stacks ----------
// Practice 50 / Mid 100 / High Roller 250 as physical stacks of
// coin discs seen from ~20 degrees above: ellipse faces, side
// walls catching the top-left light, the tier's trim ring
// (bronze / silver / gold) inlaid on the top face, and a contact
// shadow. Taller stack = bigger stake, readable at a glance.
const STACK_DISCS: Record<number, number> = { 50: 2, 100: 4, 250: 6 };
const STACK_TRIM: Record<number, string> = {
  50: "#cd7f32",
  100: "#c0c8d4",
  250: "#ffc93c",
};

export function CoinStack3D({
  wager,
  size = 20,
}: {
  wager: number;
  size?: number;
}) {
  const face = useGradId("stackFace");
  const wall = useGradId("stackWall");
  const discs = STACK_DISCS[wager] ?? 2;
  const trim = STACK_TRIM[wager] ?? "#e0a800";
  const rx = 19;
  const ry = 6.2;
  const step = 4.6;
  const bottomCy = 33;
  const width = Math.round(size * 1.12);
  const height = Math.round(size * 0.98);
  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 48 42"
      aria-hidden
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        <radialGradient id={face} cx="34%" cy="30%" r="88%">
          <stop offset="0%" stopColor="#ffedb0" />
          <stop offset="45%" stopColor="#ffd34d" />
          <stop offset="100%" stopColor="#e09a00" />
        </radialGradient>
        <linearGradient id={wall} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#a8740c" />
          <stop offset="28%" stopColor="#e8a200" />
          <stop offset="68%" stopColor="#b97e10" />
          <stop offset="100%" stopColor="#7a4e00" />
        </linearGradient>
      </defs>
      <ellipse cx="24" cy="39.6" rx="17" ry="2.8" fill="#000000" opacity="0.4" />
      {Array.from({ length: discs }).map((_, i) => {
        const cy = bottomCy - i * step;
        const isTop = i === discs - 1;
        return (
          <g key={i}>
            {/* side wall of this disc */}
            <path
              d={`M${24 - rx} ${cy} L${24 - rx} ${cy + step} A${rx} ${ry} 0 0 0 ${24 + rx} ${cy + step} L${24 + rx} ${cy} A${rx} ${ry} 0 0 1 ${24 - rx} ${cy} Z`}
              fill={`url(#${wall})`}
            />
            {/* face */}
            <ellipse
              cx="24"
              cy={cy}
              rx={rx}
              ry={ry}
              fill={`url(#${face})`}
              stroke="#a8740c"
              strokeWidth="0.8"
            />
            {isTop ? (
              <>
                {/* tier trim ring inlaid on the top face */}
                <ellipse
                  cx="24"
                  cy={cy}
                  rx="15.4"
                  ry="4.7"
                  fill="none"
                  stroke={trim}
                  strokeWidth="1.7"
                />
                <ellipse
                  cx="24"
                  cy={cy}
                  rx="11.6"
                  ry="3.3"
                  fill="none"
                  stroke="#b97e10"
                  strokeWidth="0.8"
                  opacity="0.6"
                />
                {/* coin mark, foreshortened by the camera angle */}
                <path
                  d={`M27 ${cy - 1.9}c-.6-.8-1.7-1.2-3-1.2-1.8 0-3 .7-3 1.8 0 2.5 6.1 1.3 6.1 3.2 0 .9-1.1 1.5-2.7 1.5-1.5 0-2.7-.5-3.3-1.3M24 ${cy - 3.4}v6.8`}
                  fill="none"
                  stroke="#8a6100"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
                <ellipse
                  cx="15.5"
                  cy={cy - 2.6}
                  rx="6"
                  ry="1.9"
                  transform={`rotate(-14 15.5 ${cy - 2.6})`}
                  fill="#ffffff"
                  opacity="0.3"
                />
              </>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

// ---------- the crown ----------
// Leader's crown: three points with orb tips, faceted faces (lit
// left, shaded right), a gem-set band, contact shadow. Worn by
// whoever leads — duel score header, podium champion.
export function Crown3D({ size = 24 }: { size?: number }) {
  const body = useGradId("crownBody");
  const band = useGradId("crownBand");
  const orb = useGradId("crownOrb");
  const height = Math.round((size * 44) / 56);
  return (
    <svg
      width={size}
      height={height}
      viewBox="0 0 56 44"
      aria-hidden
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        <linearGradient id={body} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ffe98a" />
          <stop offset="52%" stopColor="#ffc93c" />
          <stop offset="100%" stopColor="#e09a00" />
        </linearGradient>
        <linearGradient id={band} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffd34d" />
          <stop offset="100%" stopColor="#c98a00" />
        </linearGradient>
        <radialGradient id={orb} cx="34%" cy="30%" r="85%">
          <stop offset="0%" stopColor="#fff3c4" />
          <stop offset="55%" stopColor="#ffd34d" />
          <stop offset="100%" stopColor="#d99a16" />
        </radialGradient>
      </defs>
      <ellipse cx="28" cy="41.4" rx="18" ry="2.7" fill="#000000" opacity="0.4" />
      {/* faceted body: lit left facet, gradient centre, shaded right */}
      <path d="M6 34 L9 12 L19 22 L20 34 Z" fill="#ffd34d" />
      <path d="M19 22 L28 7 L37 22 L36 34 L20 34 Z" fill={`url(#${body})`} />
      <path d="M37 22 L47 12 L50 34 L36 34 Z" fill="#e09a00" />
      <path
        d="M6 34 L9 12 L19 22 L28 7 L37 22 L47 12 L50 34"
        fill="none"
        stroke="#8a6100"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      {/* specular streak down the centre facet */}
      <path
        d="M24.5 13 L27 24"
        stroke="#ffffff"
        strokeWidth="2.2"
        strokeLinecap="round"
        opacity="0.32"
      />
      {/* orb tips */}
      {[
        [9, 10.6],
        [28, 5.8],
        [47, 10.6],
      ].map(([cx, cy]) => (
        <g key={cx}>
          <circle cx={cx} cy={cy} r="3.3" fill={`url(#${orb})`} stroke="#a8740c" strokeWidth="0.8" />
          <circle cx={(cx ?? 0) - 1.1} cy={(cy ?? 0) - 1.1} r="1" fill="#ffffff" opacity="0.75" />
        </g>
      ))}
      {/* gem band */}
      <rect x="6" y="33.4" width="44" height="6.4" rx="3.2" fill={`url(#${band})`} stroke="#8a6100" strokeWidth="1" />
      {[
        [17, "#7c5cff"],
        [28, "#38bdf8"],
        [39, "#f472b6"],
      ].map(([cx, fill]) => (
        <g key={String(cx)}>
          <circle cx={cx as number} cy="36.6" r="2.15" fill={fill as string} stroke="#8a6100" strokeWidth="0.7" />
          <circle cx={(cx as number) - 0.7} cy="35.9" r="0.65" fill="#ffffff" opacity="0.85" />
        </g>
      ))}
    </svg>
  );
}

// ---------- the trophy ----------
// Cup with handles, star emboss, stem, and a two-tier plinth.
// Earned = gold under the top-left light; locked = the same object
// in dark slate, so the shelf shows the shape of what's missing
// without pretending it's won.
export function Trophy3D({
  size = 28,
  earned = true,
}: {
  size?: number;
  earned?: boolean;
}) {
  const cup = useGradId("trophyCup");
  const base = useGradId("trophyBase");
  const c = earned
    ? {
        cupStops: ["#ffe98a", "#ffc93c", "#dd9600"],
        rim: "#ffdf7e",
        rimStroke: "#b97e10",
        handle: "#d99a16",
        star: "#fff3c4",
        starStroke: "#c98a00",
        stem: "#d99a16",
        baseStops: ["#f5b81e", "#a8740c"],
        plinth: "#8a5a00",
      }
    : {
        cupStops: ["#6b7688", "#454f61", "#2b313d"],
        rim: "#5b6577",
        rimStroke: "#232833",
        handle: "#39414f",
        star: "#8d97ab",
        starStroke: "#232833",
        stem: "#39414f",
        baseStops: ["#454f61", "#232833"],
        plinth: "#1c212b",
      };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      aria-hidden
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        <linearGradient id={cup} x1="0" y1="0" x2="1" y2="0.35">
          <stop offset="0%" stopColor={c.cupStops[0]} />
          <stop offset="48%" stopColor={c.cupStops[1]} />
          <stop offset="100%" stopColor={c.cupStops[2]} />
        </linearGradient>
        <linearGradient id={base} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={c.baseStops[0]} />
          <stop offset="100%" stopColor={c.baseStops[1]} />
        </linearGradient>
      </defs>
      <ellipse cx="24" cy="44.4" rx="13" ry="2.5" fill="#000000" opacity="0.4" />
      {/* handles behind the cup */}
      <path
        d="M13.5 11.5 C5.5 11.5 5 21.5 14 23.5"
        fill="none"
        stroke={c.handle}
        strokeWidth="3.4"
        strokeLinecap="round"
      />
      <path
        d="M34.5 11.5 C42.5 11.5 43 21.5 34 23.5"
        fill="none"
        stroke={c.handle}
        strokeWidth="3.4"
        strokeLinecap="round"
      />
      {/* cup */}
      <path d="M13 6.5 h22 v6.5 a11 11 0 0 1 -22 0 Z" fill={`url(#${cup})`} />
      <rect x="11.8" y="4.2" width="24.4" height="3.6" rx="1.8" fill={c.rim} stroke={c.rimStroke} strokeWidth="0.8" />
      {/* star emboss */}
      <path
        d="M24 10.6 l1.35 2.8 3 .4 -2.2 2.05 .55 3 -2.7 -1.45 -2.7 1.45 .55 -3 -2.2 -2.05 3 -.4 Z"
        fill={c.star}
        stroke={c.starStroke}
        strokeWidth="0.6"
        strokeLinejoin="round"
        opacity={earned ? 0.95 : 0.55}
      />
      {/* specular down the lit side */}
      <ellipse
        cx="17.6"
        cy="14.5"
        rx="2.4"
        ry="5.4"
        transform="rotate(14 17.6 14.5)"
        fill="#ffffff"
        opacity={earned ? 0.3 : 0.14}
      />
      {/* stem + knob */}
      <rect x="22.1" y="23.6" width="3.8" height="7" fill={c.stem} />
      <ellipse cx="24" cy="25" rx="5.2" ry="2.3" fill={c.stem} />
      {/* two-tier plinth */}
      <rect x="15" y="30.6" width="18" height="4.2" rx="1.6" fill={`url(#${base})`} />
      <path d="M16.5 34.8 h15 l2.2 6.4 H14.3 Z" fill={c.plinth} />
      <rect x="14.3" y="40" width="19.4" height="2.2" rx="1.1" fill={c.plinth} />
    </svg>
  );
}

// ---------- the lock ----------
// Brushed-steel padlock: thick shackle with its own highlight,
// gradient body lit top-left, gold-ringed keyhole. One object for
// every locked state — rooms, wager chips, secret picks, levels.
export function Lock3D({
  size = 18,
  dim = false,
  className,
}: {
  size?: number;
  dim?: boolean;
  className?: string;
}) {
  const body = useGradId("lockBody");
  const shackle = useGradId("lockShackle");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      className={className}
      aria-hidden
      style={{ flexShrink: 0, display: "block", opacity: dim ? 0.72 : 1 }}
    >
      <defs>
        <linearGradient id={body} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#c3ccd9" />
          <stop offset="52%" stopColor="#7d8798" />
          <stop offset="100%" stopColor="#454f61" />
        </linearGradient>
        <linearGradient id={shackle} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#eef2f8" />
          <stop offset="55%" stopColor="#9aa6b8" />
          <stop offset="100%" stopColor="#5b6577" />
        </linearGradient>
      </defs>
      <ellipse cx="24" cy="44.2" rx="13" ry="2.4" fill="#000000" opacity="0.4" />
      {/* shackle */}
      <path
        d="M15.5 23 v-5.5 a8.5 8.5 0 0 1 17 0 V23"
        fill="none"
        stroke={`url(#${shackle})`}
        strokeWidth="5"
        strokeLinecap="round"
      />
      <path
        d="M17.2 21 v-4 a7 7 0 0 1 5.5-6.6"
        fill="none"
        stroke="#ffffff"
        strokeWidth="1.5"
        strokeLinecap="round"
        opacity="0.55"
      />
      {/* body */}
      <rect x="9.5" y="21" width="29" height="21.5" rx="5.5" fill={`url(#${body})`} stroke="#2b313d" strokeWidth="1" />
      <path
        d="M13 24.2 h22"
        stroke="#ffffff"
        strokeWidth="1.6"
        strokeLinecap="round"
        opacity="0.4"
      />
      {/* keyhole in its gold ring */}
      <circle cx="24" cy="30" r="5.1" fill="none" stroke="#ffc93c" strokeWidth="1.5" opacity="0.95" />
      <circle cx="24" cy="29.2" r="2.9" fill="#171c26" />
      <path d="M22.7 31 h2.6 l1.1 5.4 h-4.8 Z" fill="#171c26" />
      {/* specular kiss */}
      <ellipse
        cx="16.5"
        cy="27.5"
        rx="4.6"
        ry="2.4"
        transform="rotate(-28 16.5 27.5)"
        fill="#ffffff"
        opacity="0.28"
      />
    </svg>
  );
}

// ---------- the championship belt ----------
// Massive Upgrade Phase 2: the Champion Belt as a physical object
// in the same set — black curved strap with gold stitching, two
// star side plates, a big gold center plate struck with ₿, and
// the lime gem set above it. `size` is the object's WIDTH; the
// mockup ladder is loading/result full-width, win 140, Profile
// hero 120, Home strip 80, League 64, standings row ~34.
export function Belt3D({
  size = 80,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const strap = useGradId("beltStrap");
  const plate = useGradId("beltPlate");
  const side = useGradId("beltSide");
  const gem = useGradId("beltGem");
  const height = Math.round((size * 100) / 240);
  const star = (cx: number, cy: number, r: number) =>
    `M${cx} ${cy - r} l${r * 0.32} ${r * 0.66} ${r * 0.72} ${r * 0.08} -${r * 0.54} ${r * 0.48} ${r * 0.16} ${r * 0.7} -${r * 0.66} -${r * 0.38} -${r * 0.66} ${r * 0.38} ${r * 0.16} -${r * 0.7} -${r * 0.54} -${r * 0.48} ${r * 0.72} -${r * 0.08} Z`;
  return (
    <svg
      width={size}
      height={height}
      viewBox="0 0 240 100"
      className={className}
      aria-hidden
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        <linearGradient id={strap} x1="0" y1="0" x2="0.7" y2="1">
          <stop offset="0%" stopColor="#4a4a56" />
          <stop offset="42%" stopColor="#26262e" />
          <stop offset="100%" stopColor="#121216" />
        </linearGradient>
        <radialGradient id={plate} cx="34%" cy="28%" r="90%">
          <stop offset="0%" stopColor="#fff3c4" />
          <stop offset="42%" stopColor="#ffc93c" />
          <stop offset="78%" stopColor="#e0a800" />
          <stop offset="100%" stopColor="#b8860b" />
        </radialGradient>
        <linearGradient id={side} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ffe98a" />
          <stop offset="52%" stopColor="#ffc93c" />
          <stop offset="100%" stopColor="#c98a00" />
        </linearGradient>
        <linearGradient id={gem} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#eaffb0" />
          <stop offset="55%" stopColor="#c6f135" />
          <stop offset="100%" stopColor="#7ba313" />
        </linearGradient>
      </defs>
      {/* contact shadow */}
      <ellipse cx="120" cy="93" rx="98" ry="5.5" fill="#000000" opacity="0.45" />
      {/* strap: curved band, top edge catching the light */}
      <path
        d="M6 36 Q120 12 234 36 L234 70 Q120 46 6 70 Z"
        fill={`url(#${strap})`}
        stroke="#5c5c6a"
        strokeWidth="1.4"
      />
      <path
        d="M8 38 Q120 15 232 38"
        fill="none"
        stroke="#ffffff"
        strokeWidth="1.6"
        opacity="0.16"
      />
      {/* gold stitching along both strap edges */}
      <path
        d="M12 42 Q120 20 228 42"
        fill="none"
        stroke="#c9a24a"
        strokeWidth="1.7"
        strokeDasharray="4.5 4"
        opacity="1"
      />
      <path
        d="M12 64 Q120 42 228 64"
        fill="none"
        stroke="#c9a24a"
        strokeWidth="1.7"
        strokeDasharray="4.5 4"
        opacity="0.7"
      />
      {/* strap holes near the ends */}
      {[20, 30].map((cx) => (
        <circle key={`l${cx}`} cx={cx} cy={cx === 20 ? 53 : 51} r="2.4" fill="#050507" stroke="#4a4a55" strokeWidth="1" />
      ))}
      {[210, 220].map((cx) => (
        <circle key={`r${cx}`} cx={cx} cy={cx === 210 ? 51 : 53} r="2.4" fill="#050507" stroke="#4a4a55" strokeWidth="1" />
      ))}
      {/* side plates, angled with the strap's curve */}
      {[
        { x: 44, rot: -7 },
        { x: 196, rot: 7 },
      ].map(({ x, rot }) => (
        <g key={x} transform={`rotate(${rot} ${x} 52)`}>
          <rect x={x - 19} y="31" width="38" height="42" rx="9" fill={`url(#${side})`} stroke="#8a6108" strokeWidth="1.6" />
          <rect x={x - 14.5} y="35.5" width="29" height="33" rx="6.5" fill="none" stroke="#a8740c" strokeWidth="1.2" opacity="0.75" />
          <path d={star(x, 52, 10.5)} fill="#8a6100" opacity="0.9" />
          <path d={star(x - 0.8, 51.2, 10.5)} fill="#fff3c4" opacity="0.4" />
          {[
            [x - 14, 36],
            [x + 14, 36],
            [x - 14, 68],
            [x + 14, 68],
          ].map(([cx, cy]) => (
            <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.9" fill="#8a6108" />
          ))}
          <ellipse cx={x - 8} cy="40" rx="9" ry="4" transform={`rotate(-24 ${x - 8} 40)`} fill="#ffffff" opacity="0.28" />
        </g>
      ))}
      {/* center plate */}
      <circle cx="120" cy="53" r="37" fill="#8a6108" />
      <circle cx="120" cy="51" r="37" fill={`url(#${plate})`} stroke="#8a6108" strokeWidth="2" />
      <circle cx="120" cy="51" r="31.5" fill="none" stroke="#a8740c" strokeWidth="1.4" opacity="0.8" />
      <circle cx="120" cy="51" r="27.5" fill="none" stroke="#8a6108" strokeWidth="1.6" strokeDasharray="3.5 4.5" opacity="0.85" />
      {/* struck ₿: light copy up-left, dark copy on top */}
      <text
        x="119"
        y="65"
        textAnchor="middle"
        fontSize="40"
        fontWeight="900"
        fontFamily="Archivo, system-ui, sans-serif"
        fill="#fff3c4"
        opacity="0.55"
      >
        ₿
      </text>
      <text
        x="120"
        y="66"
        textAnchor="middle"
        fontSize="40"
        fontWeight="900"
        fontFamily="Archivo, system-ui, sans-serif"
        fill="#5c3d00"
      >
        ₿
      </text>
      {/* plate rivets */}
      {[92, 148].map((cx) => (
        <g key={cx}>
          <circle cx={cx} cy="51" r="2.6" fill="#b8860b" stroke="#8a6108" strokeWidth="1" />
          <circle cx={cx - 0.8} cy="50.2" r="0.9" fill="#fff3c4" opacity="0.9" />
        </g>
      ))}
      {/* specular kiss from the top-left light */}
      <ellipse cx="104" cy="32" rx="15" ry="7" transform="rotate(-28 104 32)" fill="#ffffff" opacity="0.3" />
      {/* the lime gem set above the center plate */}
      <path d="M120 1 l8.5 10.5 -8.5 10.5 -8.5 -10.5 Z" fill={`url(#${gem})`} stroke="#5c7a0e" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M111.5 11.5 h17 M120 1 v21" stroke="#5c7a0e" strokeWidth="1" opacity="0.55" />
      <circle cx="116.5" cy="8" r="1.8" fill="#ffffff" opacity="0.85" />
    </svg>
  );
}

// ---------- the Richest Crown ----------
// Massive Upgrade Phase 2: the wealth title's object — a gold
// crown SET WITH COINS (the coin orbs on its points and the coin
// discs in its band are the one gold coin, struck small), over a
// deep violet velvet cap. Distinct from Crown3D, which stays the
// duel leader's mark. `size` is the object's WIDTH; the mockup
// ladder is win 130, holder 110, League hero 96, Home strip 72,
// standings row ~22.
export function RichestCrown3D({
  size = 72,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const body = useGradId("richCrownBody");
  const band = useGradId("richCrownBand");
  const coin = useGradId("richCrownCoin");
  const velvet = useGradId("richCrownVelvet");
  const height = Math.round((size * 96) / 120);
  const coinDisc = (cx: number, cy: number, r: number, glyph: boolean) => (
    <g key={`${cx}-${cy}`}>
      <circle cx={cx + r * 0.14} cy={cy + r * 0.14} r={r} fill="#8a5a00" />
      <circle cx={cx} cy={cy} r={r} fill={`url(#${coin})`} stroke="#a8740c" strokeWidth={Math.max(0.8, r * 0.09)} />
      <circle cx={cx} cy={cy} r={r * 0.74} fill="none" stroke="#b97e10" strokeWidth={Math.max(0.7, r * 0.08)} opacity="0.7" />
      {glyph ? (
        <text
          x={cx}
          y={cy + r * 0.42}
          textAnchor="middle"
          fontSize={r * 1.15}
          fontWeight="900"
          fontFamily="Archivo, system-ui, sans-serif"
          fill="#8a6100"
        >
          ¢
        </text>
      ) : null}
      <ellipse
        cx={cx - r * 0.36}
        cy={cy - r * 0.42}
        rx={r * 0.4}
        ry={r * 0.2}
        transform={`rotate(-30 ${cx - r * 0.36} ${cy - r * 0.42})`}
        fill="#ffffff"
        opacity="0.4"
      />
    </g>
  );
  return (
    <svg
      width={size}
      height={height}
      viewBox="0 0 120 96"
      className={className}
      aria-hidden
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        <linearGradient id={body} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ffe98a" />
          <stop offset="48%" stopColor="#ffc93c" />
          <stop offset="100%" stopColor="#e09a00" />
        </linearGradient>
        <linearGradient id={band} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffd34d" />
          <stop offset="55%" stopColor="#f5b81e" />
          <stop offset="100%" stopColor="#c98a00" />
        </linearGradient>
        <radialGradient id={coin} cx="34%" cy="30%" r="88%">
          <stop offset="0%" stopColor="#ffedb0" />
          <stop offset="55%" stopColor="#ffc93c" />
          <stop offset="100%" stopColor="#e0a800" />
        </radialGradient>
        <linearGradient id={velvet} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#4a2f96" />
          <stop offset="55%" stopColor="#33206e" />
          <stop offset="100%" stopColor="#1a0f3d" />
        </linearGradient>
      </defs>
      {/* contact shadow */}
      <ellipse cx="60" cy="91.5" rx="44" ry="4.2" fill="#000000" opacity="0.45" />
      {/* violet velvet cap rising between the points */}
      <path
        d="M22 70 C26 40 40 26 60 24 C80 26 94 40 98 70 Z"
        fill={`url(#${velvet})`}
      />
      <path
        d="M34 62 C38 42 47 32 58 30"
        fill="none"
        stroke="#ffffff"
        strokeWidth="3"
        strokeLinecap="round"
        opacity="0.14"
      />
      {/* faceted points: lit left, gradient centre, shaded right */}
      <path d="M12 72 L18 26 L40 48 L42 72 Z" fill="#ffd34d" />
      <path d="M40 48 L60 16 L80 48 L78 72 L42 72 Z" fill={`url(#${body})`} />
      <path d="M80 48 L102 26 L108 72 L78 72 Z" fill="#e09a00" />
      <path
        d="M12 72 L18 26 L40 48 L60 16 L80 48 L102 26 L108 72"
        fill="none"
        stroke="#8a6108"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      {/* facet seams + specular streaks from the top-left light */}
      <path d="M40 48 L42 72 M80 48 L78 72" stroke="#a8740c" strokeWidth="1.4" opacity="0.65" />
      <path d="M52 28 L57 52" stroke="#ffffff" strokeWidth="3.4" strokeLinecap="round" opacity="0.3" />
      <path d="M24 36 L30 54" stroke="#ffffff" strokeWidth="2.6" strokeLinecap="round" opacity="0.35" />
      {/* coin orbs crowning each point — the one gold coin, small */}
      {coinDisc(18, 21, 8.5, true)}
      {coinDisc(102, 21, 8.5, true)}
      {coinDisc(60, 11, 10.5, true)}
      {/* gem-set band: coin discs inlaid in the gold */}
      <rect x="10" y="70" width="100" height="18" rx="8" fill={`url(#${band})`} stroke="#8a6108" strokeWidth="1.8" />
      <path d="M16 74.5 h88" stroke="#fff3c4" strokeWidth="1.8" strokeLinecap="round" opacity="0.65" />
      {coinDisc(30, 79, 6.4, false)}
      {coinDisc(90, 79, 6.4, false)}
      {coinDisc(60, 79, 7.6, true)}
      {/* small lime stones between the coins */}
      {[45, 75].map((cx) => (
        <g key={cx}>
          <path d={`M${cx} 74.6 l3.6 4.4 -3.6 4.4 -3.6 -4.4 Z`} fill="#c6f135" stroke="#5c7a0e" strokeWidth="0.9" strokeLinejoin="round" />
          <circle cx={cx - 1.1} cy="77.6" r="0.9" fill="#ffffff" opacity="0.85" />
        </g>
      ))}
    </svg>
  );
}

// ---------- the division medallion ----------
// Weekly Division Ladder badge: a hex medallion in the division's
// own material (bronze / silver / gold / sapphire / ruby /
// diamond), lit from the top-left like every other object, with a
// faceted gem at its centre and a contact shadow under it. The
// same object rides the Profile card, the standings row, the
// League Division row, and the ladder sheet — bigger there, never
// a different badge.
const DIVISION_MATERIALS: Record<
  string,
  { light: string; mid: string; deep: string; edge: string; gem: string; gemDeep: string }
> = {
  Bronze: { light: "#f0b27a", mid: "#cd7f32", deep: "#8a4f1c", edge: "#5e340f", gem: "#ffd9ae", gemDeep: "#b96f2a" },
  Silver: { light: "#f4f6fa", mid: "#c3cad6", deep: "#7e8898", edge: "#4c5566", gem: "#ffffff", gemDeep: "#9aa6b8" },
  Gold: { light: "#ffedb0", mid: "#ffc93c", deep: "#e09a00", edge: "#8a6108", gem: "#fff3c4", gemDeep: "#d99a06" },
  Sapphire: { light: "#7dd3fc", mid: "#2563eb", deep: "#1e3a8a", edge: "#12275e", gem: "#bae6fd", gemDeep: "#1d4ed8" },
  Ruby: { light: "#fda4af", mid: "#e11d48", deep: "#881337", edge: "#570a22", gem: "#fecdd3", gemDeep: "#be123c" },
  Diamond: { light: "#ffffff", mid: "#a5f3fc", deep: "#38bdf8", edge: "#0369a1", gem: "#ffffff", gemDeep: "#67e8f9" },
};

export function DivisionMedallion3D({
  division,
  size = 28,
  className,
}: {
  division: string;
  size?: number;
  className?: string;
}) {
  const face = useGradId("divFace");
  const field = useGradId("divField");
  const m = DIVISION_MATERIALS[division] ?? DIVISION_MATERIALS.Bronze!;
  const hex = "24 3 41 12.5 41 31.5 24 41 7 31.5 7 12.5";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      className={className}
      aria-hidden
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        <linearGradient id={face} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor={m.light} />
          <stop offset="52%" stopColor={m.mid} />
          <stop offset="100%" stopColor={m.deep} />
        </linearGradient>
        <radialGradient id={field} cx="34%" cy="28%" r="88%">
          <stop offset="0%" stopColor={m.light} />
          <stop offset="58%" stopColor={m.mid} />
          <stop offset="100%" stopColor={m.deep} />
        </radialGradient>
      </defs>
      {/* contact shadow */}
      <ellipse cx="24" cy="44.4" rx="13" ry="2.4" fill="#000000" opacity="0.42" />
      {/* thickness: the hex wall, offset down-right */}
      <polygon points={hex} transform="translate(1.6 1.6)" fill={m.edge} />
      {/* face + rim groove */}
      <polygon points={hex} fill={`url(#${face})`} stroke={m.edge} strokeWidth="1.1" strokeLinejoin="round" />
      <polygon
        points="24 7.5 37 15 37 29 24 36.5 11 29 11 15"
        fill={`url(#${field})`}
        stroke={m.edge}
        strokeWidth="0.8"
        strokeLinejoin="round"
        opacity="0.96"
      />
      <path d="M11 15 L24 7.5 L37 15" fill="none" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" opacity="0.55" />
      {/* faceted gem at the centre */}
      <polygon points="24 13.5 31 20 24 31 17 20" fill={m.gem} stroke={m.edge} strokeWidth="0.9" strokeLinejoin="round" />
      <polygon points="24 13.5 31 20 24 20" fill={m.gemDeep} opacity="0.75" />
      <polygon points="24 20 31 20 24 31" fill={m.gemDeep} opacity="0.45" />
      <path d="M17 20 H31 M24 13.5 V31" stroke={m.edge} strokeWidth="0.7" opacity="0.55" />
      <circle cx="20.6" cy="17.4" r="1.5" fill="#ffffff" opacity="0.9" />
      {/* specular kiss from the top-left light */}
      <ellipse cx="16" cy="11" rx="6" ry="3" transform="rotate(-32 16 11)" fill="#ffffff" opacity="0.28" />
    </svg>
  );
}

// ---------- the tier medal ----------
// Personal Records medal: a struck medallion in its tier metal
// (gold / silver / bronze) hanging from a deep-violet ribbon with
// a lime centre stripe — the game's feature-card violet, so the
// medal belongs to the same set as the belt and crown. Star
// emboss, rim groove, top-left light, contact shadow. The
// unearned state is the same object in dark slate with a dimmed
// ribbon: the shape of the medal that's missing, never a prize
// pretending to be won. `size` is the object's WIDTH.
const MEDAL_MATERIALS: Record<
  string,
  { light: string; mid: string; deep: string; edge: string; star: string; ribbonA: string; ribbonB: string; stripe: string }
> = {
  gold: { light: "#ffedb0", mid: "#ffc93c", deep: "#e09a00", edge: "#8a6108", star: "#8a6100", ribbonA: "#4a2f96", ribbonB: "#1a0f3d", stripe: "#c6f135" },
  silver: { light: "#f4f6fa", mid: "#c3cad6", deep: "#7e8898", edge: "#4c5566", star: "#4c5566", ribbonA: "#4a2f96", ribbonB: "#1a0f3d", stripe: "#c6f135" },
  bronze: { light: "#f0b27a", mid: "#cd7f32", deep: "#8a4f1c", edge: "#5e340f", star: "#5e340f", ribbonA: "#4a2f96", ribbonB: "#1a0f3d", stripe: "#c6f135" },
  none: { light: "#6b7688", mid: "#454f61", deep: "#2b313d", edge: "#1c212b", star: "#8d97ab", ribbonA: "#2c2440", ribbonB: "#14101f", stripe: "#3d4658" },
};

export function Medal3D({
  tier,
  size = 44,
  className,
}: {
  tier: "gold" | "silver" | "bronze" | "none";
  size?: number;
  className?: string;
}) {
  const face = useGradId("medalFace");
  const field = useGradId("medalField");
  const ribbon = useGradId("medalRibbon");
  const m = MEDAL_MATERIALS[tier] ?? MEDAL_MATERIALS.none!;
  const height = Math.round((size * 62) / 48);
  return (
    <svg
      width={size}
      height={height}
      viewBox="0 0 48 62"
      className={className}
      aria-hidden
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        <radialGradient id={face} cx="32%" cy="28%" r="88%">
          <stop offset="0%" stopColor={m.light} />
          <stop offset="52%" stopColor={m.mid} />
          <stop offset="100%" stopColor={m.deep} />
        </radialGradient>
        <radialGradient id={field} cx="34%" cy="30%" r="85%">
          <stop offset="0%" stopColor={m.light} />
          <stop offset="58%" stopColor={m.mid} />
          <stop offset="100%" stopColor={m.deep} />
        </radialGradient>
        <linearGradient id={ribbon} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor={m.ribbonA} />
          <stop offset="100%" stopColor={m.ribbonB} />
        </linearGradient>
      </defs>
      {/* contact shadow */}
      <ellipse cx="24" cy="59.4" rx="13" ry="2.4" fill="#000000" opacity="0.42" />
      {/* ribbon: two tails meeting behind the medallion, lime
          centre stripe down each tail */}
      <path d="M13 2 L24 24 L35 2 L42 2 L28.5 30 L19.5 30 L6 2 Z" fill={`url(#${ribbon})`} stroke="#0d0820" strokeWidth="1" strokeLinejoin="round" />
      <path d="M17.5 2 L24 17 L30.5 2" fill="none" stroke={m.stripe} strokeWidth="2.6" strokeLinejoin="round" opacity={tier === "none" ? 0.5 : 0.95} />
      <path d="M9 3 L20 26" stroke="#ffffff" strokeWidth="1.4" strokeLinecap="round" opacity="0.16" />
      {/* hanger ring the medallion swings from */}
      <circle cx="24" cy="29.5" r="3.4" fill="none" stroke={m.edge} strokeWidth="2" />
      <circle cx="24" cy="29.5" r="3.4" fill="none" stroke={m.light} strokeWidth="0.8" opacity="0.7" />
      {/* thickness: the disc wall, offset down-right */}
      <circle cx="25.2" cy="44.2" r="14.6" fill={m.edge} />
      {/* face + rim groove */}
      <circle cx="23.8" cy="42.8" r="14.6" fill={`url(#${face})`} stroke={m.edge} strokeWidth="1" />
      <circle cx="23.8" cy="42.8" r="12.2" fill="none" stroke={m.edge} strokeWidth="0.9" opacity="0.55" />
      <path d="M14.5 35.8a12.2 12.2 0 0 1 7.4-5.6" fill="none" stroke="#ffffff" strokeWidth="1.5" strokeLinecap="round" opacity={tier === "none" ? 0.3 : 0.85} />
      {/* inner field + star emboss (light copy up-left, dark on top) */}
      <circle cx="23.8" cy="42.8" r="10.2" fill={`url(#${field})`} stroke={m.edge} strokeWidth="0.7" opacity="0.96" />
      <path
        d="M23.8 35.6 l2.2 4.6 5 .6 -3.7 3.4 1 4.9 -4.5 -2.5 -4.5 2.5 1 -4.9 -3.7 -3.4 5 -.6 Z"
        transform="translate(-0.6 -0.6)"
        fill="#ffffff"
        opacity={tier === "none" ? 0.18 : 0.45}
        strokeLinejoin="round"
      />
      <path
        d="M23.8 35.6 l2.2 4.6 5 .6 -3.7 3.4 1 4.9 -4.5 -2.5 -4.5 2.5 1 -4.9 -3.7 -3.4 5 -.6 Z"
        fill={m.star}
        opacity={tier === "none" ? 0.55 : 0.9}
        strokeLinejoin="round"
      />
      {/* specular kiss from the top-left light */}
      <ellipse cx="17.8" cy="35.6" rx="5.4" ry="2.9" transform="rotate(-32 17.8 35.6)" fill="#ffffff" opacity={tier === "none" ? 0.12 : 0.28} />
    </svg>
  );
}
