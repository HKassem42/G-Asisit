// Illustrated avatar system — flat inline-SVG avatars in the game's
// locked palette (true-black grounds, Robinhood lime, violet, and the
// gold / sky / pink / teal / red accents the game already uses).
// Illustrated only, never photos. The player's pick (avatar id + ring
// color id) is stored server-side on the player card; bot rivals get
// a distinct avatar seeded by name, stable across reloads.

import type { ReactNode } from "react";

// Avatar + ring ids — the same lists the server validates against
// in updateAvatar (server/src/actions.ts AVATAR_IDS / RING_COLORS).
export type AvatarId =
  | "crown"
  | "bull"
  | "bear"
  | "owl"
  | "fox"
  | "cat"
  | "whale"
  | "robot"
  | "rocket"
  | "ninja"
  | "astro"
  | "phoenix"
  | "shark"
  | "knight";
export type RingColorId = "lime" | "violet" | "gold" | "sky" | "pink";

export interface AvatarDef {
  id: AvatarId;
  name: string;
  art: ReactNode;
}

// Ring colors offered in the picker. Ids are what the server stores.
export const RING_COLORS: Array<{ id: RingColorId; label: string; hex: string }> = [
  { id: "lime", label: "Lime", hex: "#c6f135" },
  { id: "violet", label: "Violet", hex: "#7c5cff" },
  { id: "gold", label: "Gold", hex: "#ffc93c" },
  { id: "sky", label: "Sky blue", hex: "#38bdf8" },
  { id: "pink", label: "Pink", hex: "#f472b6" },
];

// Premium ring colors sold in the cosmetics shop (Profile →
// Customize), beyond the five free rings above. Ids are the suffix
// stored in ring_color once bought ("ring-teal" in the shop catalog
// equips ring_color "teal"); prices live server-side in the shop
// catalog (server/src/actions.ts COSMETIC_CATALOG) — the hexes here
// are only how the owned ring renders.
export const SHOP_RINGS: Array<{ id: string; label: string; hex: string }> = [
  { id: "teal", label: "Teal", hex: "#00e5c7" },
  { id: "frost", label: "Frost", hex: "#eef2f8" },
  { id: "crimson", label: "Crimson", hex: "#ff5252" },
  { id: "ember", label: "Ember", hex: "#ff9f43" },
];

export function ringHex(id: string | undefined): string {
  return (
    RING_COLORS.find((r) => r.id === id)?.hex ??
    SHOP_RINGS.find((r) => r.id === id)?.hex ??
    "#c6f135"
  );
}

