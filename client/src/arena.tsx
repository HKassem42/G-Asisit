// Modern Arena pass (2026-12-19, Kass approved; Muse+Claude plan).
// Depth, light, material — not more motion. This module owns:
//  - ArenaBackdrop: one painted 2.5D arena per tab (CSS gradients +
//    ~3% grain, back wall + floor, ambient light breathing with the
//    real BTC direction, capped dust particles on Battle only).
//  - Sound: opt-in, mute-first, persisted. ZzFX (MIT, no sound
//    files), 4 cues only — fill, lead change, win, title bell.
//    Never before a user gesture; silent under reduced motion.
import { useEffect, useRef, useState } from "react";

export type ArenaTab = "home" | "battle" | "trade" | "league" | "more";
export type BtcDirection = "up" | "down" | "flat";

// Deterministic dust motes (no randomness in the arena): fixed
// positions/delays, capped at 14, Battle only, transform/opacity.
const MOTES = [
  { left: "8%", top: "22%", size: 3, delay: "0s", dur: "11s" },
  { left: "18%", top: "58%", size: 2, delay: "-3s", dur: "13s" },
  { left: "27%", top: "34%", size: 2, delay: "-6s", dur: "10s" },
  { left: "36%", top: "70%", size: 3, delay: "-2s", dur: "14s" },
  { left: "44%", top: "18%", size: 2, delay: "-8s", dur: "12s" },
  { left: "52%", top: "48%", size: 2, delay: "-4s", dur: "11s" },
  { left: "60%", top: "28%", size: 3, delay: "-7s", dur: "13s" },
  { left: "67%", top: "64%", size: 2, delay: "-1s", dur: "10s" },
  { left: "74%", top: "40%", size: 2, delay: "-5s", dur: "12s" },
  { left: "81%", top: "20%", size: 3, delay: "-9s", dur: "14s" },
  { left: "87%", top: "55%", size: 2, delay: "-2.5s", dur: "11s" },
  { left: "93%", top: "32%", size: 2, delay: "-6.5s", dur: "13s" },
  { left: "13%", top: "80%", size: 2, delay: "-4.5s", dur: "12s" },
  { left: "90%", top: "78%", size: 3, delay: "-7.5s", dur: "10s" },
] as const;

export function ArenaBackdrop({
  tab,
  direction,
}: {
  tab: ArenaTab;
  direction: BtcDirection;
}) {
  // Pause every ambient animation while the page is hidden
  // (off-screen = no work, no battery).
  const [hidden, setHidden] = useState(
    () => typeof document !== "undefined" && document.hidden,
  );
  useEffect(() => {
    const onVis = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  return (
    <div
      aria-hidden
      data-arena-tab={tab}
      data-arena-dir={direction}
      className={`arena-backdrop${hidden ? " arena-paused" : ""}`}
    >
      <div className="arena-wall" />
      <div className="arena-ambient" />
      <div className="arena-floor" />
      {tab === "battle"
        ? MOTES.map((m, i) => (
            <span
              key={i}
              className="arena-mote"
              style={{
                left: m.left,
                top: m.top,
                width: m.size,
                height: m.size,
                animationDelay: m.delay,
                animationDuration: m.dur,
              }}
            />
          ))
        : null}
      <div className="arena-grain" />
    </div>
  );
}

// ---------- sound (opt-in, mute-first) ----------

const SOUND_KEY = "ptl:sound-enabled";
const SOUND_EVENT = "ptl:sound-changed";
let userGestured = false;
if (typeof window !== "undefined") {
  const mark = () => {
    userGestured = true;
  };
  window.addEventListener("pointerdown", mark, { passive: true });
  window.addEventListener("keydown", mark);
}

export function soundEnabled(): boolean {
  try {
    return window.localStorage.getItem(SOUND_KEY) === "1";
  } catch {
    return false;
  }
}

export function setSoundEnabled(on: boolean): void {
  try {
    window.localStorage.setItem(SOUND_KEY, on ? "1" : "0");
  } catch {
    // Storage unavailable: the toggle still works for the session
    // through the change event below.
  }
  window.dispatchEvent(new CustomEvent(SOUND_EVENT, { detail: on }));
}

export function useSoundEnabled(): boolean {
  const [on, setOn] = useState<boolean>(() => soundEnabled());
  useEffect(() => {
    const onChange = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      setOn(typeof detail === "boolean" ? detail : soundEnabled());
    };
    window.addEventListener(SOUND_EVENT, onChange);
    return () => window.removeEventListener(SOUND_EVENT, onChange);
  }, []);
  return on;
}

export type SoundCue = "fill" | "lead" | "win" | "bell" | "reaction";

// ZzFX parameter sets (volume, randomness=0, frequency, attack,
// sustain, release, shape, shapeCurve, slide, deltaSlide,
// pitchJump, pitchJumpTime, ...). Four cues, nothing else.
const CUES: Record<SoundCue, number[]> = {
  // Short filled-order tick, pitch steps up.
  fill: [0.5, 0, 660, 0.01, 0.06, 0.12, 1, 1.8, 0, 0, 220, 0.02],
  // Lead change: two-note rise.
  lead: [0.45, 0, 523, 0.01, 0.08, 0.18, 1, 1.6, 0, 0, 392, 0.06],
  // Duel win: brighter, longer.
  win: [0.6, 0, 784, 0.01, 0.12, 0.35, 1, 1.4, 0, 0, 523, 0.09],
  // Title bell: sine ring.
  bell: [0.7, 0, 1046, 0.005, 0.25, 0.6, 0, 1],
  // Avatar reaction: soft speech-bubble pop.
  reaction: [0.35, 0, 520, 0.005, 0.05, 0.1, 1, 1.8, 0, 0, 180, 0.03],
};

let zzfxFn: ((...params: number[]) => unknown) | null = null;

export function playCue(cue: SoundCue): void {
  if (!userGestured || !soundEnabled()) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const fire = () => {
    try {
      zzfxFn?.(...CUES[cue]);
    } catch {
      // Audio unavailable: sound is garnish, never a blocker.
    }
  };
  if (zzfxFn) {
    fire();
    return;
  }
  void import("zzfx")
    .then((mod) => {
      zzfxFn = mod.zzfx as (...params: number[]) => unknown;
      fire();
    })
    .catch(() => undefined);
}

// Lead-flip juice hook (real + practice duels): bump/flash state
// on a real lead change, at most once per 5s, with the lead cue.
export function useLeadFlip(
  leader: "you" | "opp" | null,
  duelKey: number | string,
): { side: "you" | "opp"; key: number } | null {
  const [flip, setFlip] = useState<{ side: "you" | "opp"; key: number } | null>(null);
  const prevRef = useRef<{ duelKey: number | string; leader: "you" | "opp" | null } | null>(null);
  const lastAtRef = useRef(0);
  useEffect(() => {
    if (leader == null) return;
    const prev = prevRef.current;
    prevRef.current = { duelKey, leader };
    if (!prev || prev.duelKey !== duelKey || prev.leader == null || prev.leader === leader) return;
    const nowMs = Date.now();
    if (nowMs - lastAtRef.current < 5000) return;
    lastAtRef.current = nowMs;
    setFlip({ side: leader, key: nowMs });
    playCue("lead");
  }, [leader, duelKey]);
  return flip;
}