export const AVATARS: AvatarDef[] = [
  {
    id: "crown",
    name: "King Bot",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#1d1245" />
        <path d="M9 19 L13 9 L19 15 L24 7 L29 15 L35 9 L39 19 Z" fill="#ffc93c" />
        <rect x="9" y="19" width="30" height="3.4" rx="1.6" fill="#e0a800" />
        <circle cx="24" cy="13.5" r="1.7" fill="#7c5cff" />
        <circle cx="13.5" cy="16" r="1.2" fill="#38bdf8" />
        <circle cx="34.5" cy="16" r="1.2" fill="#f472b6" />
        <rect x="14" y="26" width="20" height="13" rx="6" fill="#232c40" />
        <circle cx="20" cy="32" r="1.8" fill="#c6f135" />
        <circle cx="28" cy="32" r="1.8" fill="#c6f135" />
        <rect x="20.5" y="35.5" width="7" height="1.8" rx="0.9" fill="#c6f135" />
      </>
    ),
  },
  {
    id: "bull",
    name: "Bull",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#0a1a2e" />
        <path d="M12 16 C6 14 4 8 5 4 C9 7 13 8 15 12 Z" fill="#e8ecf4" />
        <path d="M36 16 C42 14 44 8 43 4 C39 7 35 8 33 12 Z" fill="#e8ecf4" />
        <ellipse cx="10" cy="23" rx="4" ry="3" fill="#2f6fd0" />
        <ellipse cx="38" cy="23" rx="4" ry="3" fill="#2f6fd0" />
        <ellipse cx="24" cy="27" rx="12" ry="13" fill="#38bdf8" />
        <path d="M19 15.5 q5 -3 10 0 l-1.5 3 h-7 Z" fill="#2f6fd0" />
        <circle cx="18.5" cy="24" r="1.9" fill="#0d1017" />
        <circle cx="29.5" cy="24" r="1.9" fill="#0d1017" />
        <ellipse cx="24" cy="34" rx="7.5" ry="5.5" fill="#bfe6fb" />
        <circle cx="21" cy="34" r="1.3" fill="#0d1017" />
        <circle cx="27" cy="34" r="1.3" fill="#0d1017" />
        <circle cx="24" cy="39" r="2.6" fill="none" stroke="#ffc93c" strokeWidth="1.8" />
      </>
    ),
  },
  {
    id: "bear",
    name: "Bear",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#160f2e" />
        <circle cx="13" cy="13" r="5.5" fill="#7c5cff" />
        <circle cx="35" cy="13" r="5.5" fill="#7c5cff" />
        <circle cx="13" cy="13" r="2.8" fill="#9d85ff" />
        <circle cx="35" cy="13" r="2.8" fill="#9d85ff" />
        <circle cx="24" cy="26" r="14" fill="#7c5cff" />
        <circle cx="18" cy="23" r="1.9" fill="#14101f" />
        <circle cx="30" cy="23" r="1.9" fill="#14101f" />
        <ellipse cx="24" cy="32" rx="7" ry="5" fill="#c9b8ff" />
        <ellipse cx="24" cy="29.5" rx="2.6" ry="1.8" fill="#14101f" />
        <path d="M24 31.5 v1.8 M24 33.3 q-2.5 2 -4.5 0 M24 33.3 q2.5 2 4.5 0" fill="none" stroke="#14101f" strokeWidth="1.4" strokeLinecap="round" />
      </>
    ),
  },
  {
    id: "owl",
    name: "Owl",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#06231e" />
        <path d="M13 15 L16 8 L20 14 Z" fill="#0aa68f" />
        <path d="M35 15 L32 8 L28 14 Z" fill="#0aa68f" />
        <ellipse cx="24" cy="27" rx="13" ry="15" fill="#0aa68f" />
        <ellipse cx="24" cy="33" rx="8" ry="8" fill="#b8fff4" opacity="0.85" />
        <circle cx="18" cy="22" r="5" fill="#ffffff" />
        <circle cx="30" cy="22" r="5" fill="#ffffff" />
        <circle cx="18" cy="22" r="2.2" fill="#0d1017" />
        <circle cx="30" cy="22" r="2.2" fill="#0d1017" />
        <circle cx="18.8" cy="21" r="0.8" fill="#ffffff" />
        <circle cx="30.8" cy="21" r="0.8" fill="#ffffff" />
        <path d="M21.5 27 L26.5 27 L24 30.5 Z" fill="#ffc93c" />
      </>
    ),
  },
  {
    id: "fox",
    name: "Fox",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#2a0f14" />
        <path d="M13 20 L11 7 L22 13 Z" fill="#ff5252" />
        <path d="M35 20 L37 7 L26 13 Z" fill="#ff5252" />
        <path d="M14.5 16.5 L13.8 10.5 L19 13.5 Z" fill="#7a1f24" />
        <path d="M33.5 16.5 L34.2 10.5 L29 13.5 Z" fill="#7a1f24" />
        <circle cx="24" cy="27" r="13" fill="#ff5252" />
        <path d="M24 40 C17 36 14 31 15 26 C18 30 21 31 24 31 C27 31 30 30 33 26 C34 31 31 36 24 40 Z" fill="#ffe9e4" />
        <path d="M16.5 24 q2.5 -2.2 5 0" fill="none" stroke="#1c0d10" strokeWidth="1.7" strokeLinecap="round" />
        <path d="M26.5 24 q2.5 -2.2 5 0" fill="none" stroke="#1c0d10" strokeWidth="1.7" strokeLinecap="round" />
        <ellipse cx="24" cy="35.5" rx="2.4" ry="1.7" fill="#1c0d10" />
      </>
    ),
  },
  {
    id: "cat",
    name: "Cat",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#101623" />
        <path d="M14 19 L12 8 L21 13 Z" fill="#2b3648" />
        <path d="M34 19 L36 8 L27 13 Z" fill="#2b3648" />
        <path d="M15 15.5 L14.2 10.8 L18.5 13.2 Z" fill="#f472b6" />
        <path d="M33 15.5 L33.8 10.8 L29.5 13.2 Z" fill="#f472b6" />
        <circle cx="24" cy="28" r="13" fill="#232c40" />
        <ellipse cx="18.5" cy="26" rx="2" ry="2.8" fill="#c6f135" />
        <ellipse cx="29.5" cy="26" rx="2" ry="2.8" fill="#c6f135" />
        <rect x="18.1" y="24.6" width="0.8" height="2.8" fill="#0d1017" />
        <rect x="29.1" y="24.6" width="0.8" height="2.8" fill="#0d1017" />
        <path d="M22.8 31.5 h2.4 l-1.2 1.6 Z" fill="#f472b6" />
        <path d="M24 33.8 q-2 1.8 -3.8.4 M24 33.8 q2 1.8 3.8.4" fill="none" stroke="#a7b0c0" strokeWidth="1.2" strokeLinecap="round" />
        <path d="M8 30 L15 31 M8.5 34.5 L15 33.5 M40 30 L33 31 M39.5 34.5 L33 33.5" stroke="#6b7688" strokeWidth="1" strokeLinecap="round" />
      </>
    ),
  },
  {
    id: "whale",
    name: "Whale",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#08131f" />
        <circle cx="24" cy="7.5" r="1.6" fill="#00e5c7" />
        <circle cx="19.5" cy="9.5" r="1.3" fill="#00e5c7" />
        <circle cx="28.5" cy="9.5" r="1.3" fill="#00e5c7" />
        <path d="M42 26 L47 20 L47 33 L42 30 Z" fill="#2f9fd8" />
        <path d="M6 30 C6 20 14 13.5 24 13.5 C35 13.5 42 20.5 42 28.5 C42 34.5 36 38 29 38 L14 38 C9 36 6 33.5 6 30 Z" fill="#38bdf8" />
        <path d="M10 37.5 C14 32.5 20 30.5 27 30.5 C33 30.5 38 32.5 41 35.5 C39 37.3 36 38 32 38 L14 38 C12.5 38 11 37.8 10 37.5 Z" fill="#d8f3ff" />
        <circle cx="15" cy="26.5" r="1.8" fill="#0d1017" />
        <circle cx="15.6" cy="25.9" r="0.6" fill="#ffffff" />
        <path d="M9.5 30.5 q3 2.5 6.5 2" fill="none" stroke="#0d6ea8" strokeWidth="1.5" strokeLinecap="round" />
      </>
    ),
  },
  {
    id: "robot",
    name: "Circuit",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#131a2a" />
        <path d="M24 12 V7" stroke="#a7b0c0" strokeWidth="2" strokeLinecap="round" />
        <circle cx="24" cy="5.5" r="2.2" fill="#c6f135" />
        <rect x="7" y="21" width="3.5" height="8" rx="1.5" fill="#00e5c7" />
        <rect x="37.5" y="21" width="3.5" height="8" rx="1.5" fill="#00e5c7" />
        <rect x="11" y="12" width="26" height="24" rx="6" fill="#7c5cff" />
        <rect x="15" y="17" width="18" height="14" rx="4" fill="#14101f" />
        <rect x="18" y="21" width="4" height="4" rx="1" fill="#c6f135" />
        <rect x="26" y="21" width="4" height="4" rx="1" fill="#c6f135" />
        <rect x="19.5" y="27.5" width="9" height="2" rx="1" fill="#00e5c7" />
        <rect x="19" y="36" width="10" height="3" fill="#39445c" />
      </>
    ),
  },
  {
    id: "rocket",
    name: "Rocket",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#0a0f1e" />
        <path d="M24 44 C20 39 21 35 24 31 C27 35 28 39 24 44 Z" fill="#ffc93c" />
        <path d="M24 41 C22.5 38.5 23 36 24 34 C25 36 25.5 38.5 24 41 Z" fill="#ff5252" />
        <path d="M17 24 C13 27 12 31 12 34 L17 31 Z" fill="#ff5252" />
        <path d="M31 24 C35 27 36 31 36 34 L31 31 Z" fill="#ff5252" />
        <path d="M24 4 C29 9 31 15 31 22 L31 29 L17 29 L17 22 C17 15 19 9 24 4 Z" fill="#eef2f8" />
        <circle cx="24" cy="16" r="3.6" fill="#38bdf8" />
        <circle cx="24" cy="16" r="1.8" fill="#bfe6fb" />
        <rect x="17" y="26.5" width="14" height="2.4" fill="#c6f135" />
      </>
    ),
  },
  {
    id: "ninja",
    name: "Ninja",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#0d1017" />
        <circle cx="24" cy="25" r="14" fill="#1e2534" />
        <path d="M37 18.5 q5.5 1 6.5 5.5 l-4.5 1 q-0.8 -3.2 -2 -4.8 Z" fill="#7c5cff" />
        <path d="M11 18 Q24 12 37 18 L37 23.5 Q24 18 11 23.5 Z" fill="#7c5cff" />
        <rect x="13" y="24.5" width="22" height="7" rx="3.5" fill="#dfe6f2" />
        <ellipse cx="19.5" cy="28" rx="1.9" ry="1.2" fill="#0d1017" />
        <ellipse cx="28.5" cy="28" rx="1.9" ry="1.2" fill="#0d1017" />
        <circle cx="24" cy="13.8" r="1.6" fill="#c6f135" />
      </>
    ),
  },
  {
    id: "astro",
    name: "Astro",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#0a1420" />
        <circle cx="24" cy="24" r="15" fill="#eef2f8" />
        <rect x="7.5" y="21" width="3" height="7" rx="1.5" fill="#ffc93c" />
        <rect x="37.5" y="21" width="3" height="7" rx="1.5" fill="#ffc93c" />
        <ellipse cx="24" cy="25" rx="10.5" ry="9" fill="#38bdf8" />
        <path d="M16.5 20.5 q4 -3.8 8.5 -3.2 l-3.8 5.6 q-3.2 -0.4 -4.7 -2.4 Z" fill="#bfe6fb" opacity="0.85" />
        <circle cx="20.5" cy="26" r="1.5" fill="#0d2b40" />
        <circle cx="27.5" cy="26" r="1.5" fill="#0d2b40" />
        <path d="M21 30.5 q3 2 6 0" fill="none" stroke="#0d2b40" strokeWidth="1.4" strokeLinecap="round" />
        <path d="M13.5 35.5 q10.5 4.5 21 0 l0 2.8 q-10.5 4 -21 0 Z" fill="#c3cede" />
      </>
    ),
  },
  {
    id: "phoenix",
    name: "Phoenix",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#20090d" />
        <path d="M24 5 C27 11 34 15 34 25 C34 33 29.5 39 24 39 C18.5 39 14 33 14 25 C14 20 16.5 16.5 19 13.5 C19.3 17 20.3 19 22 20.5 C21 14 22 9 24 5 Z" fill="#ff5252" />
        <path d="M24 17 C26.5 21 29 23.5 29 28.5 C29 33 26.8 36 24 36 C21.2 36 19 33 19 28.5 C19 25 20.5 22.5 22 20.8 C22.2 23 22.8 24.3 24 25.3 C23.4 22 23.4 19.3 24 17 Z" fill="#ffc93c" />
        <circle cx="21.8" cy="29" r="1.3" fill="#3d0a06" />
        <circle cx="26.2" cy="29" r="1.3" fill="#3d0a06" />
        <path d="M22.6 32.4 q1.4 1.1 2.8 0" fill="none" stroke="#3d0a06" strokeWidth="1.2" strokeLinecap="round" />
      </>
    ),
  },
  {
    id: "shark",
    name: "Shark",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#07182b" />
        <path d="M24 14.5 C26 9.5 30 7 33.5 7 C32.5 10 31.5 12.5 30.5 14.8 Z" fill="#2f9fd8" />
        <path d="M42 26 L47 20 L47 33 L42 30 Z" fill="#2f9fd8" />
        <path d="M4 26 C10 17 20 13 29 14 C37 15 42 19.5 42 26 C42 33 36 38.5 27 39.5 C15 40.5 4 34 4 26 Z" fill="#38bdf8" />
        <path d="M7.5 32.5 C13 37 23 38.5 31 35.5 C28.5 38 25 39.3 21 39.5 C14.5 39.3 9.5 36.5 7.5 32.5 Z" fill="#d8f3ff" />
        <path d="M21 20 q-2.5 5 0 10" fill="none" stroke="#2f9fd8" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="13" cy="22" r="1.9" fill="#0d1017" />
        <circle cx="13.6" cy="21.4" r="0.6" fill="#ffffff" />
        <path d="M6 27.5 q6 3 12 2.5" fill="none" stroke="#0d2b40" strokeWidth="1.4" strokeLinecap="round" />
        <path d="M9 29.2 l1.4 2.4 l1.4 -2.2 M13.8 30 l1.4 2.3 l1.4 -2.1" fill="#ffffff" />
      </>
    ),
  },
  {
    id: "knight",
    name: "Knight",
    art: (
      <>
        <circle cx="24" cy="24" r="24" fill="#141824" />
        <path d="M24 3 C29 4 32 7 32.5 11.5 L27 12.5 C27 8.8 25.8 6 24 3 Z" fill="#7c5cff" />
        <path d="M24 3 C20 5 18 8.2 18.5 12.5 L23 12.5 C23 8.8 23.5 5.5 24 3 Z" fill="#9d85ff" />
        <path d="M13 16 C13 10 18 7 24 7 C30 7 35 10 35 16 L35 30 C35 35 30 39 24 39 C18 39 13 35 13 30 Z" fill="#8b98ad" />
        <path d="M17 18 L31 18 L31 31 C31 34.5 28 37 24 37 C20 37 17 34.5 17 31 Z" fill="#aeb9cc" />
        <rect x="23" y="7.5" width="2" height="10" fill="#6b7688" />
        <rect x="18.5" y="21.5" width="11" height="2.6" rx="1.3" fill="#0d1017" />
        <rect x="13" y="28.5" width="22" height="1.6" fill="#ffc93c" opacity="0.85" />
        <circle cx="21" cy="33" r="1" fill="#39445c" />
        <circle cx="24" cy="34" r="1" fill="#39445c" />
        <circle cx="27" cy="33" r="1" fill="#39445c" />
      </>
    ),
  },
];

export function avatarById(id: string | undefined): AvatarDef {
  return AVATARS.find((a) => a.id === id) ?? AVATARS[0]!;
}

// The player's avatar disc: conic ring in the chosen color around the
// illustrated face — the same ring treatment the old monogram discs
// used, so standings rows stay recognizable at a glance.
export function AvatarFace({
  avatarId,
  ring,
  size = 44,
  gold = false,
}: {
  avatarId: string;
  ring?: string; // ring hex; defaults to lime
  size?: number;
  gold?: boolean;
}) {
  const avatar = avatarById(avatarId);
  const ringColor = gold ? "#ffc93c" : (ring ?? "#c6f135");
  const inner = size - 6;
  return (
    <span
      aria-hidden
      className="avatar-alive grid shrink-0 place-items-center rounded-full"
      style={{
        width: size,
        height: size,
        background: `conic-gradient(from 210deg, ${ringColor}, ${ringColor}88, ${ringColor})`,
        boxShadow: gold
          ? "0 0 18px rgba(255,201,60,0.45)"
          : `0 0 12px ${ringColor}44`,
      }}
    >
      <svg
        width={inner}
        height={inner}
        viewBox="0 0 48 48"
        className="block rounded-full"
        role="img"
        aria-label={avatar.name}
      >
        {avatar.art}
      </svg>
    </span>
  );
}

// ---------- bot rival avatars (seeded by name, stable) ----------
// FNV-1a hash of the rival's name picks the avatar and ring. Pure
// function of the name, so a rival wears the same face on every
// reload and every screen. The six league rivals are verified
// distinct (checked at build time against this catalog).

function hashName(name: string): number {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// The six league rivals must all wear DIFFERENT faces: assign in
// league order, probing forward from each name's hash slot until a
// free avatar is found. Deterministic — the same assignment on every
// load. Any other name (a custom duel opponent) uses its raw hash.
const RIVAL_AVATAR: Record<string, AvatarId> = (() => {
  const league = ["Nova", "BearTrap", "KasKing", "SteadyEddie", "PixelPete", "HodlQueen"];
  const used = new Set<number>();
  const map: Record<string, AvatarId> = {};
  for (const name of league) {
    let idx = hashName(name) % AVATARS.length;
    while (used.has(idx)) idx = (idx + 1) % AVATARS.length;
    used.add(idx);
    map[name] = AVATARS[idx]!.id;
  }
  return map;
})();

export function botAvatarId(name: string): AvatarId {
  return RIVAL_AVATAR[name] ?? AVATARS[hashName(name) % AVATARS.length]!.id;
}

export function botRingHex(name: string): string {
  return RING_COLORS[hashName(`${name}·ring`) % RING_COLORS.length]!.hex;
}

// ---------- Trader Level treatment on the player's avatar ----------
// The level is identity, so it rides the avatar itself: a progress
// ring around the Profile card's avatar (progress toward the next
// Trader Level, drawn from the server's derived XP), and a small
// level-number badge on the avatar everywhere else it renders (app
// bar, standings, VS screens). Both are pure presentation of the
// server's getTraderLevel numbers — nothing here computes XP.

// A circular progress ring (lime arc on a slate track) wrapped
// around whatever avatar it is given. `size` is the OUTER size; the
// child avatar renders centered inside the ring.
export function LevelRing({
  progress,
  size,
  children,
}: {
  progress: number; // 0..1 toward the next level
  size: number;
  children: ReactNode;
}) {
  const stroke = 4;
  const r = size / 2 - stroke / 2 - 1;
  const c = 2 * Math.PI * r;
  const p = Math.min(1, Math.max(0, progress));
  return (
    <span
      className="relative inline-grid shrink-0 place-items-center"
      style={{ width: size, height: size }}
      aria-hidden
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="absolute inset-0"
        style={{ transform: "rotate(-90deg)" }}
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="var(--surface3)"
          strokeWidth={stroke}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="var(--accent)"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - p)}
          style={{
            transition: "stroke-dashoffset 500ms cubic-bezier(0.22, 1, 0.36, 1)",
            filter: "drop-shadow(0 0 5px rgba(198,241,53,0.45))",
          }}
        />
      </svg>
      {children}
    </span>
  );
}

// The player's avatar with its Trader Level badge: the level number
// in a lime disc at the disc's lower-right edge — the same badge the
// Profile card has always worn, now fed by the real XP level and
// shown in every spot the avatar renders. Bots never get one (they
// have no XP record). `level` null (level still loading) renders the
// plain avatar, so no wrong number ever flashes.
export function AvatarWithLevel({
  avatarId,
  ring,
  size = 44,
  level,
  gold = false,
}: {
  avatarId: string;
  ring?: string;
  size?: number;
  level: number | null;
  gold?: boolean;
}) {
  if (level == null) {
    return <AvatarFace avatarId={avatarId} ring={ring} size={size} gold={gold} />;
  }
  const badge = size >= 64 ? 24 : size >= 44 ? 19 : size >= 36 ? 16 : 14;
  const font = size >= 64 ? 12 : size >= 44 ? 10 : size >= 36 ? 9 : 8;
  return (
    <span
      className="relative inline-grid shrink-0 place-items-center"
      style={{ width: size, height: size }}
    >
      <AvatarFace avatarId={avatarId} ring={ring} size={size} gold={gold} />
      <span
        className="mono absolute grid place-items-center rounded-full bg-[var(--accent)] font-black text-[var(--accent-ink)]"
        style={{
          width: badge,
          height: badge,
          fontSize: font,
          right: -2,
          bottom: -2,
          boxShadow: "0 0 10px rgba(198,241,53,0.5), 0 0 0 2px var(--bg)",
        }}
        aria-hidden
      >
        {level}
      </span>
    </span>
  );
}
