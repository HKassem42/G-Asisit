# Data Plan

## Edit 2026-12-19 — Coinbase candle connection fix (Trade chart empty under a live price)
- Diagnosis (observed 2026-12-19 ~12:04 PM ET): Kass's Trade tab showed LIVE + a price but "Couldn't reach Coinbase for candles" with HIGH/LOW/VOLUME "—". Direct probes: `https://api.coinbase.com/v2/prices/BTC-USD/spot` → 200 ($47,209.34); `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=3600` → 503 `{"message":"Coinbase Exchange is currently under maintenance…"}` (ticker and book on that host also 503). Spot and candles were on different Coinbase hosts, so the price stayed live while every candle consumer (chart, Pattern Hunter/Library, Setup, Daily Pick settlement, Bar Replay) starved. A failed candle fetch also cached as ok:false data with no auto-retry.
- Fix: one shared server fetcher `fetchBtcCandlesPage` — Coinbase Advanced Trade public market candles primary (`https://api.coinbase.com/api/v3/brokerage/market/products/BTC-USD/candles?start=<epoch>&end=<epoch>&granularity=ONE_HOUR|SIX_HOUR|ONE_DAY`, no key; verified 200 for 1h/6h/1d, 300-candle pages, and a 2021 historical window; ≥350 candles/request refused with 400 so the span is clamped), Exchange candles as fallback when it recovers. Same BTC-USD market, same row shape; 8s timeout per attempt; both hosts down still returns null/ok:false — candles are never invented. `fetchBtcCandlesWindow` and `getBtcCandles` both route through it, so every candle consumer heals together. The order-book sheet has no public Advanced Trade equivalent (product_book 404) and keeps its honest Exchange-only failure state.
- Client: `useCandles` re-asks every 15s while the last fetch is ok:false or stale; the chart fallback box gains a "Retry connection" button (the existing refresh button already refetched). HIGH/LOW/VOLUME already derive from the fetched candles and populate once candles land. No stored data, wallet, positions, or duels touched.
- Claude consult applied (2026-12-19, note in goals/project-g-board/hidden_files): failures are typed, not a catch-all — the fallback message names the real reason per host (HTTP status / unreachable / empty / unexpected shape); one quick server retry only for transient network/429/5xx, never 4xx; last good candles are cached in server memory per range+limit and, if Coinbase then fails, served labeled stale with fetch time (chart banner + `stale`/`fetched_at` in the response) while the client keeps retrying — never passed off as live, never invented.

## Edit 2026-12-18 — Nightly upgrade 2 of 3: Saved Chart Templates + Candle Themes (Trade)
- Entry: ONE neutral "Templates" pill (layers icon) beside Patterns/Read on the Trade chart card opens one sheet (presets, saved templates, save-current, candle themes). No new tab/block; locked look, chip families, coin economy untouched; applying never places an order.
- Presets keep the player's tuned numbers and switch membership + oscillator pane only, membership printed from live settings in the sheet: Trend = EMA + VWAP + Fib on, BB off, RSI pane; Momentum = RSI pane, all overlays off (chart shows ONE pane, so MACD/Stoch stay one tap away on their chips — printed); Levels = BB + Fib on, EMA/VWAP off, Stoch pane (Volume Profile is a Read sheet, not a chip — printed).
- Saved templates: migration 0031 `chart_templates` (name unique case-insensitively via lower(name) index, full indicator-settings JSON incl. periods/VWAP anchor+bands/Fib lookback/oscillator/ATR) + `player_profile.candle_theme`. Actions getChartTemplates / saveChartTemplate (name required/trimmed/max 32, max 5, duplicate name overwrites — stated in sheet, 6th distinct refused with reason) / deleteChartTemplate / setCandleTheme. Applying (preset or saved) swaps the whole settings object and persists via the existing serialized updateIndicatorSettings queue, so chips/labels/pane/numbers switch together and survive reload.
- Candle themes (Trade MarketChart candles + Heikin-Ashi only; Line, indicator lines, gutter tags, pane, buttons/tabs/cards unchanged): Classic locked lime #c6f135/red #ff5252 solid; Blue/Orange #2f7bff/#ff8a1e solid; Hollow/Solid neutral #eef1f6 hollow-up/solid-down. Persisted server-side on the player card; chart aria-label names the active non-classic theme.
- No external source added: indicators still compute from real Coinbase candles exactly as before; templates/themes are player chart state only.


## Edit 2026-12-16/17 — Nightly upgrade 1 of 3: Weekly Division Ladder (League)
- Entry: ONE League row (medallion + "Bronze Division" + rank/pts/finished + projected-move pill) under Standings/Head-to-head, opening the division sheet; rendered hex medallion (`DivisionMedallion3D`, objects.tsx) also rides the standings "You" row and the Profile player-card chip row (+ back-face Division stat). No new tab/block, locked look unchanged.
- Rules (pure `server/src/divisionLogic.ts`): Mon 12:00 AM–Sun 11:59 PM Detroit league week (duel belongs to its Detroit completion day); Bronze→Silver→Gold→Sapphire→Ruby→Diamond, start Bronze, one move/week max; weekly points = sum of best 5 finished-duel scores (final score stamped on the duel), counted + uncounted scores printed per row; table = Kass + 6 labeled BOT house rivals, bot points only from real finished duels vs Kass (no bot-vs-bot ever; unplayed bot = 0; non-league opponent counts in Kass's row only, named); green promotion zone top 2 / red demotion zone bottom 2 drawn on the table; bots never take a slot; only Kass moves, only with ≥3 finished duels (quiet week holds, stated; Bronze floor / Diamond ceiling hold); live/void excluded and counted in sheet; dead tie goes to Kass over a house rival (printed).
- Storage/judging: migration 0030 `division_state` (id=1, division + anchor_week_key = first week ever read, so no retroactive judging) + `division_history` (unique week_key). `getDivisionState` lazily judges every elapsed week since anchor oldest-first; each history insert + division update land in one `db.batch`, so concurrent loads apply a week-end move exactly once (loser rolls back, re-reads). Dated history rows ("Week of Dec 7 — Gold, promoted") with rank/points/finished snapshot. No coins move.
- Verification: pure-logic harness 27/27 (week keys, best-5 cap with 6th duel, bot-only-vs-Kass, promotion rank1/rank2, demotion rank7, quiet/middle/floor/ceiling holds, void/live/other-week exclusion, non-league, null score, fresh-week tie). Sandbox staging (invoke + probe copies only, simulated weeks anchored Mon Oct 26): Oct 26 promotion 350 pts (90+80+70+60+50, 40 uncounted) Bronze→Silver; Nov 2 quiet hold (2 duels, 198 pts); Nov 9 demotion #7/50 Silver→Bronze; then real-record weeks Nov 16 promotion 265 and Dec 7 promotion 174.1 with quiet holds between — 4 concurrent reads + reopen judged 7 weeks exactly once, final Gold, 7 history rows. In-game 390px probe: League row → sheet (Bronze quiet-week hold on the real record; staged Gold/350/on-pace-Sapphire with counted scores), zones + counting rule + history seen, sheet closes cleanly, badge on standings row + Profile card unclipped, zero console errors, zero overflow/clipping in division frames (pre-existing sr-only "Custom coin amount" label + VP bucket span 3px truncation noted, untouched).
- Volume Profile 1M gap attempt (sandbox, observed): Trade → 1M → Read My Chart → Volume Profile showed POC $59,746.86, VAH $65,383.29, VAL $45,911.99, 720 closed hourly candles Nov 17 12:00 AM–Dec 17 12:00 AM ET, 608,711.59 BTC, POC bucket 66,170.01 BTC/10.9%, VA 78.3%, latest closed $44,962.14. Direct Coinbase hourly fetch (3 chunks, same window) recomputed every figure exactly.
- Production untouched: The Commissioner/Detroit, wallet 95, ledger 24 rows, position 0.01853361 BTC, 7 duels before (sandbox baseline) and after (durable `app.db` sha256 f90d30b2… and mtime 2026-12-16 05:45 UTC unchanged; audit durable division_state 0). Daily Pick settlement happened only inside audit/probe sandbox copies (wallet pill 105 there). Nothing deployed.

## Edit 2026-12-16 — URGENT money-path fix: Daily Pick settlement exactly-once
- Bug (found in the 2026-12-16 nightly verification, sandbox only): `settleDueDailyPicks` paid the wallet + ledger BEFORE stamping `settled_at`, with no conditional claim, so concurrent loads (desktop + mobile) could both see the due Dec 12 pick unsettled and pay +10 twice (probe sandbox showed wallet 115, two identical "Daily pick settled +10" rows). Production still holds that pick due and unsettled (wallet 95, ledger 24) and must pay exactly +10 once on Kass's next open.
- Fix (`server/src/actions.ts` only, no schema/migration, no client change): claim first, pay second. One conditional update stamps reference/settlement prices, outcome, correct, reward, and `settled_at` only `WHERE id = ? AND settled_at IS NULL`, with `.returning({id})`; only the call whose claim returned the row pays, via one `db.batch` of an atomic balance increment (`balance + reward`, never read-modify-write) and the single `daily_pick` ledger row. A losing concurrent call claims nothing, pays nothing, writes no ledger row, and its caller re-reads the winner's settled state. Miss still pays 0 and writes no ledger row. Pick rules, noon lock, prices, and the 10-coin amount unchanged; locked look untouched.
- Sandbox verification (production copy; `getDailyPick` never called on production): baseline wallet 95, ledger 24 rows, zero `daily_pick` rows, Dec 12 UP pick due/unsettled. Four concurrent `getDailyPick` calls all returned the settled pick (UP, correct, $47,552.13 → $48,089.01, reward 10); wallet 95 → 105 exactly once, ledger 24 → 25 with exactly one `daily_pick` row (+10). Three more parallel calls (reopen/reload) paid nothing; the audit's concurrent desktop+mobile loads also left wallet at 105 with one settlement row in Activity. Deterministic interleaving harness (artifact's real schema + the same claim statements, both claimants read unsettled first): win — claimant A paid, B paid nothing, balance 105, 1 ledger row, reopen claimant C paid nothing; miss — A settled once (correct 0, reward 0), B settled nothing, no ledger row, balance unchanged. (Miss staged in the harness because the sandbox record holds no due miss; `db.batch` itself was exercised by the sandbox calls.)
- In-game at 390px (probe, sandbox): Daily Direction Pick sheet clean — wallet pill 105, "Dec 12 — you called UP · +10 coins" once in history, today's UP/DOWN pick open, zero console errors, zero overflow; only clipped node is the pre-existing app-bar "Trader · Level 3 · MMR 1075" truncation, untouched.
- Production untouched: The Commissioner/Detroit, wallet 95, ledger 24 rows, 7 duels, 6 trades, BTC qty 0.01853361 before (brief + sandbox-copy baseline) and after (audit durable rows: daily_picks 1, duels 7; `app.db` mtime 2026-12-16 05:45 UTC, before this edit). Nothing deployed.

## Edit 2026-12-13/14 — Nightly upgrade 1 of 3: ATR Risk Planner (Trade)
- Entry: ONE violet chart-intelligence pill inside the Read My Chart sheet header, directly under Timeframe Check (Trade → Read → ATR Risk Planner), labeled with the live ATR period. The brief's chip-row placement was rejected on the same observed evidence as Timeframe Check: at 390px the indicator/action chips already wrap three lines and the legend beneath reserves violet for chart type, so the brief's stated fallback (Read sheet header, next to Timeframe Check) was used. Chip row and Kass's 2026-12-11 chip color rules untouched; upgrades 2–3 of tonight not duplicated (Timeframe Check and Streak Calendar already shipped earlier tonight).
- Data: real Coinbase data only — 300 hourly candles via the existing getBtcCandles action (range 24H = 3600s granularity server-side; the 300 is the candle-count limit, not seconds) plus the live spot via getBtcSpot, fetched only while the sheet is open, refetched on open, Refresh pill in-sheet, spot re-read every 15s while open. ATR is Wilder-smoothed over CLOSED hourly candles only (forming hour excluded, stated with as-of close time + candle count): true range max(H−L, |H−prevClose|, |L−prevClose|), first ATR = mean of first `period` TRs, then (ATR·(period−1)+TR)/period.
- Math: stop = live − multiplier·ATR; 1R/2R mirror the stop distance above live; whole-coin buy size = floor(riskBudget · livePrice / stopDistance) (a coin buys 1/livePrice BTC, so a stopDistance fall loses stopDistance/livePrice of each coin in), capped at the free wallet with a labeled CAPPED AT YOUR WALLET state showing the uncapped formula size and the actual stop-out loss at the capped size. Risk budget choice (builder's, stated in-sheet): flat coins, default 10. Settings — ATR period (default 14, 2–100), multiplier (default 1.5×, 0.5–3.0×), risk budget (default 10, 1–1000) — persist in the existing indicator-settings JSON via updateIndicatorSettings (no migration; stored profiles load the factory plan), adjust-and-save through the same serialized save as indicator switches. While the sheet is open the red STP stop and lime 2R target draw on the chart with gutter tags (always in scale, de-collided tags, chart aria names both levels); closing removes them. Honest line in-sheet: ATR measures how much BTC has been moving, not which way; the planner sizes the trade, it does not pick it; no order placed, no coins moved, bracket flow named as where the stop becomes real.
- In-game verification at 390px (probe, sandbox only; wallet 115 free throughout, no order/coins moved, zero console errors, zero overflow/clipping in planner frames): Trade → Read (violet Timeframe Check + ATR Risk Planner ATR(14) pills stacked clean) → ATR Risk Planner showed "BTC typically moves about $391.03 an hour right now", ATR(14) $391.03 · 0.83% of live $47,259.06, as of Dec 13 11:00 PM ET, 299 closed hourly candles Wilder; size 115 coins CAPPED AT YOUR WALLET (formula 805), stop $46,672.5 (−$586.55), 1R $47,845.61, 2R $48,432.16, stop-out ≈1.43 coins. Independent recompute from a direct Coinbase hourly fetch (closed only, Wilder) matched ATR $391.03 / 0.83% / stop / 1R / 2R / formula size to the cent/coin. Multiplier 1.5→2.0×: distance $782.07, stop $46,574.55, 1R $48,138.68, 2R $48,920.75, formula 605, capped risk 1.90 — exact formula. Risk budget 10→1: uncapped 60 coins, stop-out 0.99 of the 1-coin budget, cap label gone. Period 14→15: ATR $391.03→$387.92 (distance $775.83 at 2.0×) — parameter genuinely recomputes. Restoring 14 / 1.5× / 10 returned formula 806 capped 115 (live-price drift only). Chart aria while open named "ATR planner levels: stop … 2R target …" and the scale included both; after Close the chart low returned to $46,956 with no ATR levels. Production record untouched (Daily Pick lazy settlement never triggered via API); nothing deployed.
- Gap attempts (sandbox, not claimed closed): gap 15 (Read My Chart sheet scroll to bottom) — probe scroll on the sheet produced byte-identical frames (inner-sheet wheel still unreachable); lowest rows confirmed via accessibility tree only, gap stays open. Gap 16 (Analyst Setup stop line on 7D) — copied today's Setup (short, entry $47,262.85–$47,454.45, stop $47,927.84, target $47,096.2; STP 47,928 tag seen on 24H), switched to 7D: ENT 47,454 and TGT 47,096 tags observed, STP tag NOT observed in the 7D frame (scale stretched by AVG entry $64,663 + BB), so gap 16 stays open; copied setup removed after. Planner sheet's own bottom rows (honest line) likewise aria-confirmed, not photographed, same probe scroll limit.

## Edit 2026-12-13 — Nightly upgrade 3 of 3: Streak Calendar Heatmap (Home flame)
- Entry: tapping the Home streak flame now opens the Streak calendar sheet (one `streak` kind on the single detailSheet state; also reachable from the Daily quests sheet's streak card and League Activity streak entries — one implementation, no new Home rows or blocks, Profile untouched). The sheet's Daily quests button returns to quest claims + freeze buyback, so nothing the flame used to reach is lost. League Power Rankings, Timeframe Check, and the Dec 12 duel work untouched.
- Server: ONE new read-only action `getStreakCalendar` (no migration, no writes — opening/tapping moves no coins and consumes/records no freeze). `computeStreak` now also returns its exact counted day keys + any virtual (covered but unrecorded) freeze day; the calendar reads it with applyAutoFreeze=false, so the lit current-run days are the flame's own walk and counted_current === current_streak by construction. Day status: played = BTC trade or duel entered that Detroit day (the flame's rule); frozen = recorded streak_saves day or the one covered head gap (sky + shield, visually distinct); missed; today-pending (gold ring); future (dim, disabled); before-record (dim, honest label). Best streak = longest consecutive counted run in the whole record, never below the current number (an at-risk count spans its unsaved gap), with best-run end date or "this run is your best yet". The counting rule is stated in-sheet, including that quests/Pattern Hunter/Daily Pick fill detail + heat but never count alone.
- Detail + heat: each day's one line is derived server-side from trades, duels entered/won/lost, quest claims, Pattern Hunter rounds answered/correct, the Daily Pick call + settlement, freeze saves, and net ledger coins (starter grant named as such); a day with nothing says so plainly. The 12-week heat strip (Monday weeks, 84 cells ending the current week) intensity = trades + duels entered + quest claims + quiz rounds answered + Daily Pick + ledger moves that day, levels 0–4. Month and heat cells are both tappable (future disabled) and select the same detail line.
- Sandbox hand-check (action-level, before visual audit): today Dec 13 2026 Detroit; current 1 = counted 1 (Dec 12 played, in-current; Dec 13 today-pending; Dec 1–11 missed; Dec 14–31 future); best 2, best run ended Nov 17 (Nov 16–17 played), independent of current; Dec 12 detail "Entered 3 duels, won 2 duels, lost 1 duel, 2 quests claimed, Pattern Hunter 0/3 correct, Daily Pick UP correct (+10 coins), net +95 coins"; record starts Oct 19 (500-coin starter grant). No freeze-save days exist in the real record (streak_saves = 0), so a frozen cell could not be observed in-game — open gap, not assumed; the sky+shield frozen rendering and virtual-freeze lighting are code-path only until a real freeze lands. In-game verification at 390px (probe, sandbox only): tapped flame ("Streak: 1 day") → calendar showed Current 1 day / Best 2 days ("Best run ended Nov 17"), "1 counted day in this run — the same number as your flame", Dec 1–11 missed, Dec 12 solid lime, Dec 13 gold-ringed today, Dec 14–31 dim + disabled (node enabled=false), "Weekly freeze ready"; tapped Dec 12 → "Dec 12 — Entered 3 duels, won 2 duels, lost 1 duel, 2 quests claimed, Pattern Hunter 0/3 correct, Daily Pick UP correct (+10 coins), net +95 coins · PLAYED · COUNTED IN THIS RUN"; tapped Dec 5 → "Nothing on the record — no trade, duel, quest, quiz, or Daily Pick · MISSED"; scrolled to the 12-week heat strip (Sep 21 – Dec 13, bright Nov 17 + Dec 12, counting rule stated in full) and tapped the Nov 17 heat cell → "Nov 17 — 5 BTC trades, entered 3 duels, won 3 duels"; Daily quests & freeze → quest sheet intact (1-day streak, freeze still ready, Streak calendar button back), reopened calendar and closed clean. Wallet/flame unchanged through every tap (105 free sandbox coins incl. the Dec 12 pick's +10 lazy settlement, bankroll 971, flame 1); zero console errors, zero text issues, zero horizontal overflow in the sheet frames (the only clipped node is the pre-existing app-bar "Trader · Level 3 · MMR 1075" truncation, untouched by this edit). Production record untouched; nothing deployed.

## Edit 2026-12-13 — Nightly upgrade 2 of 3: Timeframe Check (multi-timeframe confluence)
- Entry: ONE violet pill inside the Read My Chart sheet header (Trade → Read → Timeframe Check). The brief's chip-row placement was rejected on observed evidence: at 390px the indicator/action chips already wrap four lines and the legend directly beneath reserves violet for chart type, so a violet pill there would crowd the row and break Kass's 2026-12-11 color language. The brief's stated fallback (Read sheet header) was used instead. Chip row, League Power Rankings, and the Dec 12 duel work untouched.
- Data: real Coinbase hourly candles only, via the existing getBtcCandles action — limit cap raised 800 → 3,600 (150 days) so Detroit-day buckets give EMA50 and RSI(100) real daily history; deep paging now fetches the same tiled 300-candle windows four at a time (values byte-identical before/after, observed in-game). Nothing stored; recomputed on every open, refetch forced on open, Refresh pill in-sheet.
- Math (client, game's own emaSeries/rsiSeries): CLOSED candles only — forming hour, current 4H bucket, and today's Detroit day excluded, stated in-sheet with the as-of close time. 4H buckets start 00/04/08/12/16/20 UTC; 1D buckets Detroit midnight-to-midnight (23/25h DST days at real length); only complete buckets count; both anchors + candle counts stated for hand-checking. Per timeframe: EMA 9/21/50 ordering with values, RSI at the player's live period (label always carries it), score −2…+2 = trend point (full stack price>EMA9>EMA21>EMA50 = +1, mirror −1, mixed 0) + momentum point (RSI vs 50). Rows sum to −6…+6 plain-words headline + "alignment is not a promise… can flip on the next closed candle."
- In-game verification at 390px (probe, sandbox only): Trade → Read → Timeframe Check showed +3 "Leaning up — 1H up, 4H up, 1D flat", as of Dec 13 12:00 AM ET; 1H Stacked up +2 (Price>EMA9>EMA21>EMA50, $47,900.57/$47,769.23/$47,602.90, RSI(3) 81.2, 3,599 closed), 4H Mixed +1 (EMA50>Price>EMA9>EMA21, RSI(3) 68.4, 899), 1D Stacked down 0 (EMA50>EMA21>EMA9>Price, RSI(3) 55.5, 149). Independent recompute from a direct Coinbase hourly fetch (closed only, same anchors) matched every figure. RSI period changed 3→14 in settings (sandbox), re-opened: RSI(14) 60.7/52.1/32.5, scores +2/+1/−2, +1 "Mixed — 1H up, 4H up, 1D down — they disagree" — also matching the independent recompute; restoring RSI(3) returned a byte-identical frame. No order placed, no coins moved (wallet 95, 6 trades, settings restored exactly); zero console errors, zero clipped text, zero horizontal overflow. Production record untouched; nothing deployed.

## Edit 2026-12-12/13 — App-feel Stage 2 of 3 (A3 depth + A4 motion + A6 type + A1 in-artifact; Kass: "Approve all of it — build in your order")
- Source: Claude brainstorm spec `~/workspace/goals/project-g-board/hidden_files/claude-duel-clarity-critique-2026-12-12.md`. Stage 1 (D1–D7) shipped first; this edit is depth/motion/type only — no server, schema, migration, economy, or data change. Stage 3 (A2 rendered 3D objects + A5 per-tab moments) NOT built here.
- A3 Four layers, one light: back layer radial-gradient(120% 55% at 25% -10%, rgba(124,92,255,.14), transparent 60%) over #050507, fixed to the phone column, translated at 0.3x scroll via rAF (transform only). Cards merged to two styles — standard (.card-lit + glow-* hue edges) and hero (.hero-wash/.purple-card/.gold-wash/.hero-glow-*, violet identity kept) — edge light white 14% top fading to 4% bottom, inset 0 -16px 24px rgba(0,0,0,.22) bottom shade, all card gradients 160deg. Glass ONLY on header + bottom tab bar: rgba(13,16,23,.74), blur 24px, saturate 160%, hairline white 10% (the only 2 blurred layers; scoreboard inside the header keeps its solid surface so no glass sits behind numbers). Sheets radius 28; while any sheet is open the screen behind (header+main wrapper) shrinks to scale 0.94 around the viewport centre inside a 24px rounded 60%-black frame; sheets render in a body portal so the shrink never traps/scales them. One-glow-per-screen discipline kept; no moving gradients behind charts.
- A4 Five motions (reduced motion = fades/instant): (1) room card grows into its sheet — tap captures the card rect, FLIP spring stiffness 300/damping 30, sheet content fades in after 120ms. (2) Sheet follows the finger — shared useSheetDrag on all three sheet shells (detail/indicator/avatar): handle drag tracks 1:1, release past 35% of sheet height or flick >600px/s dismisses from the finger's spot, else springs back 300/30 carrying flick velocity; backdrop/Escape/close + shared scroll lock unchanged. (3) VS avatars travel 450ms cubic-bezier(.32,.72,0,1), settling scale 1.08→1. (4) Exposure tap chip arcs button→chart in 300ms; buttons spring back (400/22 overshoot bezier, fast press). (5) Coins fly to the wallet — 10 coins, 600ms, 40ms apart, wallet pill bumps scale 1.08 on landing — wired ONLY to real gains: duel-win transition, quest claim (from the Claim tap), pattern-hunter payout (reward>0, from the answer tap), daily-pick payout (settled-correct row appearing in-session; first read seeds, no retroactive flight). Tab change: 8px slide in travel direction + 200ms fade; stagger-in first visit per session per tab only; max 1 looping animation per screen (room-card/range live dots made static).
- A6 Type/icons: units at 55% size in --dim on the baseline (bankroll coins, room pots, replay pts, scoreboard pts, BTC $/cents); letter-spacing -0.03em at 40px+ (hero/score numbers), -0.01em at 24px/header title, body none; 32px screen title atop each tab shrinking into the glass header as 17px on scroll (identity crossfades out); line icons 2px rounded stroke; bottom tab icons full color untouched.
- A1 in-artifact: launch screen #050507 with coin placeholder from first paint (no white flash, React replaces it); tabs switch instantly KEEPING each tab's scroll (this was NOT already true — switches used to reset to top; now outgoing position saves and incoming restores, refresh-restore kept); active-tab tap scrolls to top (verified, was already true). Standalone/native wrapper remains store-build scope.
- Verification (audit 2026-12-13T01-33-52Z pass, 0 console errors, 0 mobile overflow, 0 clipped; probe 390px, sandbox only, production untouched): Home title/bankroll unit/glass tab bar/back light seen; scrolled Home — 17px "Home" in glass header, identity gone; all five tabs visited (titles + heroes seen); returned Home at its scrolled spot (scroll kept), Battle/Trade scroll kept too; active-tab tap back to top; room card tap opened BTC/USD Cup sheet over shrunk screen (node boxes 337px wide at x27 = 0.94), Escape closed to same scroll; quest sheet + Coach's Review + indicator sheet all shrunk the screen (indicator nodes scaled, sheet full width), Escape/close dismissed; three real 10-coin sells completed Make-3-trades, Claim paid +20 with a flying coin captured mid-flight toward the wallet and the quest toast; Comeback duel entered — VS intro captured (avatars settled, coins in pot, Free · win +25) over secret pick, picked ½ in, flip to live, All-in tap registered (Now, thick line, Same bet sentence), Leave restored tabs with live-duel banner in glass header.
- OPEN GAPS (plainly): mid-animation frames not photographed for room-card grow, tab slide direction, VS travel, chip arc, wallet bump, parallax offset, or stagger-once (settled states + one coin mid-flight captured; probe settle/timers freeze rAF count-ups, so wallet pill visual lagged its aria value); finger-drag dismiss/spring-back not driven — the probe has no pointer-drag op, so the 35%/600px/s thresholds rest on the shared hook code, with backdrop/Escape/close/scroll-lock driven live; coin flight exercised on quest claim only — duel-win/pattern/daily-pick triggers share the same flyCoins path but were not landed in-session (pattern done for the day, pick settles midnight, comeback duel left running in sandbox).

## Edit 2026-12-12/13 — Duel clarity Stage 1 of 3 (D1–D7, Claude brainstorm; Kass: "Approve all of it — build in your order")
- D1 Named buttons: "How much rides on BTC?" over Out / ¼ in / ½ in / All in (~84×64, 8px gaps), Sell/Now/Buy sublabels from current exposure, current lime pushed-in, others raised with lip; tap chip ("Bought ½, now All in" / "Sold ¾, now ¼ in") flies to chart ~320ms. Server duelTrade accepts only 0/25/50/100 and replies in named-bet words.
- D2 Fair rules server-enforced: sprint duels settle on POINTS only (big shown number picks winner/pot/MMR/series); 5-part score is result badges/breakdown only; 3-qualifying-trade forfeit dropped — forfeit only never-tapped (no pick above Out and no exposure change), void only neither-tapped (plus existing feed-stall void and dead-tie void when points tie within 0.05 and laps don't break it); stopping trading never refunds. Kept: identical 1,000 buying power, escrow/pot, quarter rule, comeback room, bot banks, bounties, best-of-3/run-it-back, caps 5/hr + 3/opponent/24h. "How duels work" rewritten in plain words. Migration 0023 adds duels.your_points/opp_points + player_profile.coach_duel_state (pending|skipped|done, default pending so existing players incl. Kass get the offer).
- D3 Chart shows your bet: sprint line grey thin Out, lime 2.5/3.5/5px at ¼/½/All in, past stretches keep their thickness; one dashed "Start" line; 10px marks filled=buy hollow=sell, lime circles you, violet diamonds rival (kind hidden until 20s reveal).
- D4 Two sentences: tug bar "You lead by N" / "<Rival> leads by N" / "Tied"; above buttons exposure sentence (Out/¼/½/All in variants); comparative sentence when both bets public (flip, 2:30 peek).
- D5 Secret pick cards: title/subline verbatim, your card shows pick + lock, rival face-down "Locked in" with BOT tag (bot locks immediately), same named buttons without sublabels, "Change until zero. No pick means Out." Cards flip together ~420ms at zero, shared fill price drops between, sprint starts 2s later (REVEAL_PAUSE_MS server-side; duelTrade refuses during pause and now advances the flip first so a tap at zero isn't refused pre-poll).
- D6 Coached first duel: one-time 90s free practice vs labeled Practice Bot with stated habit (starts ½, adds on rise, trims on fall), real Coinbase spot, no coins/rating/forfeit; runs client-side (stakes nothing, never a duel row) with only skip/complete persisted server-side (skipCoachDuel/completeCoachDuel, idempotent from pending). Pick waits for first tap then 3-2-1; coach bubbles per spec (one at a time, above buttons, gone on action/4s); peek 62s, lock 80s, final-10s average needs ≥4 real closing ticks (grace to +15s, never settles on a guess); end = one factual reason + "Play for 50 coins" into creator at 50. Practice clock anchored to server time (getBtcSpot now returns server_now; offset re-anchored every poll/tap) after probe showed client timers/clock frozen in the audit browser — also device-skew-proof. "?" in duel header opens 3-line how-it-works sheet in all duels.
- D7 Full-screen duel: tab bar hidden while focused, Leave/Done exits without forfeit, re-enter via Battle card/pinned scoreboard/DuelSheet Enter; duel going live auto-enters. Cut from live screen: lap dots (result only), high/low banners, arrows, 1,000-coin stack, points-to-lead. Kept: crown, gold final minute + label, last-10s pulse, rival blip/reveal, 2:30 peek, 2:50 lock grey + "Locked. Last 10s averaged.", turning-point replay, result badges.
- Verification (sandbox copies only; production untouched): pure-rule proof on real duelLogic (badge winner ≠ points winner settles to points; never-tapped forfeits even vs negative points; neither-tapped voids; pick-and-hold tapped; dead tie laps/void). Probe 390px: practice offer → intro bubble/habit/live price → secret pick cards + coach ring → countdown → flip → live (thick-lime coach, exposure sentence, Sell/Now/Buy, tug "Tied", line thickness segments + hollow sell mark, rival moved/reveal countdown, peek card + comparative sentence, final-minute gold + crown + lead sentence, help sheet 3 lines, locked grey + lock text) → result "Practice Bot wins +0.2 – +2.8 pts, BTC rose 0.029% while you averaged 71% in… average of 4 ticks" → Play for 50 landed creator at 50, offer gone, tab bar back. Real UI duel vs Nova 50: VS intro over secret pick (Pot 100, tab bar hidden), pick ½ and HOLD → flip comparative "Same bet", Leave restored tab bar, pinned scoreboard re-entered, final minute crown/diamonds, settled Victory −0.6 vs −1.0 pts took 100 pot, badges + laps 3–1 on result (Nova Activity badge 100 higher, points still picked winner), Done restored tabs. Server duels: named-bet messages observed ("Bought ½, now All in", "Sold ¾, now ¼ in"), tapped flags correct (never-tap duel tapped:false vs bot tapped:true).
- OPEN GAPS (plainly): never-tapped FORFEIT settlement not observed live — four staged server duels (active/hold/never-tap ×2) all feed-stall voided because manual action polling starved the final-10s average (needs ≥4 closing ticks; got 1,1,1,3) and the 5-duels/hour cap then blocked another staging; forfeit decision is pure-rule proven + tapped state observed live, settlement path identical to the observed points settlement. Skip button observed but not clicked in-game (practice completed instead in audit DB); skipCoachDuel action proven in invoke DB (pending→skipped, complete-after-skip no re-arm). Fly-chip flight and card-flip animation frames not photographed mid-animation (chip text/animations in code + tap messages observed). Audit: pass, 0 console errors, 0 mobile overflow, 0 clipped.

## Edit 2026-12-12 (nightly upgrade 3 of 3) — Anchored VWAP (Trade chart)
- Verbatim request: a VWAP indicator chip on the Trade chart computed from real Coinbase candle volume — session VWAP anchored at midnight Detroit by default, settings sheet to move the anchor (Today / This week / This month / Last swing high / Last swing low) plus optional ±1σ bands; chip label always shows the anchor (VWAP·Day / VWAP·Week / VWAP·Swing↓); sheet explains in one plain line ("the average price everyone paid since the anchor — above it, buyers since then are in profit") and cites the current reading (% vs VWAP); settings persist server-side like the other indicators; Read My Chart may cite it when on. Kass's chart rules: main-chart indicator, chip tap toggles directly (no sheet), gear opens settings, sky-blue family (solid when on, dim when off). Upgrades 1 (Trade Journal) and 2 (Rival Scouting Report) untouched; locked look, one chip in the existing row, existing sheet pattern, BTC/USD only, coin economy untouched, production data untouched, nothing deployed.
- Design decisions where the brief left room: (1) VWAP always accumulates from the real Coinbase HOURLY candles (typical price (H+L+C)/3 × volume ÷ volume from the anchor candle through the still-forming hour), whatever display range/chart type is on screen — Heikin-Ashi never touches it, and the 7D/1M views map the same hourly accumulation onto their candles by time. (2) Anchors: Today = midnight Detroit today; This week = Monday midnight Detroit (the streaks' Monday week); This month = the 1st, midnight Detroit; swing high/low = the most recent hourly candle whose high/low is the extreme of its 11-candle neighbourhood (5 either side, so the swing is confirmed), accumulation including the swing candle; the sheet states the swing price + Detroit time. (3) ±1σ bands = volume-weighted standard deviation of typical price around the VWAP, accumulated the same way. (4) getBtcCandles limit raised 300→800 with start/end paging past Coinbase's ~300 cap (800 hourly ≈ 33 days covers a month anchor on the 31st); the 800-hourly fetch runs only while VWAP is on, the settings sheet is open, or Read My Chart is open. If fetched history doesn't reach the anchor, no line is drawn and the legend/sheet say so — never a truncated average. (5) Settings vwapOn/vwapAnchor/vwapBands added to the existing indicator-settings JSON (defaults off/day/off, so the stored production chart loads unchanged); no migration. Sheet edits preview live and Save/Cancel follow the existing contract; chip tap persists through the same serialized switch save. (6) Line is sky #7dd3fc at 2.2px (thicker than the EMA's sky so the two never read as one), bands dashed sky, endpoint dot (a one-candle-old session line just after Detroit midnight stays visible), hollow dot on the anchor candle when in view; VWAP joins the chart scale only within one candle span (the alerts/bracket near-level rule) so a far month average can't squash the candles — the legend always states the exact value + % vs price. (7) Read My Chart cites VWAP in its indicator readings and as a 0-point context reason only while the line is on; the five-signal tally is unchanged.
- In-game probe verification (audit session 2026-12-12T05-10-39Z, 390px, zero console errors in every frame, audit mobile overflow 0 / no clipped text; baseline sandbox getState matched production copy exactly — "The Commissioner"/Detroit, wallet 0, BTC 0.01853361, 6 trades, 4 duels, RSI(3)/BB on/EMA off): Trade tab → VWAP·Day chip sat dim sky in the Main group → tapped the chip: NO sheet opened, chip went solid sky, legend read "VWAP·Day $47,590.48 · price +0.1% vs it" with the endpoint dot on the last candle — hand recomputation from a direct Coinbase hourly fetch at that moment (1 candle since Detroit midnight, typical price × volume ÷ volume) = $47,590.48, exact match. Tapped the gear: settings sheet opened scrolled to the VWAP·Day section (MAIN CHART sky pill, plain-words line, anchor radios, bands Off) reading "Price $47,621.46 is 0.1% above VWAP·Day ($47,591.98), anchored at midnight Detroit today (Dec 12, 12:00 AM ET) · 1 hourly candle" (refreshed forming-candle value; hand fetch minutes earlier also $47,591.98). Switched anchor to This week: section + chip relabeled VWAP·Week, reading $47,942.43, 0.7% below, Monday Dec 7, 121 candles — hand value $47,942.43 exact. Bands On: reading added "±1σ $46,693.54 – $49,191.32" — hand bands exact. Save → toast, solid-sky VWAP·Week chip, sky line across the chart with dashed σ bands, legend $47,942.43 −0.7%. Gear → Last swing low: VWAP·Swing↓ $47,086.84, swing low $46,364.84 Dec 11 4:00 PM ET, 9 candles (hand $47,086.83, 1¢ forming-candle drift); also exercised This month ($48,888.36, Dec 1, 265 candles, hand exact) and Last swing high (VWAP·Swing↑ $46,913.64, swing high $47,026.21, 13 candles, hand exact) in the sheet. Back to swing low + bands Off + Save: line now starts at the swing candle and rises to the endpoint dot, dashed bands gone, legend $47,086.84 +1.1% with no ±1σ. Reload → Trade: VWAP·Swing↓ still on, bands still off, line + legend $47,086.83 — persistence confirmed. Read My Chart (VWAP on): indicator readings include "VWAP·Swing↓ $47,086.83 — price 1.1% above" and reasons include "Price is 1.1% above your VWAP·Swing↓ — buyers since the anchor are in profit on average (0)". Tapped the chip off: dim sky, line and legend gone. Turned it back on and switched to 7D: same $47,086.83 legend, line segment at the right edge — hourly accumulation mapped onto 6-hour candles. Only clip flags are the pre-existing Patterns badge 6px overhang and the 1×1 visually-hidden label, both unrelated.
- Guardrails held: locked look unchanged (sky main-chart family per Kass's 2026-12-11 rules, existing sheet/chip patterns, no new CSS), Trade keeps its blocks (one chip in the indicator row, one section in the settings sheet, legend line under the chart — no new stacked block, no duplicated stat), BTC/USD only, coin-only economy untouched (VWAP reads candles, writes only its own settings), production data untouched (all probe setting changes in the sandbox session; durable settings still RSI(3)/BB on/EMA off with VWAP defaulting off/day), nothing deployed. Upgrades 1 and 2 not modified.

## Edit 2026-12-12 (nightly upgrade 2 of 3) — Rival Scouting Report "Tale of the Tape" (rival tap → sheet)
- Verbatim request: tapping a rival (room card, standings row, or My Duels entry) opens a scouting sheet for that opponent: both avatars face-off, head-to-head W–L, coins won/lost head-to-head, last meeting result, each side's recent form as a W/L strip from real completed duels, average and best duel score for each side, and the stakes you've played them at; a Challenge (or Rematch if you've met) button starts the duel flow at the last-played stakes; every figure from the real duel record only; a never-faced rival says "First meeting — no history yet"; bots labeled as bots; room/detail sheets keep their jobs, no duplicated content, no sheet stacking that breaks dismissal/scroll-lock; locked look, one job per tab, BTC/USD only, coin-only server-enforced escrow exactly once, production data untouched, nothing deployed. Trade Journal (upgrade 1) untouched.
- Design decisions where the brief left room: (1) Entry points = Featured rival room card tap (Home; the Enter button keeps its creator-prefill job via stopPropagation), League standings rival rows + podium rivals (your own row/podium still opens your player card), and a Scout pill on every My Duels card; the player card also gained a "Scouting report" doorway and the scout sheet a player-card doorway — single DetailSheet state swaps sheets, never stacks, so the shared scroll lock/dismissal is unchanged. (2) Scope labels are explicit so no figure mixes populations: head-to-head W–L / net coins / average / best / stakes count FINISHED meetings vs that rival only (a win nets the bot's matched escrow, a loss costs your wager — Nova: +400, not the 800 pot); your form strip is your last ≤5 finished duels vs anyone, the rival's form is their results in your meetings (their only duels on record — no league form invented); no published-card numbers (MMR/win rate) in the sheet, those stay the player card's job. (3) Void/live rooms vs the rival are named in a footnote and never counted; void-only (BearTrap) reads "No finished meeting yet" + the void line, while zero duels at all reads the exact "First meeting — no history yet". (4) Bottom button: Rematch at last-played stakes via the existing rematchDuel server path when you've met; Challenge at opening stakes (100 coins / 30 min, the creator default, stated on the button) via existing createDuel + startDuel (bot accept) when you haven't, so the duel goes live and the VS intro plays; if the accept step fails after create, the sheet reports the open room + single escrow plainly and lands on Battle. Button disabled while pending and when the wallet can't cover the stake (honest need/have line, RoomSheet wording); server refusals render verbatim in-sheet. Success closes the sheet, toasts the server message, refreshes, and lands on Battle. Client-only change (`client/src/App.tsx`); no server/schema/CSS change — figures derive from getState duels exactly like RoomSheet/PlayerSheet.
- In-game probe verification (audit session 2026-12-12T05-03-57Z, 390px, 25/25 acts ok, zero console errors in every frame, audit mobile overflow 0 / no clipped text; baseline sandbox getState matched production copy exactly — "The Commissioner"/Detroit, wallet 0, BTC 0.01853361, 6 trades, 4 duels): Home → tapped Nova's Featured room card → Tale of the Tape showed face-off (Commissioner vs Nova, BOT RIVAL chip, Momentum chaser), 1W–0L, +400 coins head-to-head, 1 finished meeting, "Last meeting: you won 95–65 · 400-coin stakes · 30 min · Nov 18", average 95.0 vs 65.0, best 95 vs 65, stakes 400 coins, your form W-W-W, Nova's form vs you L — every figure matching the independent hand computation from the duel record; scrolled inside the sheet (page behind unmoved) to Rematch Nova — 400 coins, disabled at 0 free with the need/have line; Escape closed back to the Featured rooms at the same scroll position. Tapped KasKing's card → "First meeting — no history yet", no rival figures, your real W-W-W form only, Challenge KasKing — 100 coins disabled at 0 free. Funded sandbox only (Trade UI sell 500 coins in the probe DB; production never touched) → reopened Nova scout → tapped Rematch → VS intro (YOU vs NOVA, 400 each · Pot 800), landed on Battle live room (escrow 400/400, pot 800), balance 500 → 100 (exactly one stake), server toast verbatim. League → tapped Nova standings row → same sheet, now noting the live Nova room, figures unchanged. Battle → My Duels Scout pill on the BearTrap void card → "No finished meeting yet" + "1 void duel vs BearTrap on file — wager refunded, never counted above" → tapped Challenge BearTrap — 100 coins → VS intro (YOU vs BEARTRAP), escrow 100/100, pot 200, balance 100 → 0 (exactly once). Scout → "Nova's player card" swapped sheets (single sheet, no stack) → "Scouting report" swapped back → closed → Featured Enter KasKing still lands on Battle creator with KasKing prefilled.
- Guardrails held: locked look (true-black, lime CTA, violet face-off card, existing avatar/bot-label treatment, no new CSS/icons), sheets over stacked blocks (one new sheet, doorway pills only), no stat duplicated (scout = head-to-head record only; room sheet = stakes, player card = rank/MMR/card), BTC/USD only, coin-only economy through existing server paths with exactly-once escrow observed twice, real data only (first-meeting/void/live states stated plainly), production data untouched (all sells/duels in sandbox DBs; durable row counts unchanged per audit scope), nothing deployed.

## Edit 2026-12-11 (nightly upgrade 1 of 3) — Trade Journal realized-P&L scorecard (Trade-history header sheet)
- Verbatim request: build "Trade Journal — Realized P&L Scorecard" (Robinhood Legend pattern): ONE entry point (Profile wallet-history area OR Trade history header — builder's call) opening a Journal sheet with closed-trade win rate, profit factor (gross winning ÷ gross losing coins), average coins per closed trade, best/worst closed trade, a per-day realized-P&L bar strip (green/red, Detroit days), and All/Wins/Losses filters; every number from the real wallet ledger + trade history with the Coach's FIFO matching; open positions excluded and labeled; under 3 closed trades it says "Close 3 trades to unlock your scorecard — you have N" instead of a fake 0%; tapping a day bar or best/worst row re-opens that trade's Coach Review; read-only (opening/filtering/tapping moves no coins); locked look, one job per tab, no duplicated stat, BTC/USD only, production data untouched, nothing deployed.
- Design decisions where the brief left room: (1) Entry point = a violet "Journal" pill in the Trade-history header (the Coach's Review already lives in that section, so tap-through stacks the review over the journal and closing it lands back on the journal); the history block now renders its header + Journal button even with zero trades (honest empty line) so a new player can reach the locked scorecard. (2) The scorecard is server-derived, not client-derived: getState carries only the latest 100 trades / 50 ledger rows, so a client walk would silently drop older closes. (3) A "closed trade" = one sell slice FIFO-matched to its buys — the Coach's unit; a partially matched sell books only its matched portion (labeled "part close"), a sell with no buy on record is excluded and counted in the footer, never guessed. (4) A day bar taps through to that day's biggest close by |P&L| (named in the bar's aria-label and the strip caption). (5) Filters partition the closed-trade list only; the scorecard aggregates stay overall (a Wins-filtered win rate would be a meaningless 100%); flat closes (exactly 0) show under All only and are called out when they exist. (6) Realized coin P&L renders at two decimals everywhere (journal + Coach's Review share fmtSignedCoins) — whole-coin rounding printed a real −0.13-coin close as "−0". The Coach's note parser also now reads the bracket close's stamped coins ("Bracket take-profit · N coins out"), matching the journal's parser, so both surfaces book a bracket close identically.
- Server (no migration — derived, never stored): ONE new read-only action, `getTradeJournal` ({}), reading ALL trades + wallet ledger rows + positions. `computeTradeJournal` mirrors the client's buildCoachWalk FIFO exactly (buys open lots at coin cost per BTC, sells close oldest first, prorated coins-out on a partial match). Coin amounts come from the wallet ledger: each coin trade pairs with the unmatched trade_buy/trade_sell ledger row of the same side and amount stamped within 10s of it (the rows are written in the same step); a trade with no ledger pair falls back to its note stamp, then qty × price (the Coach's fallback order), and the sheet footer states which source applied. Aggregates (total, gross won/lost, win rate, profit factor, average, best, worst, Detroit-day bars via detroitDayKey) are null/empty until 3 closed trades exist — the locked state is enforced server-side, not just hidden client-side; profit factor is null when there are no losing closes (rendered "— · no losing closes yet", never infinity). The closed list returns newest-first capped at 100 with the full closed_count beside it. No write path exists on the action.
- Client (`client/src/App.tsx` only; no CSS, no new icon — existing `list`/`lock`/`chevron`): JournalSheet on the shared BottomSheet — violet realized-P&L hero, Win rate / Profit factor / Average stat trio, tappable Best/Worst rows, Detroit day-bar strip (lime above the zero line, red below; latest 14 days with closes, value labels when ≤7 days), the "Closed trades only — your open BTC isn't counted" line, SlidingSegmented All/Wins/Losses with counts, tappable close rows (entry → exit, coins in → out), locked card with progress bar under 3 closes, method footer. Loading skeleton + error/retry states. Query refetches on every open (staleTime 0).
- Sandbox action verification (builder sandbox DB only; baseline getState byte-matched the known record — wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows, "The Commissioner" / Detroit): getTradeJournal returned closed 4, wins 0, losses 4, flats 0, unmatched 0, ledger-paired 6/6, has_open_btc true, total −1.5633, gross won 0 / lost 1.5633, win rate 0, profit factor 0, average −0.3908, best sell #5 −0.1338, worst sell #4 −0.7291, one day 2026-11-17 (Detroit) −1.5633 across 4 closes, biggest sell #4. Independent hand FIFO (buy #1: 500 coins / 0.00765852 BTC = 65,286.77 coins/BTC; sells credit 25/25/50/10 against cost 25.3626/25.3378/50.7291/10.1338) matched every figure; second-method check: sold qty 0.00170882 is 111.5633 coins of buy #1's cost against 110 credited = −1.5633. Repeated reads left the record unchanged.
- In-game probe verification (audit session, 390px, zero console errors and zero text issues in every frame; the only clipped flags are the pre-existing Patterns badge overhang and the 1×1 visually-hidden input label, neither from this edit): Trade tab → scrolled to Trade history → tapped Journal → sheet showed −1.56 coins across 4 closed trades, Win rate 0% (0W–4L), Profit factor 0.00 (won 0.00 / lost 1.56), Average −0.39, Best −0.13 (Nov 17, 9:11 PM ET), Worst −0.73 (Nov 17, 8:56 PM ET), one red Nov 17 day bar at −1.56, "Closed trades only — your open BTC isn't counted", filters All 4 / Wins 0 / Losses 4, and the four close rows (−0.13 / −0.73 / −0.34 / −0.36) — every displayed figure matching the hand computation. Tapped Wins 0 → "No winning closed trades yet."; tapped Losses 4 → the four loss rows (0 + 4 partitions All 4 exactly); tapped the Nov 17 day bar → Coach's Review for the 8:56 PM close, booked −0.73 coins (same figure); closed it (landed back on the journal) → tapped Best closed trade → Coach's Review booked −0.13 coins (same figure); closed it → tapped All 4 → full list restored; Escape closed the journal back to Trade history. Wallet pill read 0 free coins in every frame and the position still read 0.0185 BTC @ $64,662.89 / 0 free coins after — opening, filtering, and tapping moved no coins.
- OPEN GAP (stated plainly, not claimed as verified): the under-3-closes locked state ("Close 3 trades to unlock your scorecard — you have N") could not be observed in the running game — the sandbox record already has 4 closed trades and no action deletes trades, so there is no honest way to stage a <3 record in the audit session. It is enforced server-side (aggregates null below 3) and the locked card renders from that state, but the visual locked frame itself is unverified in-game.
- Guardrails held: locked look unchanged (violet hero/pill, lime/red P&L, existing icons, no new CSS), zero new stacked blocks (one header pill + one sheet; the history header now also shows for a zero-trade player), no stat duplicated (journal shows only closed-trade aggregates that appear nowhere else; bankroll/MMR/level untouched), BTC/USD only, coin-only economy untouched (the feature has no write path), production data untouched (durable rows identical before/after per audit scope — 6 trades, 4 duels, 20 ledger rows, 1 position; all probe activity read-only in sandbox), nothing deployed.

## Edit 2026-12-05 (thirty-seventh pass) — Indicator Alerts (Trade: set from the indicator settings sheets, bound settings, hourly-candle watcher)
- Verbatim request: build "Indicator Alerts" — alerts that fire on indicator events, the sequel to the price alerts (2026-11-23). Events: RSI crosses 30 / crosses 70, MACD line crosses signal, EMA(9) crosses EMA(21). Set from the indicator's own settings sheet on Trade; evaluated only against real Coinbase candles plus the player's live indicator settings; one-shot; max 3 server-enforced (shared or own cap — builder's call, documented in the alerts sheet); managed in the existing alerts sheet (list, delete) with the same bell + count badge treatment as price alerts. A deleted alert never fires; an alert set on RSI(2) fires on RSI(2), not RSI(14) — bound to the player's live indicator settings at set time and evaluated with those exact settings. BTC/USD only; coin-only economy; real Coinbase data only — a parameter change must actually change the evaluation; game data untouched; nothing deployed; locked look and simplified structure stay.
- Design decisions where the brief left room: (1) Indicator alerts get their OWN max of 3 (price alerts keep their separate 3) — stated in the alerts-sheet footer and in the cap refusal message. (2) "RSI crosses 30 / 70" fires on a cross in EITHER direction (the toast names the direction: "crossed down through 30 (now 27.4)"); the MACD and EMA line-crosses likewise fire on either direction's sign change of the gap between the lines. (3) Evaluation runs on the real Coinbase HOURLY candles — the same 300-candle set (getBtcCandles 24H, limit 300) the Trade chart warms its indicators on — including the still-forming candle's live close, the same "checked while the app is open" discipline as the spot-price watchers. (4) The EMA cross is the fixed EMA(9) × EMA(21) pair named in the brief; it does not follow the player's EMA overlay period, and the sheet button says so.
- Server: migration `0018_indicator_alerts_table.sql` adds `indicator_alerts` (id, kind rsi_cross_30|rsi_cross_70|macd_cross|ema_cross, rsi_period, macd_fast/macd_slow/macd_signal, ema_fast/ema_slow — only the fields the kind evaluates are stored, the rest null; created_at). A stored row IS an active alert: firing and deleting both remove the row. Four new actions (48 total): `getIndicatorAlerts` (bound settings + set time, oldest first); `createIndicatorAlert` (validates the bound params against the same ranges as indicatorSettingsSchema; refuses a missing-settings call for the kind, an exact kind+settings duplicate, and a 4th active alert — each with the reason; the EMA kind stores the fixed 9/21); `deleteIndicatorAlert`; `fireIndicatorAlert` — the fire claim mirroring firePriceAlert: deletes the row, returns fired=true only to the first claimer, and composes the toast message server-side from the STORED bound settings plus the watcher's observed direction (and, for RSI, the live reading), so the toast always names the exact settings that fired.
- Client (`client/src/App.tsx` only; no CSS, no new icon — the existing `bell`, `signal`, `check` icons are reused): `AlertSetRow` blocks inside the existing IndicatorSettingsSheet — RSI section gets "Alert me — RSI(n) crosses 30" and "…crosses 70" bound to the DRAFT period shown in the sheet; MACD section gets "…crosses its signal line" bound to the draft fast/slow/signal; EMA section gets the fixed-pair button. A button flips to a lime "✓ Alert set — …" state only for an alert bound to EXACTLY the draft settings (an RSI(2) alert does not mark an RSI(3) draft as set); at the cap the buttons disable with the cap note in place. Each block's note states the binding in plain words ("The alert keeps RSI(2) exactly as shown here — change your RSI period later and this alert still watches RSI(2)"). The alerts sheet (same BottomSheet, retitled "Alerts") gains an Indicator alerts section above Price alerts: violet signal-icon rows labeled by `indicatorAlertLabel` (always naming the bound settings) + "watches these exact settings, even if yours change" + per-row delete; the subtitle covers both kinds and the footer reads "Price alerts N of 3 · Indicator alerts M of 3 — each kind has its own max of 3 · deleting an alert means it never fires". The bell badge now counts price + indicator alerts with the combined aria-label ("Alerts — N active (P price, I indicator)"). App-level watcher beside the price-alert watcher: polls getIndicatorAlerts (15s) and, while any are active, the shared ["candles","24H",300] query (30s); per alert it keeps a baseline (first computed value seen), computes the watched value with `indicatorAlertValue` — the game's own rsiSeries / macdSeries / emaSeries over the real candle closes using the alert's BOUND settings only — and claims via fireIndicatorAlert only on a real crossing from the baseline's side; the toast shows only when the claim wins and carries the server's message verbatim.
- Sandbox action verification (builder sandbox DB only; baseline getState byte-matched the known record — wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows, "The Commissioner" / Detroit, RSI(3) / MACD(7,14,5) settings): create RSI cross-30 bound rsi_period 2 (read back stored as 2); exact duplicate refused; MACD cross bound (7, 14, 5) and EMA cross (fixed 9/21) created; a 4th create refused with the own-cap message; fire claim on the RSI alert returned fired=true with "Indicator alert — RSI(2) crossed down through 30 (now 27.4). Alert cleared." and a repeat claim fired=false; the EMA alert was deleted and a claim on its id returned fired=false (a deleted alert never fires); all test alerts then fired/deleted back to zero and getState re-read byte-identical to baseline — zero wallet/ledger/position/duel writes from any alert action.
- In-game probe verification (audit session, 390px, zero console errors and zero text issues in every frame): Trade → RSI(3) chip → sheet opened scrolled to the RSI section with both new violet buttons + binding notes, nothing clipped; tapped Decrease RSI period (3 → 2, buttons relabeled live to RSI(2)) → tapped "Alert me — RSI(2) crosses 30" → in-sheet state flipped to "✓ Alert set — RSI(2) crosses 30" and the toast carried the server message verbatim ("Indicator alert set — RSI(2) crossing 30. It's checked against the real Coinbase hourly candles with exactly those settings, fires once, then clears."); dismissed WITHOUT saving (chart chip reverted to RSI(3)) → bell read "Alerts — 1 active (0 price, 1 indicator)" → alerts sheet showed "RSI(2) crossing 30 · Set Dec 5, 12:17 AM ET · watches these exact settings, even if yours change" — the binding held against the reverted RSI(3) chart, in the running game. MACD alert set from the MACD section (toast + set state naming MACD(7, 14, 5)); EMA cross set from the EMA section (set state + fixed-pair note) → 3 active → the RSI section's unset buttons rendered DISABLED with "3 indicator alerts are already active — that's the max. Delete one from the bell list on the chart first." Deleted the MACD alert from the alerts sheet → toast "Indicator alert deleted — MACD(7, 14, 5) crossing its signal line won't fire.", footer dropped to "Indicator alerts 2 of 3", bell to 2. LIVE FIRE, staged against real candles: an RSI(14) cross-30 alert was set from the sheet (slider filled to 14, button bound RSI(14)) while an independent recompute from a direct Coinbase fetch read RSI(14) = 28.79; minutes later the same independent recompute read RSI(14) = 30.12 (BTC $44,877 → $45,037) and the app's bell had dropped 3 → 2 on its own — the alerts sheet then listed only the two RSI(2) alerts (RSI(2) had RISEN to 88.4, crossing nothing, and both correctly remained), the RSI(14) row gone: fired exactly once and cleared, evaluated on its bound RSI(14) while the chart's own settings were RSI(3). Settings-sensitivity is therefore proven end-to-end (RSI(2), RSI(3)-draft, and RSI(14) alerts each evaluated on their own bound period from the same candles).
- OPEN GAPS (stated plainly, not claimed as verified): (1) The fire TOAST's visual moment was not photographed — it fired during a ~2-minute polling gap between probe observes (the toast lives ~4s); the fire itself is proven by the bell count dropping 3 → 2 at the independently-computed cross, the row's removal, and the server-composed message verified verbatim at the action level through the same showToast path captured on screen for the set/delete confirmations. (2) A deleted alert's non-firing was not staged against a live in-game cross (the deleted MACD alert's line never crossed during the session — its gap stayed positive); it is proven at the claim layer (fire claim on a deleted id returns fired=false) and by construction (the watcher only iterates server-listed alerts). (3) The probe cannot click a full-screen backdrop button by name (its center is covered by the sheet) or wheel-scroll inner sheet containers — sheets were dismissed with the Escape key the sheets themselves listen for, and sheet sections were reached via the chips that open each sheet at its own section (the pass-34/35 probe limits, unchanged).
- Guardrails held: locked look unchanged (existing violet/lime/gold tokens, existing icons, no new CSS), zero new stacked blocks (set buttons live inside the existing settings sections; management lives in the existing alerts sheet; the watcher is app-level like the price alerts'), no stat duplicated (the bell badge is the combined count; per-kind counts live only in the sheet footer), BTC/USD only, coin-only economy untouched (alerts have no wallet path at all), production data untouched (durable indicator_alerts 0 before and after; all probe/action writes in sandbox databases), nothing deployed.

## Edit 2026-12-05 (thirty-sixth pass) — Analyst Setup of the Day (Home doorway row + sheet; Copy to Chart onto the Trade chart)
- Verbatim request: build "Analyst Setup of the Day" — one daily BTC setup from a single Home row (same shape as the quests / Pattern Hunter rows; zero new Home blocks) opening one sheet. The setup is computed from real Coinbase candles plus the player's live indicator settings, gives an entry zone, a stop, and a target with one line of plain-words reasoning and the exact indicator readings cited, and one tap ("Copy to Chart") drops the levels onto the player's own Trade chart, where the lines can be moved and the idea traded with coins. Labeled honestly as a computed setup from the game's own indicators — never an analyst's opinion, never a promise, with a plain line that it can be wrong. BTC/USD only; opening or copying never moves coins, positions, or orders; generated once per Detroit day, yesterday's gone and never tradeable after the fact.
- Server (no migration — the setup is derived, never stored): ONE new action (44 total), `getDailySetup`, request `{}`. It reads the player's stored indicator settings (`parseIndicatorSettings`, the same source the chart uses) and fetches the FIXED day candle set — the last 240 hourly Coinbase candles that closed BEFORE today's Detroit midnight (`fetchBtcCandlesWindow` over [midnight − 240h, midnight), filtered to t < midnight) — so the setup is generated once per day, is stable all day, and no past day is ever computed or returned. `computeDailySetup` applies the game's own math (the existing server `rsiAtPoint` Wilder RSI and `emaAtPoint` SMA-seeded EMA, so cited readings equal what the player's chart setup shows) plus a Wilder ATR(14) and the chart read's swing rule (nearest 5-candle-neighbourhood swing low/high on each side of the midnight close over the last 48 candles, falling back to the 48-candle low/high). Published derivation (also in the sheet's method footer): bias = RSI ≤ 30 → long, RSI ≥ 70 → short, otherwise follow price vs the player's EMA (an RSI extreme against the EMA trend is labelled counter-trend in the headline); entry zone = from the midnight close toward the trade-side swing level, at most half an ATR deep; stop = just beyond that swing level plus a quarter-ATR buffer (never inside the zone); target = the swing level on the other side, else the 240-candle extreme, else a measured 2R extension. Risk / reward / R:R are quoted from the zone midpoint honestly, whatever they come out as (today's crash-day short quoted 1 : 0.40 and the sheet shows it). The reasoning line is composed server-side from the actual numbers in six cases (long/short × pullback-or-rollover / counter-trend extreme / trend-following). The action writes NOTHING — no wallet, position, order, or ledger path exists on it (verified: repeated reads left getState byte-identical).
- Client (`client/src/App.tsx` only; no CSS, no new icon — the existing `target` icon and violet medallion are reused): ONE Home doorway row under the Daily Pick row (target medallion, headline + RSI reading caption, LONG/SHORT pill) opening `SetupSheet` on the single detailSheet state (new kind `setup`). The sheet: bias card (headline with the Long/Short prefix moved to an eyebrow, reasoning verbatim), "The levels" (entry zone / stop / target with risk %, reward % and R:R, plus the zone-midpoint and midnight-close note), "The readings behind it" (RSI(period) + zone, EMA(period) + close distance, ATR(14), swing low/high anchors), the honesty block ("a computed setup from the game's own indicators … not an analyst's opinion and not a promise of anything. It can be wrong: on plenty of days the stop is the level that fills."), the lime Copy to Chart button, and the method footer (candle set, derivation, one-per-day rule, writes-nothing line). Copy to Chart is purely local: App state + `localStorage["ptl:chart-setup"]` holding {dayKey, bias, entryLow, entryHigh, stop, target}; it closes the sheet, goes to Trade, and toasts that nothing was bought, sold, or ordered. The chart only receives the levels while the server's setup day_key matches the copied dayKey (`activeChartSetup`), so yesterday's lines can never render into a new day. `MarketChart` gains `setupLevels` / `onMoveSetupLine`: the four levels join the price scale under the same one-chart-span rule as alerts/orders/bracket/read levels; the zone draws as a violet band with dashed edges (ENT tag at the top edge), stop red dashed (STP tag), target lime dashed (TGT tag), whole-dollar tags de-collided against the last-price tag and each other (the bracket legs' discipline); the levels are narrated in the chart aria-label. Moving lines uses the chart's existing pin grammar: the scrub pin menu gains Entry top / Entry bottom / Stop / Target chips (violet/red/lime outlines) that re-pin that line at the scrubbed price — moving a zone edge past the other swaps them so the zone stays ordered. A violet strip under the chart (Pattern Radar strip precedent) names the levels, the move grammar, and that copying placed no order and spent no coins, with an X to clear the lines.
- Sandbox action verification (builder sandbox DB only; baseline getState byte-matched the known record — wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows, "The Commissioner" / Detroit, RSI(3) / EMA(20) settings): getDailySetup for 2026-12-05 returned SHORT "with the downtrend" — entry 44,493.48–45,260.26, stop 52,948.02, target 41,679, RSI(3) 49.9 mid-range, EMA(20) $47,454.11 (close −6.24%), ATR $1,533.56, support 41,679 / resistance 52,564.63. An INDEPENDENT recompute (fresh script, direct Coinbase fetch of the same 240-candle window ending at the Dec 5 Detroit midnight) matched every figure to the cent: last close 44,493.48, RSI(3) 49.8616 → 49.9, EMA(20) 47,454.11, ATR(14) 1,533.56, swings 41,679 / 52,564.63, and the short levels + risk 17.99% / reward 7.13% / RR 0.40 derived identically. Settings sensitivity proven live: updateIndicatorSettings RSI 3 → 14 re-derived the SAME candle set to RSI(14) 25.4 (independent: 25.3839), flipped the bias to LONG "oversold bounce, against the trend" with long levels (entry 43,726.70–44,493.48, stop 41,295.61, target 52,564.63, RR 3.00); restoring RSI(3) returned the original short setup byte-identical, and getState stayed byte-identical to baseline throughout (the settings round-trip restored exactly; zero wallet/ledger/position/duel writes from any setup read).
- Guardrails held: locked look unchanged (existing violet medallion/card, lime/red/gold tokens, `target` icon, no new CSS), zero new Home blocks (one doorway row + one sheet), no stat duplicated (the row carries only the headline + RSI caption; the sheet is the levels' only full display; the chart strip restates the copied lines because they are drawn there), BTC/USD only, coin-only economy untouched (the feature has no write path at all), production data untouched (all verification in sandbox databases), nothing deployed.

## Edit 2026-12-04 (thirty-fifth pass) — Tonight's 3 built early (Kass's direct order): Daily BTC Direction Pick (Home) + One-Tap Rematch (Battle) + Chart Intelligence "Read My Chart" (Trade)
- Verbatim request: "Go ahead and build what is set for midnight now, go ahead and build it now and make sure everything works properly" — the three picks from ~/workspace/goals/project-g-board/hidden_files/nightly-research/2026-12-04.md, built immediately instead of at midnight, each per its (a)–(e).
- Pick 1 — Daily BTC Direction Pick (Home, prediction-markets pattern): migration `0017_daily_direction_picks_table.sql` adds `daily_picks` (day_key UNIQUE, pick up|down, picked_at, reference_price, settlement_price, outcome up|down|flat, correct, reward, settled_at) — one row per Detroit day IS the pick. Two new actions (43 total): `getDailyPick` (settles any due pick first via `settleDueDailyPicks`, then returns today_key, detroit_hour, can_pick = hour < 12 && no pick yet, today's row, last 14 history rows) and `makeDailyPick` (refuses at/after noon Detroit with the reason; refuses a second pick for the day; captures the day's opening-midnight reference from real Coinbase hourly candles — Detroit midnights fall on exact UTC hours, computed by the iterative `detroitWallToUtcMs`; the price at a midnight is that hourly candle's OPEN via `fetchBtcPriceAtHour` over the existing `fetchBtcCandlesWindow`). Settlement is lazy + server-owned: on any later read past the day's closing midnight, both boundary prices are re-read from real Coinbase candles (never intraday, never client-sent), outcome = settlement vs reference (flat = miss for both calls), a correct call pays exactly 10 coins through the wallet ledger (type `daily_pick`), a miss writes no ledger row and debits nothing, and settled_at is the once-only claim. The result also lands in the League activity feed: `getLeagueActivity` gains a `pick` kind (settled picks only, headline + the two real prices + % move), and tapping it opens the pick sheet. Client: ONE Home doorway row under Pattern Hunter (state caption + chip from the server state) opening `DailyPickSheet` on the single detailSheet state (kind `dailypick`): UP/DOWN buttons while the window is open, the locked/picked card after, the settled card with both real prices, the pick history, and the settlement-method footer. No stake ever leaves the wallet for a pick.
- Pick 2 — One-Tap Rematch (Battle, duel-game pattern): ONE new action, `rematchDuel` — loads the source duel (must be `completed`; anything else refuses with the reason and creates nothing), enforces the 5-duels/hour creation cap honestly, checks the wallet covers the same wager (refuses with both amounts when it doesn't), then in one step debits ONLY the new stake (ledger `duel_entry` "Rematch vs … — same stakes"), creates the new duel vs the same rival at the same wager + duration, records the bot's matched escrow, and starts it `active` — so the App's existing duel-moments watcher plays the VS intro for the rematch exactly as for any duel going live. The finished duel is never touched (verified byte-identical after). The manual creator's 24h same-opponent cooldown does NOT block a rematch by design: the rival is a bot (always available) and the rematch tap is the explicit "run it back" the result card promises; the parent brief's rule stands — any server block (rate limit / balance / not finished) is returned as the message and shown verbatim, never a silent fail. Client: a "Rematch — same stakes (N coins)" button + the only-the-new-stake line on every completed duel's result card in DuelsSection AND in the DuelSheet (success toasts the server message, refreshes, and closes the sheet; refusal lands on the feedback line). Declining / ignoring the card creates nothing — there is no pending state to dangle.
- Pick 3 — Chart Intelligence "Read My Chart" (Trade, Trading Game Chart Intelligence pattern): client-only, zero new actions — `computeChartRead` is a pure function of the candles the chart already fetches (visible window + full 300-candle history for warm-up) and the player's LIVE indicator settings, recomputed on every render, documented in its code header: trend (window move ≥ +1% with price ≥ EMA = uptrend, ≤ −1% with price ≤ EMA = downtrend, else ranging, in plain words); support/resistance = nearest 5-candle-neighbourhood swing low/high on each side of price, falling back to the window low/high; verdict = a published points tally (trend ±2, price vs EMA ±1, MACD histogram sign ±1, RSI zone ≥70 −1 / ≤30 +1, strongest Pattern Radar hit tier-3 ±2 else ±1) with ≥ +3 buy / ≤ −3 sell / else wait; confidence = 45 + 7×|tally| (max 92) for a directional read, 60 − 5×|tally| (min 45) for a wait; the flip line names the exact level whose close-through reverses the call. A lime "Read" chip beside the Patterns chip opens the read sheet (verdict + confidence bar, trend line, flip line, both levels with distances, the four indicator readings citing the LIVE periods — RSI(period) value + zone, EMA(period) + price distance, MACD(params) histogram, Stoch %K — the strongest pattern with its PatternMini + explainer, the full tally, and the honesty block: a computed read from the game's own indicators, it can be wrong, never a promise, opening it changed no coins/positions/orders). `MarketChart` gains a `readLevels` prop: support (teal dashed, "S" tag) + resistance (gold dashed, "R" tag) join the price scale under the same one-chart-span rule and draw ONLY while the sheet is open (the parent passes null on close — Pattern Radar overlay discipline); the levels are narrated in the chart aria-label.
- Sandbox action verification (builder sandbox DB only; baseline getState byte-matched the known record — wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows, "The Commissioner" / Detroit, RSI(3)): getDailyPick at 19:5x Detroit returned today_key 2026-12-04, detroit_hour 19, can_pick false, today null, history []; makeDailyPick(UP) refused with the noon-lock message verbatim and stored nothing (re-read: today still null, no debit). rematchDuel on duel #4 (400 wager, balance 0) refused with both amounts; on void duel #1 refused as not-finished; after a sandbox-only 200-coin sell, rematchDuel on duel #2 created duel #5 — Challenger #1, 100 wager, 4 hours, status active, bot escrow 100 matched — wallet 200 → 100 (exactly the new stake), ledger gained exactly the rematch pair (duel_entry −100 "Rematch vs Challenger #1 — same stakes (4 hours)" + the zero-amount bot-escrow row), and duel #2 stayed byte-identical (completed, 80–30, winner you). getLeagueActivity re-derived the same 9 baseline entries (no pick entries — none settled — and no error from the new kind). Independent chart-read hand-check against a direct Coinbase fetch at build time (24H window): last $44,686.87, window move −15.33%, RSI(3) 0.66, EMA(20) $49,232.88, support $41,679 (window low), resistance $52,564.63 (nearest swing high) — the numbers the in-game read sheet is checked against in the audit probe.
- KNOWN VERIFICATION GAP (stated plainly): the build ran at ~19:45–20:00 Detroit, after the noon lock, so the pick-before-noon happy path (tap UP → locked state) and a live settlement (a due pick paying exactly 10 / missing for 0) could not be observed in the running game this pass — no past pick exists on the record to settle, and the server clock cannot be moved. What WAS observed: the after-noon locked state end-to-end (row + sheet + refusal, no row stored, no debit) and every settlement guard in code (both prices re-read from Coinbase at the two midnights, settled_at once-only claim, miss writes no ledger row). The first real pick window is tomorrow before noon Detroit; the first settlement lands the morning after. If Kass wants the happy path proven sooner, a sandbox-only past-due pick would need a seeded row, which no action writes by design.
- Guardrails held: locked look unchanged (existing violet medallions, lime/gold/red/teal tokens, existing icon set — bitcoin/signal icons reused, no new CSS), zero new stacked blocks (pick = one Home row + sheet; rematch = a button on the existing result cards + duel sheet; read = one chip + sheet + chart overlay while open), BTC/USD only, coin-only economy with server enforcement (pick stakes nothing; rematch debits only the new stake), production data untouched (all verification writes in sandbox databases), nothing deployed.
- In-game probe addendum (audit session 2026-12-05T00-51-37Z, 390px + desktop frames, zero console errors throughout): the Daily Pick Home row + sheet were driven — sheet shows the after-noon "Today's pick is gone" state, the empty-history line, and the settlement-method footer, nothing clipped. The Battle result-card Rematch button was tapped in the running game (Challenger #1 card, 100 coins): the VS intro played over the card (fox vs whale, BTC/USD · 4 HOURS), the toast read the server's message verbatim ("Rematch on — you vs Challenger #1, 100 coins each, pot 200. Only the new 100-coin stake was charged; the finished duel stays settled."), the Battle banner went to "2 duels live in the arena", and the Home hero settled at 0 free coins / 628 in BTC (exactly the new stake gone). The Read sheet was driven twice: with RSI(3) it read SELL 73%, "Downtrend — BTC lost 15.4%", flip line at resistance $52,564.63, support $41,679, RSI(3) 0.7 oversold — every figure matching the independent Coinbase recompute to the cent (RSI 0.66 → 0.7); after changing RSI 3 → 4 in the indicator sheet and saving (toast "Indicator settings saved"), the re-opened read cited RSI(4) 1.7 oversold and the settings note re-rendered as "change RSI(4)…", with the full tally in the live tree (trend −2, below-EMA −1, MACD −1, RSI +1, Bearish Engulfing −1 → −4 → SELL 73%) and the honesty paragraph verbatim. With the sheet closed, the chart showed no S/R lines (only the BB caption) — overlay discipline confirmed. Two probe artifacts noted, neither a defect: the wallet pill's animated counter froze at its start value under the probe's virtual clock in two frames and settled to the true 0 in later frames (the state math — sparkline total 628 = 0 free + 628 BTC — proved the balance throughout), and the probe cannot wheel-scroll inner sheet containers (the pass-34 limit), so the read sheet's lowest rows were confirmed from the live accessibility tree rather than a scrolled frame.

## Edit 2026-11-28 (thirty-fourth pass) — Indicator sheet scroll fix (Kass's direct order) + full-game click-through audit
- Verbatim request: tapping an indicator on Trade opens its settings sheet, but the sheet cannot be scrolled — the gesture scrolls the page behind it instead. Fix on the spot, apply the same lock-and-scroll-inside behavior to every sheet/pop-up in the game, then click through EVERY control in the running game at 390px, fix every bug found (or list + fix all at once), and recheck until no bugs are left.
- ROOT CAUSE (two stacked defects, both confirmed in the running game, not just in code): (1) The Trade tab's sheets (indicator settings, alerts, orders, Pattern Radar, Coach's Review) are rendered inside the tab's `<section>`, which carries the `.stagger-in > *` entrance animation with fill `both` — the retained final-keyframe `translateY(0)` makes the section a containing block for `position: fixed` descendants forever, so those sheets rendered in page flow at the section's bottom (~y 1699 in probe coordinates), off-screen, while their backdrop covered the visible page; scroll gestures then moved the page under the backdrop — exactly Kass's report. The app-level detail sheets (room/player/badge/levels/shop/quests/activity/duel) render outside the stagger container and were never mispositioned. (2) Even where a sheet was on screen, nothing locked the shell's real scroll container: the game scrolls `[data-generated-space-root]` (position: fixed, overflow: auto), BottomSheet locked only body/documentElement (which never scroll here), and the indicator + avatar sheets locked nothing at all; the indicator sheet also opened with `scrollIntoView`, which scrolls every scrollable ancestor including the page behind.
- Fix (client-only, `client/src/App.tsx` + `client/src/theme.css`; no server, schema, migration, or data change): (a) `.stagger-in > *` animation fill `both` → `backwards` (delays still covered; the transform is released when the entrance ends, so fixed sheets are viewport-fixed again). (b) ONE shared `useSheetScrollLock` hook, refcounted: locks `[data-generated-space-root]` + body + documentElement (overflow hidden→clip), saves/restores the container's exact scrollTop on close, and swallows touch/wheel/scroll-key gestures landing outside a sheet's `[data-sheet-scroll]` area (the gesture guard is what holds on iOS, where overflow locks on inner scrollers are ignored). Wired into BottomSheet (alerts, orders, Pattern Radar, Coach's Review, room, duel, player, badge, trophy, activity, quests, Pattern Hunter, cosmetics shop, levels — all through the one shell), IndicatorSettingsSheet, AvatarPickerSheet, and the welcome-tour replay overlay (converted from an in-page absolute div to a fixed `TourOverlay` with its own locked scroller). (c) Every sheet scroller now carries `data-sheet-scroll` + `overscroll-contain` + `touch-pan-y` + the new `.sheet-scroll` momentum rule in theme.css. (d) The indicator sheet's open-at-section now sets the sheet's own `scrollTop` directly instead of `scrollIntoView`.
- BUG-2 found by the click-through and fixed in the same pass: `useAnimatedNumber` clamped its progress only above (`Math.min(1, …)`); a rAF timestamp preceding the `performance.now()` start makes t negative and the ease explodes — in the running game the wallet pill rendered −88,091,470 / −2,523,018,203,570,588 and duel final scores rendered −1,458,005,126,698,957.0 mid-animation (bounded one-frame overshoot on a real device, unbounded under throttled/virtual clocks). One-line fix: clamp t at 0 as well. Rechecked on the final build: pill reads the true balance, duel scores count 0.0 → 95–65 inside their real range.
- Click-through (390px probe, audit sandbox DB only; zero console errors and zero text issues in every frame; every tab switch landed at the top, refresh reopened on the same tab): HOME — hero buttons (Enter a duel → Battle creator; Trade BTC), streak flame (1 day after the test sell), Daily quests row → QuestSheet (streak card, "Make 3 trades 1 of 3" from the test sell), Pattern Hunter row → sheet → answered Round 1 "Up" → "Correct read — +5 coins", reveal candles + "BTC moved +1.42%… the answer was Up" + "Your RSI(3) read 44 at the cut", Next Round offered. BATTLE — room card → RoomSheet (stakes ladder, 3W–0L record, rival picker; BearTrap selection tapped), Close, Enter Rookie Rumble → creator with wager 50 / pot 100; empty-opponent submit stopped by native required-field validation; duel create flow end-to-end (filled Nova / 10 coins → ESCROW & OPEN ROOM → toast "Duel created — wager escrowed", pinned LIVE SCOREBOARD appeared, Battle badge 1) → bot accept tapped → VS intro overlay caught mid-flight (Owl + level badge vs Nova) → duel ACTIVE, pot 20 → scoreboard tap → DuelSheet → Void (refund) inside the sheet → sheet closed, duel voided. TRADE — chart type Candles/Line/Heikin-Ashi, ranges 24H/7D/1M all switched; indicator chips: RSI sheet opened scrolled to the RSI section (frame shows Std. deviations / RSI(3) / MACD / Stoch in the sheet's own scroll area), Increase RSI period 3→4 live (heading RSI(4)); Stoch sheet opened at the bottom — %D slider, Save settings (y 716) and Cancel (y 776) on screen; Save tapped → sheet closed, settings saved, Trade page back at the top unmoved (Chart heading y 73); Cancel path rechecked on the final build the same way. Pattern Radar chip → sheet (14 groups) → row tap → sheet closed, gold highlight + explainer strip, Clear removed it. Alerts bell → sheet (empty state), Orders button → sheet (empty state + bracket rules), both closed clean. Sell jump → ticket (SELL side, chips 10/25/50/100/Max all present) → 10-coin sell executed at the live price (toast "Sold 0.00016739 BTC for 10 coins @ $59,740.39") → Coach's Review opened on its own (Poor trade, Score 14/100, RSI(3) entry line) → closed; trade history gained the Nov 28 sell on top. LEAGUE — podium + standings rows → Nova PlayerSheet (Challenge Nova button) → Challenge → Battle creator prefilled "Nova"; head-to-head compare + Activity row + Trophy Shelf confirmed present in the tree. PROFILE — Levels ring → LevelsSheet (Level 2 Apprentice, 118 XP after the test sell: 111 + 5 trade + 2 streak day); badge tap → BadgeSheet; player-card tap → own PlayerSheet; avatar Edit → AvatarPickerSheet → picked Owl + Violet ring → Save → picker closed and the card/app-bar now show Owl with a violet ring ("currently Owl").
- NOT individually driven (probe limits, stated plainly — not claimed as verified): the probe cannot scroll inner sheet containers or reach controls below its candidate window, so these were not tapped in-game this pass: the bracket form on the position card (verified end-to-end in the 31st pass against unchanged code), the League Activity sheet + Trophy sheets below the League fold (same BottomSheet shell as the eight sheets driven here; the feed's 9 entries were server-verified in the 29th pass), Home Featured-Room Enter buttons (same challengeRival handler driven via RoomSheet/RoomPicker/PlayerSheet), Profile's Customize row / Settings / Wallet below the card fold (CosmeticsSheet is the same BottomSheet shell; the audit's own sandbox trace shows the level-grant cosmetic row), the chart scrub pin gestures (drag — the probe has no drag; pin menu verified in the 31st pass), and the RoomSheet's bottom Join button (its rival-pick + Enter paths were driven). Onboarding's first-run flow was not re-driven (the audit record is already onboarded; the tour replay overlay received the same lock + fixed conversion in code).
- Guardrails held: locked look unchanged (one CSS fill-mode change, one `.sheet-scroll` rule, no visual redesign), game data untouched (durable getState byte-identical before/after: wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows, profile "The Commissioner" / Detroit, fox/sky, RSI(3) settings; every probe write — sell, quiz answer, duel create/void, avatar save — landed in sandbox databases only), nothing deployed.

## Edit 2026-11-28 (thirty-third pass) — Pattern Radar, Trade tab only (nightly upgrade, candlestick pattern scanner)
- Verbatim request: add Pattern Radar — a live candlestick pattern scanner — to the Trade tab only. A "Patterns" chip on the Trade chart scans the last real Coinbase candles and lists the classic patterns that just fired (bullish/bearish engulfing, hammer, shooting star, doji, morning/evening star, harami, three white soldiers / three black crows), each as a small colored miniature of the actual candle layout (green bullish / red bearish), strongest signals first, weaker single-candle signals last, with a "+N" collapse when several fire on the same candle. Tap a pattern → those candles highlight on the chart and a one-line explainer appears. The scan reads the player's live indicator settings where they matter (the context line cites the player's RSI). Nothing is stored or faked: the scan recomputes from real candles on open. Locked look; BTC/USD only; production data untouched (sandbox-only testing).
- Client-only edit (`client/src/App.tsx`); no server action, schema, migration, or stored data — the radar is a pure function of the candles the chart already fetches. `scanPatterns(cs, skipOpenLast)` scans the chart's VISIBLE window (24 hourly / 28 six-hour / 30 daily real Coinbase candles — the exact candles drawn, so every hit is hand-verifiable on the chart) with the standard textbook definitions, documented in the code header: long body = |body| ≥ 50% of range; doji = |body| ≤ 10% of range; engulfing = second body fully contains the first (at least one side strict); harami = smaller body fully inside a prior long body; hammer / shooting star = one wick ≥ 2× body, other wick ≤ 10% of range, against the prior 5-candle trend (net close change strictly before the pattern, computed inside the visible window); morning / evening star = long first candle, star body ≤ 30% of the first body held at/past the first close, third candle closing back past the first body's midpoint, against the prior trend; soldiers / crows = three long bodies, each opening inside the prior body and closing further the same way, extreme wick ≤ 30% of range. The still-forming final candle is never scanned (its shape is not final), so every hit ends on a closed candle. Ordering: tier 3 → tier 2 → tier 1; inside a tier the stronger family first (stars before soldiers/crows, engulfing before harami, hammer/shooting star before doji), then most recent. `groupPatternHits` collapses hits ending on the same candle into one row — the strongest leads, the rest sit behind a gold "+N" chip that expands inline ("Also fired on this candle"). `PatternMini` draws the pattern's actual candles from their real OHLC on their own scale, lime when the candle closed up, red when down (the same rule the chart uses).
- Surfaces: ONE violet "Patterns" chip (existing `candles` icon, purple-card2 fill, violet inset ring) in the chart card's indicator-chips row, apart from the settings chips, with a gold badge counting the live scan's pattern groups. It opens a `patternsOpen` BottomSheet ("Pattern Radar") whose subtitle names the window ("Live scan of the 24 real Coinbase candles on your chart (24H view) — recomputed from the candles every time you open it; nothing is stored." + the still-forming note when it applies); opening the sheet also refetches the candle query, and the list is derived from that query's data at render time, so a stale list is impossible by construction. Each row: miniature, name, bias chip (lime Bullish / red Bearish / gold Neutral), "{Three|Two|Single}-candle signal · {Detroit time} ET", and the RSI context line — Wilder RSI from the chart's own `rsiSeries` over the full 300-candle history (same warm-up as the chart) at the pattern's last candle, using the player's LIVE `indSettings.rsiPeriod`, printed to one decimal like the chart's RSI readout, with the standard zone (≥70 overbought / ≤30 oversold / else mid-range). Tapping a row captures the hit (name, bias, explainer, RSI line, and its candles' TIMESTAMPS) and closes the sheet: `MarketChart` gains a `highlightTs` prop that draws a gold band (13% fill + gold top/bottom rules) behind each flagged candle slot, matched by timestamp so a window refresh can never shift the highlight onto the wrong candles, and narrates the highlight in the chart aria-label; a violet explainer strip under the chart (bracket-draft-strip precedent) shows the bias chip, name, end time, the one-line explainer, the RSI line, and a Clear button. Switching the chart range clears the pick (the window's candles and granularity changed under it). Honest empty states: candles unavailable → nothing-to-scan message; no hits → "No classic patterns in these candles right now" with the rescan note. Footer states the ordering and the definitions used.
- Sandbox + probe verification (390px, audit browser's own sandbox DB, driven like a player; zero console errors and zero text issues in every frame): baseline getState byte-matched the known record (wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows, profile "The Commissioner" / Detroit, RSI period 3). An independent copy of the detector run against a direct Coinbase fetch produced 15 hits / 14 groups on the live 24H window; the app's chip badge read 14 and the sheet listed exactly those 14 groups in order (Bullish Engulfing 8:00 PM · Bearish Engulfing 4:00 AM · Bullish Engulfing 3:00 AM · Bullish Harami 10:00 PM · Bearish Harami 9:00 PM · Bearish Harami 7:00 PM +1 · Bearish Harami 11:00 AM · Bullish Harami 10:00 AM · Doji 4:00 / 2:00 / 1:00 / 12:00 PM · Doji 7:00 / 6:00 AM). Hand checks candle-for-candle against the getBtcCandles action output (the exact data the chart draws): Bullish Engulfing — prev O 59,858.49 / C 59,833.81 (bear), next O 59,833.81 ≤ prev close, C 60,119.76 ≥ prev open 59,858.49 (containment, strict on the close side); Doji 1:00 PM — O 59,846.60 / H 59,914.68 / L 59,717.06 / C 59,843.27, body 3.33 = 1.7% of the 197.62 range ≤ 10%. Near-misses correctly absent (an engulfing failing containment by $0.01 on the open; a three-black-crows failing the open-inside-prior-body test by $0.50). Every row's RSI line matched an independent Wilder RSI(3) computation to the decimal (82.7 / 53.8 / 79.0 / 55.6 / 47.3 / 55.0 / 33.6 / 37.1 / 24.8 / 32.1 / 32.7 / 32.8 / 47.5 / 57.0) — the label reads RSI(3) because the player's stored period is 3, not the default 14. Tapping the Bullish Engulfing row closed the sheet, drew gold bands over exactly its two candles, and the strip showed its explainer verbatim plus "Your RSI(3) read 82.7 at that candle — overbought ground"; Clear removed both. The 7:00 PM group expanded via its gold +1 chip to reveal the Shooting Star (same candle, same RSI 55.0); tapping it highlighted exactly one candle with the shooting-star explainer. Freshness: opening the sheet refetches candles; after the 06:00 UTC hour rolled, the window shifted one candle and the scan tracked it (same patterns at shifted indices, badge still 14); switching to 7D cleared the pick and produced a wholly different, correct list (10 groups over the 28 six-hour candles, subtitle updated). Sheet rows, miniatures, and footer verified unclipped at 390px by screenshot; the only probe clip flag is the chip badge's intentional 6px overhang (the same badge treatment as the bell/orders buttons, fully readable in frames) plus a pre-existing 1×1 visually-hidden label unrelated to this edit.
- Guardrails held: locked look unchanged (existing violet card fill, gold/lime/red tokens, existing `candles` icon, no new CSS), Trade keeps its blocks (one chip on the chart card; results live in the sheet; the highlight lives on the chart; the explainer strip is transient selection UI like the bracket-draft strip — no new stacked block, no duplicated stat), BTC/USD only, coin-only economy untouched (the radar reads candles and writes nothing), production data untouched (durable row total 49 before and after; all probe activity in sandbox sessions), nothing deployed.

## Edit 2026-11-28 (thirty-second pass) — Trader Levels + XP, Profile identity (nightly upgrade, XP / battle-pass progression pattern)
- Verbatim request: add Trader Levels + XP — a player level (Rookie → … → Legend) earned from real actions only (trades, duels won, quests completed, quiz rounds aced, streak days kept); the level shows as a ring/badge on the avatar everywhere it renders (Profile card, Home app bar, League standings, Battle VS screen); each level-up unlocks a cosmetic from the shop's catalog, earned by playing at no coin cost; a level-progress ring on the Profile player card opens a levels sheet showing the ladder, the exact XP, and the next unlock; XP is server/ledger-derived only (no client call can grant it); levels grant cosmetics only, never coins or power; XP sources and amounts documented exactly in the levels sheet and computed from the real stored record; fixed published ladder; an unlocked cosmetic appears in the shop as owned, equips, and renders in all four avatar spots; level-ups visible via a level-up moment; locked look; BTC/USD only; production data untouched (sandbox-only testing).
- Design decisions where the brief left room: the pre-existing MMR-derived "level" displays (levelOf) were fake XP in the brief's sense — the player's own surfaces now show the real XP Trader Level (app bar line, Profile card, player sheet), while levelOf survives only where it was always an MMR-band number for both sides (bot league cards, the head-to-head compare — relabeled "MMR level"). XP amounts: trade +5, duel win +25, quest claimed +15, quiz round correct +10, streak day +2. Ladder (fixed, published in the sheet): L1 Rookie 0 · L2 Apprentice 50 → Teal ring · L3 Trader 150 → Violet nameplate · L4 Sharpshooter 300 → Lime Surge frame · L5 Veteran 500 → Frost ring · L6 Market Pro 800 → Gold nameplate · L7 Whale 1,200 → Violet Aura frame · L8 Elite 1,800 → Crimson ring · L9 Master 2,600 → Lime Glow nameplate · L10 Legend 3,600 → Champion Gold frame. ring-ember stays coin-only (the shop's top ring is not on the ladder).
- Server (no migration — XP is derived, never stored): ONE new action (41 total), `getTraderLevel`, request `{}` — it takes no numbers, so nothing a client sends can move XP. `computeTraderLevel` counts the real record: trades = all rows in `trades` (market/limit/bracket executions all land as trade rows); duel wins = completed duels with winner "you"; quests = `quest_claims` rows (a row exists only after the server verified completion at claim time); quiz = `pattern_hunter_plays` rows with correct = 1; streak days = `countedStreakDays`, the counted set the League feed's streak milestones already use (activity days ∪ freeze-save days ∪ the current streak's one bridgeable free-freeze head gap, mirroring computeStreak's walk). The response carries the exact XP, level, next rung, xp_into_level / xp_span / progress, the five sources with each/count/xp, the full ladder with unlock item ids/names + reached flags, and `granted`. `grantLevelUnlocks` runs inside the same call: for every reached rung whose catalog item isn't owned and a player card exists, it inserts the SAME `cosmetic_purchases` row a purchase writes, at price 0 — so the unlock shows as owned in the shop, equips through `equipCosmetic`, and renders through the existing ring/frame/nameplate paths. No wallet write, no ledger row: a grant moves zero coins (verified below). `getState` profile gains `level_cosmetics` (owned item ids whose purchase row is price 0) so the shop can label level rewards exactly, distinct from coin purchases.
- Client (`client/src/App.tsx`, `client/src/avatars.tsx`, `client/src/theme.css`): avatars.tsx gains `LevelRing` (SVG progress ring, lime arc on slate track, dashoffset transition; reduced-motion inherits the global button/animation rules) and `AvatarWithLevel` (AvatarFace + lime level-number badge at the lower-right edge, sized by avatar size; null level renders the plain face so no wrong number flashes). Spots: Home app bar (38px + the sub-line now reads "{LevelName} · Level N · MMR"), League podium + standings row for your seat only (bots get no badge — no XP record), Battle VS room (56px) and VS intro overlay (76px), player sheet header for your card (76px). Profile player card: the avatar now sits inside the LevelRing (120px outer / 104px face) as a button opening the new `levels` kind on the single detailSheet state; the old decorative "Edit" chip became the real avatar-picker button (bottom-left); the level badge shows the real level; the center line reads "{LevelName} · Trader Level N"; the old fake MMR XP bar now shows real xp_into_level/xp_span with "XP to {next name}" (or "Legend — top of the ladder"). `LevelsSheet` (shared BottomSheet): header card (ring + avatar, level, exact total XP, progress toward next, next unlock named), "How XP is earned" — the five sources with +each XP, the player's real count, and the XP each produced, plus a total row and the derivation note; "The ladder" — all ten rungs with thresholds, unlock names, and Yours / Unlocked / Locked chips (current rung highlighted, "you" pill); a button into Customize; and the cosmetics-only note. Level-up moment: an App-level watcher compares the derived level to `ptl:trader-level-seen` in localStorage (first read only seeds it — no retroactive celebration); on a rise it moves the marker first (never replays) and mounts `LevelUpOverlay` (~2.6s, `.levelup-life` / `.levelup-pop` in theme.css, VictoryBurst reused, ring at the new progress, unlock named) — under reduced motion it toasts the same facts instead and the overlay never mounts. The shared `refresh()` now also invalidates the traderLevel query, and the query polls on the board's 15s cadence. CosmeticsSheet: level-granted items carry a lime "Level reward — earned free at Level N · Name" line; unowned ladder items carry "Or earn it free at Level N · Name"; subtitle/footer updated so coin purchases and level rewards are never confused. League compare row relabeled "MMR level"; onboarding preview now reads "Rookie · Trader Level 1" (a new player's true state: 0 XP).
- Sandbox verification (builder sandbox DB only; the live record was never touched): baseline getState byte-matched the known record (wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows, profile "The Commissioner" / Detroit, owned_cosmetics []). First getTraderLevel returned exactly the hand-computed derivation — XP 111 (trades 6×5=30, duel wins 3×25=75, quests 0, quiz 0, streak days 3×2=6 — activity days Oct 30 / Nov 16 / Nov 17 Detroit), Level 2 Apprentice, progress 61/100, granted [ring-teal]; a second call granted [] (idempotent). buyCosmetic(ring-teal) then refused as already owned with no charge; equipCosmetic(ring-teal) equipped it (ring_color "teal"); getState showed level_cosmetics [ring-teal] with wallet still 0 and the ledger still exactly 20 rows — the grant moved no coins and wrote no ledger row. Live XP path: one 10-coin BTC sell → XP 118 (+5 trade, +2 as today became a counted streak day, 3→4); two more sells completed today's "Make 3 trades" quest; claimQuestReward paid its normal +20 coins and XP rose to 143 (quest source 1×15 exactly); two more sells crossed 150 → Level 3 Trader, granted [plate-violet]; equipCosmetic(plate-violet) set nameplate_style "violet". Final sandbox state reconciles: wallet 70 = 5×10 sells + 20 quest reward; ledger 26 rows = 20 baseline + 5 trade_sell + 1 quest_reward (zero rows from level grants); MMR 1075 and all 4 duels byte-identical throughout. No action accepts an XP amount (getTraderLevel's request is `{}`), and grep confirms computeTraderLevel / LEVEL_LADDER are read only by getTraderLevel — no duel, trade, scoring, or wallet path reads level state. Rendered 390px probe + tap-through verification runs in the audit pass for this build.
- Guardrails held: locked look unchanged (existing lime/gold/violet tokens, LevelRing + badge reuse the card's existing badge treatment, two new keyframes in the existing motion family with reduced-motion kills), Profile keeps its blocks (card / ONE Customize row / settings / wallet — the ring lives ON the card's avatar, everything else in the sheet), no stat duplicated (the card's old MMR bar was replaced, not duplicated), BTC/USD only, coin-only economy untouched (grants write no wallet/ledger rows), production data untouched (all verification writes in the sandbox), nothing deployed.

## Edit 2026-11-27 (thirty-first pass) — OCO Bracket Orders, Trade tab only (nightly upgrade, OCO bracket pattern)
- Verbatim request: add OCO bracket orders to the Trade tab — attach a bracket to an open BTC position (take-profit above entry, stop-loss below, set from the position card or the chart); whichever level the live Coinbase spot touches first closes the whole position at the real live price and the other leg cancels itself in the same server step; both legs draw on the chart as dashed lines (lime TP / red SL) with gutter tags next to the limit-order lines; manage/cancel from the existing Orders sheet; one bracket per open position; honest refusals (TP below entry / SL above entry refused; a bracket on a closed position refused, not stored); server-enforced only, evaluated only against the live Coinbase spot, whole coins, no fee, existing market-trade math; a bracket can never close a position twice; zero new stacked blocks; locked look; BTC/USD only; production data untouched (sandbox-only testing).
- Server: migration `0016_bracket_orders_table.sql` adds `bracket_orders` (id, take_profit, stop_loss, entry_price + qty snapshots of the position at set time, created_at) — a stored row IS the active bracket (at most one row ever; create refuses a second). Four new actions (40 total): `getBracket`; `createBracket` (levels rounded to cents; refuses with the reason when there is no open BTC position, when a bracket already exists, when TP ≤ entry or SL ≥ entry for the long position, and — against a fresh server-side Coinbase read — when TP ≤ live spot or SL ≥ live spot, so a leg can never be born already-touched; refuses outright when Coinbase is unreachable, since a bracket is checked against the live price); `deleteBracket` (row removal clears both legs at once); `fillBracketLeg` — the fill claim, mirroring `fillLimitOrder`: trusts no client price, re-fetches the live spot server-side, fills only when its own read touched the NAMED leg (TP: spot ≥ level; SL: spot ≤ level), enforces the 60-trades/hour cap (bracket stays active while it applies), then claims by deleting the bracket row BEFORE the close writes — so the other leg is cancelled in the same step and can never fill — and closes the WHOLE position with the market close-all math (credit = round(qty × live price) whole coins, no fee; wallet credit, `trade_sell` ledger row labeled "Bracket take-profit/stop-loss filled — … ; other leg cancelled", trade row noted "Bracket take-profit/stop-loss · N coins out" for the Coach's Review parser). If the position was already closed another way, the touched claim cancels the stale bracket with the reason and sells nothing — never a second close.
- Evaluation (client, app-level in `App` beside the limit-order watcher, so a leg can fill on any tab): a watcher polls `getBracket` (15s) and shares the `getBtcSpot` poll (10s, now also enabled while a bracket is active). The bracket gets a baseline (first live spot seen after it appears); a leg touches only on a real crossing INTO its level (TP: cross up to ≥; SL: cross down to ≤), so a bracket never fires off the price it was set at. On a touch the watcher claims via `fillBracketLeg` and toasts ONLY the server's filled/cancelled message verbatim; a not-yet-touched answer restores the baseline for a later retry.
- Client (`client/src/App.tsx` only): `MarketChart` gains a `bracket` prop — both legs join the price scale under the same one-chart-span rule as alerts/orders and draw as dashed lines (dash 6 3, lime TP / red SL) with whole-dollar gutter tags ("TP 59,730" / "SL 59,300", rounded so the 57px gutter tag can never clip), narrated in the chart aria-label; the scrub pin gains outlined "TP at $X" / "SL at $X" chips — pinning one leg stores it in a draft (hint strip under the chart shows both legs + Clear), pinning the second leg sets the bracket through `createBracket` (server validates; refusals land on the feedback line). Position card (inside the existing purple card — no new block): no bracket → "Set bracket — TP / SL" button opening an inline form (TP/SL dollar inputs via `FIELDS.createBracket`, prefilled just outside both entry and live price, inline refusal text from the server verbatim, Set / Not now); bracket active → TP (lime) / SL (red) rows, the OCO rule line, Manage (opens the Orders sheet) + Cancel bracket buttons. Orders sheet (same sheet, retitled "Orders"): the bracket renders first as an OCO card (entry, set time in Detroit time, TP/SL rows, per-card cancel), the empty state and footer count the bracket alongside the limit orders, and the chart-controls orders button badge counts orders + bracket. Locked look unchanged (existing lime/red tokens, no new icon, no new CSS).
- Sandbox verification (builder sandbox DB only; the live record was never touched): baseline getState byte-matched the known record (wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows; live spot $59,847.77, below entry). Refusals, each naming both amounts and storing nothing: TP $60,000 ≤ entry refused; SL $65,000 ≥ entry refused; SL $59,900 (below entry but above the server's fresh live read $59,842.05) refused as would-trigger-now; a bracket with no open position refused; a second bracket while one was active refused. Valid bracket TP $65,000 / SL $59,000 stored with entry/qty snapshots; claims for both legs against the server's own read $59,827.04 returned filled=false and the bracket stayed active; deleteBracket cleared it and a later claim on the cancelled id returned filled=false (never fills). Live fills at real Coinbase prices: after a sandbox close-all (+1,108) and a fresh 500-coin buy (entry $59,805.47), bracket TP $59,900 / SL $59,739 — the stop-loss leg filled at the server's live $59,710.625 for exactly 499 coins (round(0.00836044 × 59,710.625)); position gone, ledger "Bracket stop-loss filled — …; take-profit leg cancelled", trade "Bracket stop-loss · 499 coins out", wallet 608 → 1,107; a take-profit claim on the filled bracket returned filled=false (no double close). Take-profit-first: fresh 500-coin buy (entry $59,704.49; an interim TP $59,709.49 was honestly refused because spot had bounced to $59,722.57), bracket TP $59,730 / SL $59,300 — TP claim held at $59,724.28, then filled at live $59,730.815 for exactly 500 coins, SL claim after returned filled=false. Stale bracket: bracket set, position closed by a manual market sell, SL claim on the touch returned cancelled=true with the reason, sold nothing, bracket cleared. Final sandbox state reconciles to the coin (wallet 1,107 = 0 +1,108 −500 +499 −500 +500 −500 +500 −100 +100 across the real executions); profile "The Commissioner" / Detroit, MMR, and all 4 duels byte-identical throughout. Rendered 390px probe + tap-through verification runs in the audit pass for this build.
- Orphan fix (added after the first audit's content critique flagged it): a bracket guards the EXACT position it was set against, so any position-changing trade executed outside the bracket now dissolves it in the same server step — `clearBracket` is called by `buyBtcWithCoins`, `sellBtcForCoins` (partial sells included), both `fillLimitOrder` fill paths, and the owner-only `deletePosition` when the removed row is BTC; the trade's own confirmation message gains "Your bracket was cancelled — this trade changed the position it guarded, so its legs are cleared." whenever one was dissolved, and the client's shared `refresh()` now also invalidates the bracket query so the chart lines clear immediately. As a second line of defense, `fillBracketLeg` re-verifies the stored entry/qty snapshots against the live position after its claim and cancels (never fills) on a mismatch. Re-verified in the sandbox: bracket set, then a manual close-all — the sell's message carried the cancellation note, `getBracket` was null immediately (previously it survived until a leg touched), and a claim on the dissolved bracket returned filled=false; a 50-coin partial sell dissolved a fresh bracket the same way.
- Rendered probe verification (390px, audit browser's own snapshot DB, driven like a player; zero console errors in every frame): Trade tab → Buy jump → 100-coin chip → BUY executed (toast "Bought 0.00167405 BTC with 100 coins @ $59,735.26. 1007 free coins left") and the position card grew the "Set bracket — TP / SL" button. Form opened with labeled, prefilled inputs (TP $60,929.96 / SL $58,536.03); a TP of $59,000 was refused inline in red with the server's message verbatim and nothing stored. Valid TP $59,900 / SL $59,500 set through the form — toast confirmed, card switched to Manage / Cancel bracket, orders button read "bracket active" with badge 1. First chart frame exposed a real defect the brief names: the SL gutter tag was clipped under the last-price tag when levels sit close — fixed with gutter-tag de-collision (the dashed line stays at the true level; a leg tag shifts just enough to clear the price tag and the other leg tag), re-probed to a clean readable stack "TP 59,900 / 59,773.66 / SL 59,500". Orders sheet opened with the OCO bracket card (entry, set time, TP/SL rows, cancel); cancelling there toasted "Bracket cancelled — … both cleared", and the re-probed chart showed both lines and both tags gone and the orders button back to no-bracket. Chart pin flow: a click pinned the crosshair and the menu offered "Pin $59,729.37 as the bracket take-profit / stop-loss level"; pinning TP toasted the pin-the-other-leg guidance and lit the draft strip; pinning SL at the same level completed the pair and the server's refusal (TP below entry) surfaced on the persistent feedback line — chart-pin refusals originally wrote only to the closed form's error state, fixed by also routing them to the feedback line; Clear emptied the draft. The one thing the probe cannot do is pin two DIFFERENT candle levels (its taps land at the chart's center), so a valid two-pin chart set could not be completed in the probe — the pin path calls the same `createBracket` the form set was verified through, and both pin chips, the draft collection, and the refusal surfacing were observed live. A live leg fill through the in-app watcher likewise rests on the action-level fills at real Coinbase prices above plus the watcher's shared rails with the shipped limit-order watcher (same baseline/crossing discipline, same spot poll); the probe session's bracket sat $170–$400 from spot and did not touch during the session.
- Guardrails held: locked look unchanged (existing lime/red tokens and button shapes, no new icon or CSS), Trade keeps its blocks (legs live ON the chart; controls inside the existing position card and Orders sheet — no new stacked block, no duplicated stat), BTC/USD only, coin-only economy with server enforcement, production data untouched (all verification writes in the sandbox), nothing deployed.

## Edit 2026-11-24 (thirtieth pass) — Tab navigation fixes: scroll-to-top on switch + refresh stays on the tab (Kass's direct order, reported 2026-11-23)
- Verbatim request: switching bottom tabs (Home / Battle / Trade / League / Profile) must start the new page at the very top, and refreshing must stay on the current page instead of returning to Home.
- Root cause (found in the SDK shell CSS, `node_modules/@hatch/space-sdk/styles.css`): the page itself never scrolls — `[data-generated-space-root]` is `position: fixed; overflow: auto`, so it is the real scroll container. The old `go()` called `window.scrollTo({ top: 0 })`, which never moved that container, and the tab was a plain `useState<TabKey>("home")` with no persistence, so every reload defaulted to Home.
- Client-only fix (`client/src/App.tsx`); no server, schema, migration, or data change. All scroll reads/resets now target the real container via `mainScrollTop()` / `setMainScrollTop()` helpers (window fallback only if the container is missing). (1) Tab switch scrolls to top: `go()` only changes state; a `[tab]` effect — which runs after the new tab's content has committed — resets the container to 0 (immediately + one rAF re-assert) and forgets that tab's saved scroll position, so the landing is always the top. Tapping the already-active tab does the same reset in place (standard app behavior) and clears its saved position. (2) Refresh stays on the tab: the active tab initializes from `localStorage["ptl:active-tab"]` (validated against the five TabKeys) and is re-saved on every tab change plus a pagehide/visibility flush. (3) Scroll position restore: each tab's container scrollTop is saved rAF-throttled (capture-phase window scroll listener, since container scrolls don't bubble) into `localStorage["ptl:tab-scroll"]`; on load, once state has loaded and the player was already onboarded at load time, a restore effect re-applies the restored tab's saved position over a few timed attempts (rAF / 80 / 250 / 600 ms) while the page finishes growing, never pulling the player back past a spot they've scrolled beyond. `history.scrollRestoration` is set to "manual" so the browser doesn't fight the restore. First-run flow is untouched: scroll positions are recorded only while the game screen is up (`inGameRef`), no restore runs while onboarding owns the screen, and finishing setup in-session starts the game at the top. The app bar's condensed-on-scroll listener now also reads/captures the real container (same root cause; it previously read `window.scrollY`, which is always 0 in this shell).
- Guardrails held: locked look and simplified one-job-per-tab structure unchanged, game data untouched (no action writes), BTC/USD only, nothing deployed.

## Edit 2026-11-24 (twenty-ninth pass) — League Activity Feed, League tab only (nightly upgrade, league-wire / activity-feed pattern)
- Verbatim request: add a League Activity Feed to the League tab only. ONE tappable "Activity" row opens a feed sheet of auto-generated entries from REAL game events only — duel results, rank changes, badge unlocks, and streak milestones, for the player and bot rivals alike — all derived from the real ledger and records, newest first. Tapping an entry opens the right player card or duel sheet. No invented posts, no fake chat, no fake social. Locked look, zero new stacked blocks on League, BTC/USD only, coin-only economy, existing game data untouched, nothing deployed.
- Server: ONE new read-only action (39 total), `getLeagueActivity` — no migration, no stored feed rows; the feed is DERIVED on every read from the duels / wallet_txns / trades / streak_saves tables, so an entry exists only when a real row backs it. Duel entries: every completed duel (winner, final score, pot = wager + matched escrow from the duel row, the settle rule's MMR ±). Rank entries: the standings replayed duel by duel — bot seats are the published league cards mirrored server-side as `BOT_LEAGUE_CARDS` (name + card MMR, the same numbers the client standings table sorts by), the player's MMR replays with the settle rule (+25 win / −15 loss, floor 0) anchored so the replay ends exactly on the wallet's stored MMR; any seat (you or a rival) whose rank moved at a duel emits an entry at that duel's completed_at. Badge/trophy entries: duel completions, BTC trades, and the ledger replayed in time order (balance = cumulative ledger sum from zero — every balance change writes a ledger row, starter grant included); a badge unlocks at the first event whose running record satisfies it, using `LEAGUE_BADGES` mirroring the client's badgesOf conditions verbatim (First Win / Sharpshooter / Active Trader / Veteran / Coin Baron / League Ready) and `LEAGUE_TROPHIES` mirroring the shelf ladder (1/3/5/10 wins). Streak entries: counted days = activity days (trade or duel created that Detroit day) + recorded streak-save days + the current streak's one bridgeable head gap, mirroring computeStreak's walk (free freeze counts the missed day when its week has no save; an at-risk gap day never counts); chains of consecutive counted days emit a 7/30/100 milestone on the day the chain first reached it, timestamped by that day's latest real activity (else the day's save-row time, else the next counted day's activity). Entries are filtered to ≤ now (never a future event), sorted newest-first (at one instant: duel result, then its rank moves, then unlocks, then streak), capped at 60.
- Client (`client/src/App.tsx` only): League gains exactly ONE doorway row between the standings section and the trophy shelf (violet medallion + existing `bolt` line icon, "Activity", caption = the feed's latest headline, gold "N events" chip) opening a new `activity` kind on the single `detailSheet` state, rendered by `LeagueActivitySheet` through the shared `BottomSheet`. The sheet lists the server's entries verbatim (subject avatar for duel/rank entries — yours or the rival's seeded bot avatar; swords/chart/medal/trophy/flame medallions for the rest; headline, detail, Detroit date+time) and every row is a button into the sheet it names: duel entries → the duel sheet (player-card fallback if that duel aged out of the loaded 50-duel record), rank entries → that seat's player card from the live standings, badge entries → the badge sheet, trophy entries → the trophy sheet, streak entries → the quests/streak sheet. An app-level `leagueActivity` query (15s cadence like the board) feeds both the row and the sheet, and the shared `refresh()` now also invalidates it, so a duel finished anywhere re-derives the feed immediately. Empty record → an honest "Nothing on the wire yet" state. No other tab changed; no stat duplicated (the row carries only the latest headline + count).
- Sandbox verification (builder sandbox DB only; the live record was never touched): baseline getState byte-matched the known record (wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows). getLeagueActivity returned exactly the 9 hand-computed entries for that record, newest first: duel #4 Nova (95–65, 800 pot) + Sharpshooter + Triple Crown at its timestamp; duel #3 HodlQueen (90–40, 400 pot) + "You climbed to #4" + "SteadyEddie dropped to #5" (MMR replay 1000→1025→1050 crossing SteadyEddie's 1035 card); duel #2 Challenger #1 (80–30, 200 pot) + First Win + First Cup. Correctly absent: Coin Baron (ledger replay peaks at 810 < 1,000), Active Trader (6 < 10 trades), Veteran (3 < 5 duels), League Ready (1075 < 1100), and all streak milestones (Detroit activity days Oct 30 / Nov 16 / Nov 17 are singleton chains). Live-path test: a sandbox-only 100-coin BTC sell freed coins, duel #5 vs PixelPete (50 wager) was created, accepted, and completed 88–41 — the feed's new top entry reads "You beat PixelPete · Final 88 – 41 · you took the 100-coin pot · MMR +25", followed at the same instant by its real consequences "You climbed to #3" (MMR 1100 passing KasKing's 1090), "KasKing dropped to #4", and "Badge unlocked — League Ready" (MMR hit exactly 1100); getState reconciled to the coin (balance 150 = 100 − 50 + 100, MMR 1100). Rendered 390px probe + tap-through verification runs in the audit pass for this build.
- Guardrails held: locked look unchanged (existing violet medallion gradient, lime/gold/red tokens, existing icon set — no new icon needed), League keeps its blocks (standings / ONE Activity doorway row / trophy shelf / charts — the feed lives entirely in the sheet), BTC/USD only, coin-only economy untouched (the action is read-only and writes nothing), production data untouched (all verification writes in sandbox databases), nothing deployed.

## Edit 2026-11-24 (twenty-eighth pass) — Pattern Hunter daily chart quiz, Home tab only (nightly upgrade, chart-quiz / pattern-recognition pattern)
- Verbatim request: add Pattern Hunter — a daily chart quiz on Home only. ONE tappable "Pattern Hunter" row opens a quiz sheet; three rounds a day, each a real historical BTC chart snippet from real Coinbase candles with the right edge cut off; one question per round — "What happened next?" (Up / Down / Sideways) or "Name the pattern" from three choices. Each correct read pays 5 coins from the house through the ledger; a perfect day (3/3) pays 25 total; wrong answers cost nothing. The reveal shows what actually happened next on the real candles plus one line tying it to the player's own indicators (RSI at that point, from the player's live indicator settings). One play per day — after finishing, the quiz is locked and the same day's snippets can't be farmed again. Locked look, zero new stacked blocks on Home, BTC/USD only, server-enforced coin economy, real Coinbase candles only, existing game data untouched except quiz rewards the player earns.
- Server: migration `0015_pattern_hunter_plays.sql` adds `pattern_hunter_plays` (day_key, round_index with a UNIQUE (day_key, round_index) index, cut_ts, kind direction|pattern, question, choices JSON, correct_choice, indicator_line, outcome_pct, chosen/correct/reward/answered_at) — a stored row IS the day's round, generated once and never re-rolled. Two new actions (38 total): `getPatternState` (generates + stores today's rounds on first load, then serves them with the snippet candles re-fetched live from Coinbase; `includeReveal` adds answered rounds' post-cut candles) and `answerPatternRound` (server checks the pick against the stored correct choice, claims the round, computes the reward — 5 per correct read, plus a 10-coin perfect-day bonus folded into the final round so a perfect day totals exactly 25 — and pays through the wallet ledger as type `pattern_hunter`; an answered round refuses every later answer, so replay farms nothing).
- Round generation (all server-side, all real): cuts are picked by the quest board's LCG family seeded by the Detroit day number (same day = same three cuts), spaced ≥30 days apart, always ≥48h in the past so every candle is final. Each round fetches a 48-hour window of real Coinbase Exchange hourly candles around the cut: the last 24 before the cut are the snippet, the 6 from the cut decide the outcome (≥ +1% Up, ≤ −1% Down, else Sideways). Round 2 is "Name the pattern": `detectPattern` labels the snippet's actual shape (uptrend/downtrend by third-over-third highs+lows, V-reversal, double bottom, range-bound chop — deterministic tests over the snippet's own closes/highs/lows) with two seeded distractors. The indicator line is the player's own RSI at the cut — Wilder RSI over the real closes into the cut using their stored live `rsiPeriod` (the same math as the chart's `rsiSeries`), falling back to their EMA(period) position, then to the snippet's own 24h move; it is computed at generation and stored, so it always matches the settings the player had when the quiz was built. If Coinbase is unreachable at generation, nothing is stored and the action says so — no invented quiz.
- Client (`client/src/App.tsx` only, plus one `candles` line icon): Home gains exactly ONE row under the Daily quests row (violet medallion, gold candlestick icon, "Pattern Hunter"; caption cycles fresh / in-progress / played states from the server state; gold "25 max" chip before play, lime "+N / Done" chip once locked) opening a new `pattern` kind on the single `detailSheet` state, rendered by `PatternHunterSheet` through the shared `BottomSheet`. The sheet: round dots (current gold, correct lime check, wrong red ×), the snippet as an SVG candlestick chart (`SnippetChart`, snippet-only price scale, Detroit date caption), three full-width choice buttons (▲ Up / ▼ Down / → Sideways for direction rounds), and on answer a reveal — the same chart extended with the real next 6 candles faded past a gold dashed cut line, the verdict (+N coins / no coins lost), the actual outcome ("BTC moved +0.48% over the next 6 hours — the answer was Sideways" / "The pattern was …"), and the stored indicator line. Finishing (or reopening a locked day) shows the score summary: perfect-day gold-wash card or purple card, per-round recap (your pick vs the answer, outcome %, indicator line, +reward), and the midnight-Detroit reset note. No other tab changed; no stat duplicated (the wallet balance already lives in the Home hero).
- Sandbox verification (builder sandbox DB only; the live record was never touched): baseline getState byte-matched the known record (wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows; sandbox profile carries RSI(3) from an earlier settings test). getPatternState generated three real rounds (snippets ending Jul 8 2020, Mar 23 2024, May 8 2024). Hand-checks against direct Coinbase fetches: round 1's next-6 closes (9412.81 / 9416.17 / 9424.85 / 9419.48 / 9437.98 / 9429.99) matched the server's reveal candle-for-candle, outcome 0.00% → "Sideways"; round 3's next-6 matched exactly (−0.16% → "Sideways"); the stored indicator line "RSI(3) read 82" matched an independent Python Wilder-RSI computation over the same 48 real closes (81.67). Answers: round 1 correct → +5 (ledger `pattern_hunter` "round 1 correct"); round 2 answered wrong (detector's stored label "Range-bound chop" — net +0.6% over the snippet inside a 3.3% band) → +0, no ledger row; round 3 correct → +5, day_complete. Replay of round 3 refused ("Already answered — each round pays once") with no second payment. Final getState: wallet exactly 10 (two +5 ledger rows, ids 21–22), MMR / position / trades / duels / profile byte-identical to baseline. The perfect-day bonus path (final round pays 15, day total 25) is exercised in the audit probe against the audit DB's fresh copy of the same deterministic day.
- Guardrails held: locked look unchanged (existing violet medallion gradient, gold/lime/red tokens, one new `candles` line icon in the existing set), Home keeps its blocks (hero / quests row / ONE Pattern Hunter doorway row / rooms-or-checklist / activity — the quiz lives entirely in the sheet), BTC/USD only, coin-only economy with server enforcement (rewards exist only as ledger rows written by answerPatternRound), production data untouched (all verification writes in sandbox databases), nothing deployed.

## Edit 2026-11-23 (twenty-seventh pass) — Limit Orders from the Chart, Trade tab only (nightly upgrade, TradingView / Robinhood limit-order pattern)
- Verbatim request: add limit orders from the Trade chart — scrubbing/long-pressing to a price (the same gesture as the price-alert chips) shows a "Buy at $X" / "Sell at $X" chip; when the live Coinbase spot touches the level the order fills exactly once at the real live price, in whole coins, with the same fee as a market trade (this game charges no trade fee — fills land at Coinbase spot, exactly like the market ticket), then disappears. One-shot only; max 3 active (server-enforced); active orders listed with delete in a sheet opened from the chart area, reusing the alerts-sheet pattern. Buys spend wallet coins; sells close open BTC. Plain limit buy/sell only. An order can never fill twice and is evaluated only against the live Coinbase spot (never stale/replayed); an insufficient-coins buy is refused honestly at set time; a deleted order never fills.
- Server: migration `0014_limit_orders_table.sql` adds `limit_orders` (id, side buy|sell, level REAL, coins INTEGER whole coins, created_at) — a stored row IS an active order, so fill/delete/cancel all remove the row (the price-alerts storage rule). Four new actions (36 total): `getLimitOrders`; `createLimitOrder` (level rounded to cents; refuses a 4th active order; a buy with coins > free wallet balance is refused at set time naming both amounts; a sell is refused at set time with no open BTC position, or when the order exceeds the position's coin value at the live spot with the stored position price as fallback); `deleteLimitOrder`; and `fillLimitOrder` — the fill claim: it trusts no client price, re-fetches the live Coinbase spot server-side, and fills ONLY when its own read has touched the level (buy: spot ≤ level; sell: spot ≥ level), otherwise the order stays active for a later read. On a touch it claims by deleting the row BEFORE the trade writes, then executes with the exact market-trade math (round8 qty = coins ÷ live price, weighted-average cost, wallet debit/credit of exactly `coins`, ledger rows typed trade_buy/trade_sell labeled "Limit buy/sell filled — … (level $X)", trade rows stamped with the exact "N coins in/out" notes the Coach's Review parser reads). If the wallet/position can no longer cover the order at fill time, the order is cancelled (row deleted) with the reason in the message — never filled short, never silent. The market ticket's 60-trades/hour anti-abuse cap also gates fills (order stays active while it applies).
- Evaluation (client, app-level in `App` beside the alert watcher, so orders fill on any tab): a watcher polls `getLimitOrders` (15s) and shares the alerts' `getBtcSpot` poll (10s, now enabled while alerts OR orders exist). Each order gets a baseline — the first live spot seen after it appears — and a touch needs a real crossing INTO the level (`touchedLevel`: buy = cross down to ≤ level, sell = cross up to ≥ level), so an order set at a level the price already sits past never insta-fills. On a touch the watcher claims via `fillLimitOrder` and toasts ONLY on the server's filled/cancelled answer (the server's message verbatim); a not-yet-touched answer restores the baseline so the next crossing read retries. Deleted orders are pruned from baselines and can never fill.
- Chart (`MarketChart`): the scrub pin now opens a small menu at the level — lime "Buy at $X" + red "Sell at $X" in a row, gold "+ Alert at $X" under them (the alert flow is byte-for-byte the shipped one: its direction pick is the same two gold buttons, now one branch of the pin's mode state). Tapping Buy/Sell swaps in the amount pick at the same spot ("Buy at $X — how many coins?" label chip + 10/25/50/100 whole-coin chips in the side's color + Back); tapping an amount calls `createLimitOrder` and clears the pin. Active orders draw ON the chart like alerts: a dashed level line in the side's color (lime buy / red sell) plus a gutter tag ("B 60,442" / "S 60,436"); levels join the price scale only within one chart-span of the visible candles. The scrub hint now reads "release pins Buy / Sell / + Alert chips at that level", and the chart's aria-label narrates active orders.
- Orders button + sheet (Trade chart controls row, beside the bell — no new block): a new `list` line icon button with a lime count badge when orders are active; opens the shared `BottomSheet` listing each order (BUY lime / SELL red medallion, level + spend/sell coin amount, Detroit set time, per-row delete) with the one-shot / live-Coinbase-only / fill-at-live-price / max-3 rules stated in the sheet. Create/delete confirm through the standard toast / feedback line.
- Sandbox verification (action-level, builder sandbox DB only; the live record was never touched): baseline getState byte-matched the known record (wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows). Set-time refusals: buy 10 coins at 0 balance refused naming both amounts; sell 5,000 coins refused (position worth ≈1,119). A deliberate sandbox-only 100-coin market sell freed coins. Limit buy 10 @ $60,442.00 (spot $60,442.26): first fill claim returned filled=false with the server's own read $60,445.80 (not touched — order stayed active); after a real dip the claim filled at the server's fresh live $60,433.505 — trade row "10 coins in" @ 60433.505, ledger trade_buy −10 labeled with the level, wallet 100 → 90 exactly (no fee), position qty/avg-cost recomputed; a second claim on the same id returned filled=false and the order list was empty. Limit sell 10 @ $60,436.00: first claim held (server read $60,427.26 < level), then filled at $60,491.095 — ledger trade_sell +10, wallet 90 → 100. Max-3: three far-level buys set, a 4th refused with the cap message. Delete: order #3 deleted, a fill claim on it returned filled=false (never fills); remaining test orders deleted, table left empty. Fill-time cancel: buy 100 @ $60,484.00 set at balance 100, wallet then drained to 50 by a market buy; the claim touched ($60,477.99) and returned cancelled=true with the honest reason — no trade row, no ledger row written for it. Final sandbox state reconciles to the coin (wallet 50 = 0 +100 −10 +10 −50 across the four real executions; duels, MMR, profile "The Commissioner" / Detroit untouched).
- Platform upgrades v30/v31 (SDK saved-products actions): NOT APPLICABLE — this artifact has no saved-product lists (no `savedProductsAction`, no `ctx.tool.saved_product_lists`, no savedProductLists in space.json; grep over actions.ts/App.tsx is empty). Left unchanged; reported as completed-by-inspection via `upgraded_to_platform_version: 31`.
- Guardrails held: locked look unchanged (existing lime/red/gold tokens, one new `list` line icon in the existing set), Trade keeps its blocks (chart markers + one list button beside the bell + one sheet — no new stacked block, no duplicated stat), reduced-motion respected (no new animations), BTC/USD only, coin-only economy with server enforcement, production data untouched (all verification writes in the sandbox), nothing deployed.

## Edit 2026-11-23 (twenty-sixth pass) — Avatar Cosmetics Shop, Profile → Customize (nightly upgrade, battle-pass / Duolingo-shop pattern)
- Verbatim request: add an Avatar Cosmetics Shop to the Profile tab — the game's first coin sink beyond duel wagers and streak buyback. One "Customize" row on Profile opens the shop as a bottom sheet selling purely cosmetic items for coins only: premium avatar ring colors (beyond the 5 free rings), player-card frames, and nameplate styles for the standings rows. Flat prices 25–100 coins; one purchase unlocks forever; equip from the same sheet. Purchases server-enforced (exact amount leaves the wallet through the ledger; ownership + equipped choice persist server-side). Equipped items render in all four avatar spots (Profile card, Home app bar, League standings, Battle VS screen). No new Profile blocks; locked look; game data untouched except deliberate sandbox purchases.
- Server: migration `0013_cosmetics_shop_purchases_and_equipped_styles.sql` adds `player_profile.card_frame` (default "default") + `nameplate_style` (default "default") and a `cosmetic_purchases` table (item_id with a UNIQUE index — a second purchase of the same item is impossible at the storage layer — plus the price paid). Catalog `COSMETIC_CATALOG` in actions.ts is the price source of truth: rings ring-teal 50 / ring-frost 60 / ring-crimson 75 / ring-ember 100; frames frame-lime 40 / frame-violet 60 / frame-gold 100; nameplates plate-violet 25 / plate-gold 50 / plate-glow 75. Two new actions (32 total): `buyCosmetic` (unknown item, already-owned, and insufficient-balance all refuse with the reason and change nothing; success deducts the exact price, writes a `cosmetic_purchase` ledger row, records ownership, and auto-equips) and `equipCosmetic` (owned items only, plus the free "frame-default" / "plate-default" looks; writes only the profile's cosmetic columns via `setProfileCosmetics` / `applyCosmeticEquip`). Equipped rings store their suffix in the existing `ring_color` column, so a shop ring renders through the exact same path as a free ring in all four avatar spots. `getState` profile now also returns `card_frame`, `nameplate_style`, and `owned_cosmetics`. Cosmetic-only by inspection: grep confirms cardFrame / nameplateStyle / cosmeticPurchases are referenced only by the catalog, loadState, the two helpers, and the two shop actions — no duel, trade, scoring, or stat code path reads them.
- Client (`client/src/App.tsx`, `client/src/avatars.tsx`, `client/src/theme.css`): avatars.tsx gains `SHOP_RINGS` (teal #00e5c7 / frost #eef2f8 / crimson #ff5252 / ember #ff9f43) and `ringHex` resolves free + shop rings; the picker still offers only the five free rings. Profile gains exactly ONE row under the player card (violet medallion + new `sparkle` line icon, "Customize", owned-count or catalog caption, chevron) opening a new `shop` kind on the single `detailSheet` state, rendered by `CosmeticsSheet` through the shared `BottomSheet`: free-coins balance line, three sections (Ring colors / Player-card frames / Nameplates) with a live preview per item (your avatar wearing the ring, your avatar inside the frame, your handle in the nameplate style), a free Default row for frames and nameplates, Buy buttons showing the coin price (disabled with a "Need N more coins" caption when the wallet can't cover it), Equip for owned items, and an Equipped chip on the worn one; buys/equips toast the server's message verbatim and refresh state, refusals show inline in the sheet. Rendering of equipped items: the ring flows through the existing `myRingHex` into Profile card, app bar, standings, podium, player sheet, VS room, and VS intro untouched; the frame swaps the Profile card's edge treatment via `cardFrameClass` (default glow-teal / glow-lime / glow-violet / new `.gold-frame` in theme.css, gold tokens only); the nameplate styles your name in the League standings table + podium via `nameplateStyle` carried on the standings row (`plate` field, bots always "default").
- Sandbox verification (action-level, builder sandbox DB only; the live record was never touched): baseline getState byte-matched the known record (wallet 0, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows) with the new fields at defaults. At 0 coins, buyCosmetic(ring-ember) refused honestly ("costs 100 coins but only 0 free coins… Nothing was charged") and equipCosmetic(plate-glow) refused as unowned. A deliberate sandbox-only 200-coin BTC sell freed coins; buyCosmetic(ring-teal) charged exactly −50 (ledger `cosmetic_purchase` "Cosmetics shop — Teal ring"), auto-equipped (ring_color "teal"); a second buy of ring-teal refused with no charge; frame-gold −100 and plate-violet −25 followed, ending at balance 25 with owned_cosmetics [ring-teal, frame-gold, plate-violet] and card_frame "gold" / nameplate_style "violet". updateAvatar(owl, lime) still worked alongside (existing picker flow intact), equipCosmetic(ring-teal) re-equipped the shop ring over the free one, equipCosmetic(frame-default) then (frame-gold) round-tripped the frame — all equips charged nothing (ledger stayed at exactly 24 rows) and a fresh getState confirmed ownership + equips persisted. MMR, duels, and the pre-existing trades/ledger were unchanged throughout; every write landed in the sandbox database only.
- Guardrails held: locked look unchanged (existing lime/gold/violet/teal tokens, one new `.gold-frame` class in the same glow family, one new line icon in the existing set), Profile keeps its blocks (card / settings / wallet) plus the single Customize doorway row, no stat duplicated anywhere, BTC/USD only, coin-only server-enforced economy, production data untouched, nothing deployed.

## Edit 2026-11-23 (twenty-fifth pass) — Duel VS Intro + Victory Celebration, Battle tab (nightly upgrade, Stacked Battles / Robinhood milestones pattern)
- Verbatim request: when a duel starts, a ~1s VS face-off overlay (both avatars slide in from opposite sides, stakes chip pops in the middle) dismisses into the live duel; when a duel ends in a win, a measured geometric-shapes burst in lime/gold plays over the result card exactly once (Robinhood post-confetti milestone moment, not confetti spam); a loss shows no celebration (red DEFEAT card as today); both respect reduced-motion (instant skip); both are pure overlays — zero new blocks, zero new sections; locked look; existing avatar system; real rival/stakes/avatars only; game data untouched (verify in sandbox only).
- Client-only edit (`client/src/App.tsx` + `client/src/theme.css`); no server, schema, migration, or data change. New `VsIntroOverlay` (fixed, pointer-events-none, `role="status"` naming the real matchup/stakes) reuses the live room's own `.vs-you` / `.vs-opp` / `.vs-pop` slide-ins at 76px with the stored player avatar/ring and the rival's seeded `botAvatarId`/`botRingHex`; the gold stakes chip (`{wager} each · Pot {wager + opponent_escrow}`) pops via new `.vs-stake` (300ms delay), and the whole overlay lives on new `.vs-life` (1,150ms fade-in/hold/fade-out, unmounted at 1,200ms). New `VictoryBurst`: 16 deterministic geometric shapes (squares, circles, triangles, diamonds, bars — lime/gold only) flying out of the result card's center on new `.burst-fly` keyframes (950ms, per-shape `--bx`/`--by`/`--br` vectors + 0–95ms stagger), rendered inside the existing My Duels result card (already `relative overflow-hidden`) only while `celebrationDuelId === d.id && d.winner === "you"`.
- Firing (App-level duel-moments watcher, beside the price-alert watcher): watches `getState` duels for REAL status transitions — the first load only seeds a status map, so already-live duels and on-record wins never fire. open → active (or a new duel first seen live) fires the VS intro; → completed with winner "you" fires the burst; a loss is consumed silently. Each duel id is consumed exactly once (`vsShownRef` / `celebratedRef`), so no moment ever replays on re-open, tab switch, or the 15s refetch. Reduced motion: the watcher never mounts either moment when `usePrefersReducedMotion()` is true, and theme.css also disables the three new animations under `prefers-reduced-motion: reduce`. Off-tab queue (added after the first audit's P0): duels only ever finish through Battle-tab controls, but if a transition is ever observed while the player is off Battle, the moment is queued (`pendingVsRef` / `pendingCelebRef`, id still consumed once) and fired by a tab-arrival effect when Battle is reached; reduced motion drops a queued moment instead of playing it late.
- Probe verification (390px, audit sandbox DB only — a 100-coin BTC sell freed coins there): created a 50-coin duel vs PixelPete → accept click → VS overlay caught in the tree as role=status "Duel started — you versus PixelPete. 50 coins each, pot 100 coins." and in frames at three phases (avatars mid-slide; settled with YOU/Crown vs PIXELPETE/Rocket; dismissed ≤1.2s later into the live room with the pinned scoreboard on top). Manual complete 90/40 winner You → the act frame caught the lime/gold burst mid-flight over the gold VICTORY card only (the Nova card below stayed clean), the next frame showed its faded tail, and a Home→Battle round trip showed NO replay. Second duel vs HodlQueen: settled overlay frame shows the gold chip fully popped ("50 each · Pot 100", no clipping, HODLQUEEN wearing her seeded Bear avatar); completed 30/90 winner HodlQueen → immediate frame shows the red DEFEAT card with zero shapes (MMR 1100 → 1085, the real −15). Historical VICTORY cards rendered shape-free throughout. Zero console errors in every probe response; audit: zero horizontal overflow, zero clipped text at 390px, durable rows unchanged (43) — all writes landed in sandbox databases only. Reduced-motion was verified at the source level (watcher gate + CSS kill list, confirmed by both audit passes); the probe offers no media-emulation op to drive it live.
- Guardrails held: locked look unchanged (existing lime/gold/violet tokens, avatar system, `.vs-*` family extended not replaced), Battle keeps its exact blocks (one fixed overlay + one in-card burst layer — no new sections, no duplicated stat), BTC/USD only, coin-only server-enforced economy untouched, production data untouched, nothing deployed.

## Edit 2026-11-22 (twenty-fourth pass) — BTC price alerts on the Trade chart (nightly upgrade, TradingView / Robinhood / Webull alerts pattern)
- Verbatim request: one-shot BTC price alerts set from the Trade chart — scrubbing (press/drag) to any price level pins a "+ Alert at $X" chip at that level; tapping it picks Crossing Up or Crossing Down; max 3 active; when the live Coinbase BTC/USD price crosses a level the alert fires exactly once as an in-game toast and clears; a bell icon on the chart opens an alerts sheet (level, direction, set time, delete per alert); alerts persist server-side; evaluation ONLY against the live Coinbase price; the chip/marker lives ON the chart — zero new stacked blocks on Trade; locked look; game data untouched.
- Server: migration `0012_price_alerts_table.sql` adds `price_alerts` (id, level REAL, direction up|down, created_at). Five new actions (30 total): `getBtcSpot` (read-only live Coinbase spot — the ONE price alerts are ever checked against; unlike refreshPrices it writes nothing), `getPriceAlerts`, `createPriceAlert` (rounds the level to cents; refuses a 4th active alert and an exact level+direction duplicate, with the reason), `deletePriceAlert`, and `firePriceAlert` — the fire claim: it deletes the row and returns fired=true only to the first claimer, so a stored alert can fire at most once across evaluations, tabs, and reloads, and a deleted alert's claim returns fired=false.
- Evaluation (client, app-level in `App` so alerts fire on any tab): a watcher polls `getPriceAlerts` (15s) and, only while alerts exist, `getBtcSpot` (10s). Each alert gets a baseline — the first live spot seen after it appears — and fires only on a real crossing (`crossedLevel`: strictly one side → at-or-past the level), so an alert set at a level the price already sits past never insta-fires. On a crossing the watcher claims via `firePriceAlert` and shows the toast ONLY when the server confirms fired=true (message names the level crossed and the live price); a failed claim restores the baseline for a later retry and never toasts. Deleted alerts are pruned from baselines and can never fire.
- Chart (`MarketChart`): releasing a scrub now PINS the crosshair to the scrubbed candle (the parent's big price readout still restores to live on release, unchanged) and shows a gold "+ Alert at $X" chip at that candle's close, clamped inside the chart at both edges; tapping it swaps in the two direction buttons (▲ Crossing up / ▼ Crossing down) at the same spot; picking one calls `createPriceAlert` and clears the pin. A fresh press on the chart, a range switch, or a chart-type switch clears the pin. Chip/popover taps stop pointer propagation so they never start a scrub. Active alerts draw ON the chart: a gold dotted level line across the plot plus a gold gutter tag (▲/▼ + price); levels join the price scale only within one chart-span of the visible candles, so an alert set on another range never squashes the chart (it stays listed in the sheet). The scrub hint line now reads "release pins a + Alert chip at that level".
- Bell + sheet (Trade chart controls row, beside the refresh button — no new block): bell button with a gold count badge when alerts are active; opens the shared `BottomSheet` listing each alert (gold direction medallion, level + "crossing up/down", set time in Detroit time, per-row delete) with the one-shot / live-Coinbase-only / max-3 rules stated in the sheet. Create/delete confirm through the standard toast / feedback line.
- Sandbox verification: (a) action-level, builder sandbox DB — live spot returned $61,155.41 from Coinbase; created crossing-up $61,160 + crossing-down $61,150 + crossing-up $70,000; a duplicate was refused ("already have a crossing-up alert"), a 4th was refused (max 3); fire claim on #1 returned fired=true with level/direction, a second claim on #1 returned fired=false, and a claim on the deleted #2 returned fired=false; remaining test alerts were deleted afterward, leaving the table empty. `getState` after all of it is byte-identical to the known record (wallet 0 coins, MMR 1075, position 0.01853361 BTC @ $64,662.89, 6 trades, 4 duels, 20 ledger rows) — no game data touched. (b) Probe-driven UI (the audit browser's own snapshot DB, driven at 390px): a click on the chart pinned the crosshair at the Nov 22 3:00 PM candle and showed the gold "+ Alert at $60,822.3" chip at that level (frame-checked, no clipping); tapping it showed the ▲ Crossing up / ▼ Crossing down buttons at the same spot; picking Crossing down fired the real create flow — toast "Alert set — BTC crossing down through $60,822.30", the gold dotted line + "▼ 60,822.3" gutter tag appeared on the chart, and the bell gained its "1" badge ("1 of 3 active"); the bell sheet listed the alert with its delete control, and deleting through the sheet produced the "won't fire" toast, emptied the sheet ("0 of 3 active"), and removed the marker and badge. Zero console errors throughout. The one link not exercised live in the probe is the crossing→fire toast itself: the probe can only pin historical candle closes (its one pinable level sat $428 from spot, and its database is an audit-time snapshot the action-level tests can't seed), so the fire rests on the proven claim semantics + the baseline/crossing watcher code, which polls the same live spot feed the probe page demonstrably refreshed in-page ($61,213 → $61,259 while open).
- Guardrails held: locked look unchanged (existing gold/gold-ink tokens for alert chrome, bell added to the existing line-icon set), Trade keeps its 3 headed blocks (chart markers + one bell button + one sheet — no new stacked block, no duplicated stat), reduced-motion respected (no new animations), BTC/USD only, coin-only economy untouched, production data untouched, nothing deployed.

## Edit 2026-11-22 (twenty-third pass) — Trade Coach Review, Trade tab only (nightly upgrade, Trading Game / Stacked AI Coach pattern)
- Verbatim request: every time a trade closes (a sell / close-all), a dismissible "Coach's Review" bottom sheet opens automatically — a letter grade (S/A/B/C/D) computed honestly from the real trade record, plus exactly three lines: (1) entry timing vs the player's own indicator settings (RSI at entry recomputed from the stored Coinbase candles + live settings), (2) hold duration vs the move, (3) fee drag in coins — and one concrete tip that matches the facts. The same review re-opens from any Trade-history row. Dismissing never blocks the next trade. Trade's job stays "read BTC and trade it" — a sheet on top of history, zero new blocks; locked look; 390px clean; BTC/USD only; coin-only server-enforced economy; game data untouched.
- Client-only edit (`client/src/App.tsx`); no server, schema, migration, or data change. New `CoachReviewSheet` renders through the shared `BottomSheet` (backdrop / × / Escape / swipe-down dismiss, scroll lock, `.sheet-in`) and local `coachTarget` state inside `PortfolioSection` — Trade tab only, no new in-flow blocks on any tab.
- Round-trip reconstruction (`buildCoachWalk`): the BTC trades from `getState` are walked oldest-first; buys open lots (exact coins from the stamped note "N coins in", else qty × price), sells close them FIFO. Each sell yields a closed slice: matched qty, exact coins in/out (note-parsed, pro-rated on partial matches), weighted entry price, first-entry time, exit price/time, and whether the position stayed open after it (partial close). A buy row resolves through the same walk: the sell that finished its lot, or — while still open — its remaining lot.
- Auto-open: both sell paths (ticket Sell and Close all) run through `doSell`, which snapshots the newest trade id before mutating; an effect watches the trades prop and, once the post-sell refresh lands a newer sell row, opens the sheet for exactly that sell. The pending marker clears on open, on mutation failure, or after 20s, so it can never pop open late or block a trade; dismissing is a plain state clear.
- The three lines (all record-derived, nothing simulated): (1) Entry timing — RSI at entry recomputed with `rsiSeries` over the real Coinbase hourly candles (`useCandles("24H", 300)` — the same series/fetch the Trade chart warms long-period indicators on, shared query cache) at the candle holding the entry stamp, using the player's LIVE `rsiPeriod` from their stored indicator settings; the zone word (overbought ≥70 / oversold ≤30 / running hot / cool side / mid-range) is chosen from the computed value, so the sheet can never claim "overbought" at RSI 40. When candles are loading, unreachable, or don't reach back to the entry (300h window / warmup), the line says exactly that and timing doesn't vote in the grade. (2) Hold & move — duration (fmtHold) + entry→exit price move from the trade record, the booked coins + % from the ledger amounts, and the mid-hold peak from the same candles' highs (kept-% / gave-back-% of the run, or "peaked then slid back" for losers) when candle coverage exists. (3) Fee drag — the game charges NO trade fees (fills at Coinbase spot, sells credit exact coins), so the line reports the honest 0 coins plus the only real drag in the system: whole-coin rounding on a close-all, computed as (coinsIn − qty×entry) + (qty×exit − coinsOut), named only when it reaches 0.05 of a coin, in either direction.
- Grade rubric (`coachGrade`, deterministic, printed on the sheet's footer): score = 50 + clamp(booked return % × 2.5, −35, +35), + entry-RSI adjustment (≥70: −15 · 60s: −7 · 55–59: −2 · 45–54: +2 · 35–44: +5 · 30–34: +8 · <30: +12) when an RSI was actually recomputed, + exit-capture adjustment (kept ≥80% of the peak run: +10 · ≥60%: +5 · ≥40%: −3 · less: −10) when a peak was actually observed; S ≥85, A ≥68, B ≥52, C ≥35, else D. A component with no data behind it doesn't vote.
- Tip selection (first fact-gated rule wins): entered overbought (RSI ≥70) → "Wait for RSI(n) under 30…"; winner gave back ≥40% → "Your winner gave back N% before you sold…"; loser ≤ −5% held ≥24h → sooner-exit tip with the real numbers; dip entry (RSI ≤30) that won → repeat-the-patience tip; hold <15m → noise tip; winner keeping ≥80% of the run → clean-exit tip; otherwise a sized-to-the-facts closer (booked +N / loss kept to −N). No tip is ever phrased from a number the sheet didn't compute.
- History re-open: the Trade tab's recent-trades list (header now "Trade history — tap a trade for its coach's review") rows became full-width buttons with coach-review aria-labels; a sell opens its own slice review, a buy opens its finishing sell's review, and a still-open buy opens the same sheet in an honest OPEN state (marked at the last hourly close, "no grade yet", fee drag 0-so-far, still-open tip) — no grade is ever fabricated for an unbooked trade. A sell whose buy predates the recorded history (getState keeps the latest 100 trades) gets a "Not graded" sheet that shows the real exit and says the entry isn't on record.
- Sandbox record check (action-level): the stored record walks exactly as designed — buy #1 (500 coins in @ $65,286.76, Nov 16) is closed FIFO by sells #2–#5 (25/25/50/10 coins out, each a partial close of that lot), buy #6 (810 coins in) is still open in the live position (qty reconciles to 0.01853361 BTC) — so history taps cover the partial-close, finished-lot, and still-open paths with real rows.
- Guardrails held: locked look unchanged (existing surface2 line cards, purple-card tip box, grade medallion in S-gold / A-lime / B-teal / C-dim / D-red — all existing tokens), reduced-motion respected (only the shared sheet/toast animations, already gated), BTC/USD only, coin-only economy with server enforcement untouched, production data untouched, nothing deployed.

## Edit 2026-11-22 (twenty-second pass) — Live Duel Scoreboard, Battle tab only (nightly upgrade, ESPN Fantasy 2025 / CatchAll matchup pattern)
- Verbatim request: during any active duel, Battle gains a pinned scoreboard header fixed at the top while scrolling — the player's live coin swing vs the opponent's, who leads, and the EXACT number "Rival needs +N coins to flip you" — updating live off the real positions and the live Coinbase price; swiping or tapping arrows moves between the player's active duels, each with its own pinned score; tapping the scoreboard opens the existing duel detail sheet. Battle's job stays duels (one pinned header + the existing sheet system, no new stacked sections); the flip number must equal the actual coin gap from the real wallet ledger and live price; scores from the real duel record, never invented; reduced-motion respected; locked look; 390px clean; BTC/USD only; coin-only server-enforced economy; game data untouched.
- Client-only edit (`client/src/App.tsx`); no server, schema, migration, or data change. The scoreboard renders INSIDE the existing sticky app bar, only while the Battle tab is active and at least one duel is open/active — so it is pinned at the top of the screen for the whole scroll with no new in-flow section, and it replaces the "N duels live" banner on Battle (the banner still shows on every other tab).
- The numbers (all real, nothing simulated): your live coin swing = Σ qty × (live price − avg cost) over the BTC position — the identical unrealized-P/L-in-coins figure Home's position line reports, derived from the stored position (which the wallet ledger built) and marked at the live Coinbase price. Live price = the latest close of the real Coinbase 24H candles via the existing `getBtcCandles` feed (same query cache key as Home's sparkline; a 30s refetch interval applies while the scoreboard/sheet is mounted), falling back to the stored position price when Coinbase is unreachable, with the sheet naming which price marked the swing. Bot rivals hold no BTC position and no coin wallet in this edition, so their live coin swing is 0 — shown as "0 · bot, no BTC" on the board and explained in the sheet — and their duel score stays hidden until the finish, exactly as the live room has always treated it; no rival swing or score is invented. Who leads = the sign of the gap (your swing − 0). Flip number = floor(|gap|) + 1 whole coins — the smallest whole-coin swing that moves the trailing side ahead; copy mirrors by side ("Rival needs +N coins to flip you" / "You need +N coins to flip <rival>" / "Dead even — the next coin of swing flips it" at exactly 0). Pot and status on the board come straight from the stored duel record (wager + opponent_escrow).
- Carousel: open + active duels (live first, then open, newest first within each group — getState's order); prev/next arrow buttons with position text ("Pot N · 1 / 2") plus a horizontal swipe on the board itself (>48px; a swipe suppresses the tap-through click). Switching is an instant state swap — the only animation is the existing `.tab-enter` settle on the incoming matchup, which the theme already disables under prefers-reduced-motion; the live-dot pulse likewise respects it.
- Duel detail sheet: a new `duel` kind on the existing single `detailSheet` state, rendered with the shared `BottomSheet` (the brief's "existing duel detail sheet" — the game's sheet system; no per-duel sheet existed before this pass). It shows the same live swing matchup + flip line + which price marked it, the escrow/pot record, your live projected score build-up (the same five §6 components and `computeScore` the live room uses, marked at the live price), stored final scores when a duel has completed, and the duel's own actions (accept / auto-score & finish / void) running the exact server flows the live room runs. The sheet looks the duel up from live state by id, so it stays current while open.
- Sandbox verification (action-level, sandbox DB only): sold 100 coins of BTC at the live $59,032.29 spot (freeing coins from the position), created duel #5 vs PixelPete (50 coins, 30 min, open) and duel #6 vs SteadyEddie (50 coins, 4 hours), then startDuel on #6 → active with matched escrow, pot 100. Expected board order: SteadyEddie 1/2 (live, pot 100), PixelPete 2/2 (open, pot 50). At the live price the position (0.01683962 BTC @ avg $64,662.89) swings ≈ −95 coins, so the board reads RIVAL LEADS with "You need +N coins to flip <rival>", N = floor(|live swing|) + 1 recomputed at render from the live candle close.
- Guardrails held: locked look unchanged (existing surface/border/lime/red tokens, avatar faces, live-dot), Battle's in-flow blocks untouched (Live room / Pick a room / My duels / How duels work), no stat duplicated in tab content (the scoreboard is the pinned header; its numbers reappear only inside the duel sheet it opens), BTC/USD only, coin-only economy with server enforcement, production data untouched (all verification writes in the sandbox), nothing deployed.

## Edit 2026-11-21 (twenty-first pass) — Daily Quests + Streak Flame, Home only (nightly upgrade, Stacked / Duolingo retention pattern)
- Verbatim request: exactly ONE tappable quests row on Home opening a bottom-sheet overlay + ONE streak flame icon in the Home app bar — zero new stacked blocks, nothing else added to Home. Sheet shows three rotating daily quests for today (deterministic rotation by date) with live progress bars and coin rewards; progress/completion derive ONLY from the real wallet/trade/duel ledger; completion pays the reward into the wallet through the server ledger as a real coin transaction (new server action); never completable or claimable twice. Streak flame counts consecutive days with ≥1 game action (trade or duel) from ledger dates; forgiving streak-freeze — one missed day per week forgiven automatically the first time, then coins to buy back, a second miss breaks the streak honestly. Milestones 7/30/100 show a small celebration card in the sheet. Locked look, no duplicated stat, reduced-motion respected, 390px clean, BTC/USD only, coin-only server-enforced economy, game data untouched except real quest-reward ledger entries.
- Server (the feature's source of truth — the client computes nothing): migration `0011_quest_claims_and_streak_saves.sql` adds `quest_claims` (quest_date + quest_key with a UNIQUE index — a second claim for the same quest/day is impossible at the storage layer) and `streak_saves` (day_key unique; kind auto_freeze | bought, cost). Three new actions (25 total): `getQuestState`, `claimQuestReward`, `buyStreakFreeze`. Day bucketing is America/Detroit (Kass's standing dashboard timezone) via Intl format parts; day-key arithmetic is plain UTC calendar math on the key.
- Quests: a 9-quest pool (Win 1 duel +25 · Make 3 trades +20 · Finish a duel up on coins +30 · Make 5 trades +35 · Enter a duel +15 · Finish a duel +20 · Buy BTC with coins +15 · Sell BTC for coins +15 · Finish 2 duels +30); the day's board of 3 is picked by a deterministic LCG seeded by the Detroit day number — same day, same board, no stored state. Progress counts today's rows only: trades table (all / by side), duels created today, duels completed today (status completed, completed_at today; a win pays the 2× pot against the escrowed wager, so winner = "you" IS "finished up on coins"). `claimQuestReward` re-derives the board + progress server-side, refuses off-board / incomplete / already-claimed, then pays through the wallet + a `quest_reward` ledger row + the claim row.
- Streak: activity days = distinct Detroit dates across trades.created_at and duels.created_at. The walk back from today skips an unplayed today, counts activity/save days, and can bridge exactly ONE head gap — a single missed day with played days on both sides: an existing save covers it; else if the missed day's week (Monday-start) has no save yet, the free freeze applies automatically and is recorded once (`auto_freeze`, cost 0 — the one write a quest-state read can make; it moves no coins); else the streak is at risk (`days` = played days in the chain, missed day uncounted) and `buyStreakFreeze` sells the save for 50 coins (ledger `streak_freeze` −50 + `bought` save row), refusing cleanly when nothing is at risk or the wallet can't cover it. Two-plus consecutive missed days are never bridgeable — the walk stops and the streak reads what was actually played. Milestone = highest of 7/30/100 ≤ streak days.
- Sandbox verification (action-level, before the visual audit): board for 2026-11-22 = Make 3 trades / Enter a duel / Make 5 trades, streak 0 (last real activity Nov 18 — an honest multi-day break). Claim at 0/3 refused with the count. Three real 30-coin BTC sells → trades_3 3/3 complete, trades_5 3/5, streak 1, played_today true; claim paid +20 (ledger `quest_reward`), second claim refused ("Already claimed"). A real 50-coin duel vs PixelPete → enter_duel 1/1 → claimed +15; duel then voided with the wager refunded. buyStreakFreeze with nothing at risk refused with the honest reason. All writes landed in the sandbox DB only.
- Client (`client/src/App.tsx` only): the app bar gains the flame ONLY while the Home tab is active (gold when the streak is alive, red when at risk, faint at 0; number beside it; opens the quest sheet; aria-label carries the count + at-risk state). Home gains exactly one row under the hero — violet target medallion, "Daily quests", "N of 3 done today" (+ "· streak at risk" when at risk), a gold "+N to claim" chip only when a reward is actually claimable, chevron. The sheet is a new `quests` kind on the existing single `detailSheet` state, rendered with the shared `BottomSheet`: purple streak card (days, played-today status, freeze ready/used line), red at-risk card with the buyback button + honest need-coins caption when applicable, gold-wash milestone card when a milestone is reached, the three quest rows (title, n of target, gold reward chip, lime Claim button only when complete-and-unclaimed, check "Claimed" chip once paid, progress bar lime when complete / violet in progress using the existing `.bar-anim`), and a footer line naming the ledger source. Claims/freezes toast the server's message verbatim and refresh both state queries. No other tab changed; no stat duplicated on any tab screen (the streak lives in the app bar + sheet only, quest counts only in the row + sheet).
- Guardrails held: locked look unchanged (existing purple-card / gold-wash / lime / gold tokens only, flame + target + shield + trophy icons from the existing icon set), reduced-motion respected (only the pre-existing bar width transition animates), BTC/USD only, coin-only economy with server enforcement, production data untouched (all verification writes in the sandbox), nothing deployed.

## Edit 2026-11-21 (twentieth pass) — tappable detail sheets: rooms, player cards, badges, trophies (nightly upgrade #3 of 3)
- Verbatim request: one shared bottom sheet (spring/pop entrance, swipe-down + backdrop + Escape dismiss, inner scroll with the page behind locked, rapid double-tap never stacks) reused from the avatar-picker / indicator-sheet patterns; Battle room cards open a room sheet (stakes ladder, duration, the bot field in the room, real W/L vs that field overall and at that room's stakes, and a Join that enters the duel end-to-end through the same createDuel server flow — escrow, ledger entry, live room); League standings rows (and podium) open that player's card sheet (seeded bot avatar from upgrade #1 or the player's stored avatar, rank, MMR, W/L, win rate, coins — bots honestly carry no wallet, recent duels from the stored history, Challenge wherever the game allows it); Trophy Shelf trophies/badges and the Profile card's hex badges open a badge/trophy sheet (what it is, how it was earned or what earns it, progress bar — for an earned trophy, progress to the next shelf tier); the Profile player card itself opens the full player-card sheet. Avatar system (upgrade #1) and indicators (upgrade #2) untouched. Client-only edit (`client/src/App.tsx`); no server, schema, migration, or data change.
- Implementation: new `BottomSheet` shell (backdrop button, drag handle with pointer-capture swipe-down >90px, Escape, close button, `.sheet-in`, `max-h-[88vh] overflow-y-auto overscroll-contain`) + ONE app-level `detailSheet` state (`room | player | badge | trophy`) so any second open replaces the first. Scroll lock: body + documentElement overflow hidden→clip, plus a keydown guard that swallows scroll keys (PageDown/PageUp/Home/End/arrows/space) whose target is outside the sheet's `[data-sheet-scroll]` container — added after probe evidence that a hidden-overflow page stays keyboard-scrollable and a synthetic PageDown moved the page behind the sheet; after the fix the same PageDown left the frame byte-identical. Rooms hoisted to a shared `ROOMS` const (each room gained its duel duration: 30 min / 4 hours / 24 hours — the creator's own duration labels); standings rows hoisted to a shared `standingsRows` helper so the tab and the sheet read the same table; `badgesOf` gained `desc` + real `progress`/`progressLabel` per badge from the same record fields that gate `earned`; trophies hoisted to a `TROPHIES` ladder const (1/3/5/10 wins). RoomPicker cards and the PlayerCard container are click/keyboard targets whose inner buttons (Enter, avatar, Challenge, hex badges) stopPropagation, so each control keeps its existing job.
- Probe verification (390px, sandbox; a 150-coin BTC sell in the sandbox only freed coins so Join could run): BTC/USD Cup card → room sheet with the ladder lit on the Cup, records 3W–0L vs the field and 1W–0L at 100-coin stakes (the real stored duels); picked BearTrap, tapped Join → toast "Duel created — wager escrowed", sheet closed, live room took over (Room open — waiting on accept, your escrow 100, pot 100 pending), creator showed balance 50 and My Duels listed the open BearTrap duel — escrow + ledger + live room all real. High Roller sheet showed "—" at 250-coin stakes (no duels there) and Join's honest need-250 caption. Wheel scroll inside the room sheet moved only the sheet (background strip stayed on "LIVE ROOM"); Escape, backdrop tap, and × all dismissed sheets. Double-click on Nova's standings row opened exactly one sheet: Nova's card (seeded Bull avatar, #1 of 7, Gold · Level 3, 1240 MMR, 15–11, 58%, honest no-wallet coins note, "vs Nova · Nov 18 · Won the 800-coin pot", Challenge Nova → Battle with Nova prefilled in the creator). "You" row and Profile card tap both opened the full self sheet (The Commissioner · Detroit, Crown avatar, #4 of 7, Silver · Level 1, 1075 MMR, 3–0, 100%, 50 free coins, 1,400 total won = 800+400+200 pots, 7 trades, XP 75/100, recent duels led by the new open duel). Coin Baron badge sheet: locked, "50 of 1,000 free coins" progress; First Win (Profile hex): earned, full gold bar "1 of 1 duel wins"; Perfect Ten trophy: "3 of 10 wins"; First Cup trophy: earned with next-tier bar "Triple Crown · 3 of 3 wins". Avatar button inside the card still opens the picker (not the card sheet). Zero console errors and zero clipped text in every sheet frame; audit passed with zero horizontal overflow at 390px. Two probe-environment notes: (1) the probe has no drag verb, so swipe-down was verified by code parity — BottomSheet's handle uses the identical pointer-capture/threshold handlers as the shipped avatar picker; (2) the pre-existing odometer (sixteenth pass, untouched here) animates on the probe's skewed rAF/performance clock and crawls from absurd intermediate values in long-lived probe sessions — its aria labels and every settled frame (audit captures, fresh mounts) show the true values; not a product defect.
- Guardrails held: locked look unchanged, tabs keep exactly their current blocks (sheets are overlays; two section captions gained a "tap for details" hint), no stat duplicated on any tab screen, coin-only economy and BTC/USD only unchanged, production data untouched (all probe writes landed in sandbox databases; durable rows identical before/after per the audit scope), nothing deployed.

## Edit 2026-11-21 (nineteenth pass) — adjustable indicators + Bollinger Bands + Stochastic (nightly upgrade #2 of 3)
- Verbatim request: every Trade-chart indicator chip becomes tappable and opens an indicator settings bottom sheet (stepper + slider per parameter, live label preview); RSI editable RSI(2)–RSI(100), EMA and MACD fast/slow/signal editable; two NEW indicators from the real Coinbase candles — Bollinger Bands overlay (period + std dev, default 20/2, on/off toggle) and Stochastic oscillator (%K/%D, default 14/3); labels always show live settings; ONE switchable oscillator pane (RSI/MACD/Stochastic, never stacked); settings persisted server-side (no localStorage). Avatar system (upgrade #1) untouched.
- Persistence: migration `0010_player_indicator_settings.sql` adds `player_profile.indicator_settings` (JSON text, factory-default string); new action `updateIndicatorSettings` (22 total) validates the full settings object (emaOn/emaPeriod 2–200, rsiPeriod 2–100, macdFast 2–50 / macdSlow 3–100 / macdSignal 2–50, bbOn/bbPeriod 2–100 / bbStdDev 0.5–5, stochKPeriod 2–100 / stochDPeriod 1–50, oscillator rsi|macd|stoch) and writes only that column; `getState` returns it parsed (`parseIndicatorSettings` merges stored JSON over defaults field-by-field, so pre-existing profiles load the factory setup). Sheet edits preview live on the chart behind the sheet; Save persists + toasts; Cancel/backdrop/Escape/swipe-down reverts to the settings the sheet opened with.
- Warmup fix (load-bearing): the display ranges carry only 24/28/30 candles, so RSI(50)/RSI(100)/EMA(200) could never compute. `getBtcCandles` gained an optional `limit` (24–300, Coinbase's cap); omitted = the exact old behavior (Home sparklines untouched). The Trade chart fetches 300 real candles, computes every indicator over the full series, and draws only the last 24/28/30 — the visible window, stats (high/low/volume/change), and scrub are unchanged. Heikin-Ashi now also warms up over the full history before slicing (more correct, same look).
- Chart math (all client-side from those real candles, same Wilder RSI / EMA-seeded helpers as before): `bollingerSeries` = SMA ± mult × population σ; `stochasticSeries` = %K from the window high–low range, %D = SMA of %K; `macdSeries` parameterized (was hard-coded 12/26/9). BB draws teal upper/mid(dashed)/lower on the price chart only when bbOn, and the price scale includes the bands when on. Oscillator pane renders exactly one of RSI (70/50/30 guides) / MACD (lines + histogram) / Stochastic (80/50/20 guides, %K teal + %D gold) per `settings.oscillator`.
- Chips: five chips with live labels — EMA(20), RSI(14), MACD(12, 26, 9), BB(20, 2), Stoch(14, 3) — each opens the sheet scrolled to its section; a chip glows when its indicator is live (overlay on / active oscillator). Sheet sections carry FIELDS spreads from `updateIndicatorSettings` on every slider (limits come from the action schema), steppers clamp to the same bounds. No new tab blocks; the chart area gained only the BB overlay lines and the one switchable pane. Locked look, coin-only economy, BTC/USD only, and all game data untouched; nothing deployed.

## Edit 2026-11-20 (eighteenth pass) — illustrated avatar system + picker + platform v29
- Verbatim request (nightly upgrade #1 of 3): build a proper illustrated avatar system — 12+ distinct flat SVG avatars in the locked palette, a picker bottom sheet from the Profile avatar tap (grid + ring color + preview + Save, swipe-down/backdrop dismiss), the chosen avatar replacing the monogram disc on the Profile card, Home app bar, League standings rows, and the Battle VS screen (both sides), every bot rival wearing a distinct name-seeded avatar, and server-side persistence (no localStorage).
- Catalog (`client/src/avatars.tsx`, new): 14 avatars — King Bot (crown), Bull, Bear, Owl, Fox, Cat, Whale, Circuit (robot), Rocket, Ninja, Astro, Phoenix, Shark, Knight — each an inline SVG with a distinct silhouette/face/accessory, drawn only in the locked palette (true-black grounds, lime, violet, gold/sky/pink/teal/red accents that already exist in the game). Ring colors: lime / violet / gold / sky / pink (ids stored server-side). `AvatarFace` keeps the old disc's conic-ring treatment so rows stay recognizable at a glance.
- Bot seeding: FNV-1a hash of the rival name; the six league rivals (Nova, BearTrap, KasKing, SteadyEddie, PixelPete, HodlQueen) are assigned in league order with forward probing so all six are guaranteed distinct (verified: Nova→Bull, BearTrap→Whale, KasKing→Circuit, SteadyEddie→Shark, PixelPete→Rocket, HodlQueen→Bear); any other opponent name uses its raw hash. Pure function of the name — stable across reloads, no stored bot state.
- Persistence: migration `0009_player_avatar_and_ring_color.sql` adds `player_profile.avatar_id` (default 'crown') + `ring_color` (default 'lime'); new action `updateAvatar` (21 total) validates against the same id lists the client catalog uses and writes only those two columns; `getState` returns them on the profile. Sandbox-verified: updateAvatar(owl, pink) → getState shows owl/pink with handle "The Commissioner", home market Detroit, wallet, ledger (20 rows), duels, trades, and positions byte-identical.
- Picker sheet: fixed bottom sheet inside the phone column, spring/pop entrance (`.sheet-in`, overshoot cubic-bezier, reduced-motion off), drag handle with pointer-capture swipe-down dismiss (>90px), backdrop tap, close button, and Escape all dismiss; live preview card (violet feature card), 4-col avatar grid, ring swatches, Save applies via updateAvatar and confirms with the standard success toast. Opened only from the Profile player-card avatar tap (button with an "Edit" chip) — no new tab blocks or sections; one job per tab unchanged.
- Replaced sites: Profile player card (104px, tappable), Home app bar (38px), League podium + standings rows, Battle VS screen (player side = chosen avatar, rival side = seeded bot avatar), plus Featured Rooms rival rows for consistency. The onboarding setup preview keeps the initials monogram (no avatar exists before setup completes). Locked look unchanged; game data untouched; BTC/USD only; nothing deployed.
- Platform v29 (schema-derived input limits): `FIELDS = actionFields<typeof Actions>()` added; spreads applied to every input feeding a schema-limited field — sign-in + setup handle (`completeOnboarding.handle`, hand-written maxLength={20} removed), settings handle (`updateProfile.handle`, maxLength removed), duel opponent (`createDuel.opponent`, max 40), duel wager (`createDuel.wager`), custom coin amount (`buyBtcWithCoins.coins` — the same input feeds sellBtcForCoins.coins, whose limits are identical), and the manual duel-score inputs (`completeDuel.yourScore` / `oppScore`, 0–100). None of the numeric inputs carried hand-written limits, so nothing else was removed. The settings form's blank-handle guard now shows its reason beside the field (`handleError`) instead of only in the app feedback line; the onboarding and duel-create guards already showed their reasons in place. Remaining inputs feed unlimited fields (home market is a select; duration/winner are selects) and were left unchanged. No request schema changed, so what the actions accept is identical. Mutations already surface errors via onError/onSuccess handlers; none renders `mutation.error` or wraps `mutateAsync` in try/catch, so nothing double-reports under the v29 failure notice.

## Edit 2026-11-17 (seventeenth pass) — Home hero charts YOUR COINS, not BTC price
- Verbatim request: `I attached a picture for you and it's showing the btc price in that section... I want you to make that graph in home page of the Coins total and moment of them instead. We already have the BTC graph in the trade page . So let's go ahead and swap that out for coins movement instead over time please` — with Kass's screenshot of the Home bankroll hero whose bottom graph plotted BTC/USD 24H ($64,380.68). Client-only edit (`client/src/App.tsx`): new `CoinSparkline` replaces `BtcSparkline` in the Home hero ONLY; the onboarding welcome keeps its BTC sparkline and the Trade tab keeps the full BTC chart. No server, schema, migration, or data change.
- The curve — real data only: total coins at each of the last 24 hourly Coinbase candles = free coins at that time + BTC qty at that time × that candle's close. Free coins and qty are walked BACKWARD from the live state using the recorded steps already in `getState`: wallet ledger rows (`wallet_txns`, amount ≠ 0 — starter grant, duel entry/refund/payout, trade_buy/trade_sell) step the free balance; BTC trade rows step the quantity (buy +, sell −). Each candle point is valued at its bucket end (steps at their recorded times, open BTC marked at the candle close) — the same real Coinbase 24H candles the old sparkline fetched. Before the player's first recorded event inside the window the curve starts at that event (a start point at the event's own timestamp, marked at its bucket's close); no earlier history is drawn or invented.
- Known-answer check (sandbox `getState`, 2026-11-18): free 50, BTC qty 0.00688194 (= buy 0.00765852 − sells 0.00038848 − 0.0003881, exact), position price $64,416.165 → in-BTC 443.3 → bankroll 493.3, matching Kass's live 493 = 50 free + 443 in BTC. The curve's final point is set to the hero's `bankrollCoins` value itself, so last point ≡ hero total by construction; pre-window state reconstructs to free 0 / qty 0.00765852 (the 2026-11-16 500-coin buy), and the two 2026-11-18 sells step free +25 / qty down inside the window.
- Flat-history honesty: a player whose only ledger row is the starter grant (no trades, qty 0) gets a flat line at their total (500 for a fresh player) with the caption "Your coin history builds as you play." — that state is true at every hour, so the fallback renders even if Coinbase candles are unreachable. If candles fail for a player WITH holdings, the slot shows "Coin history unavailable right now — your total above is current." (skeleton while loading), never a simulated curve.
- Presentation (same slot/size/scrub as the sixteenth pass): label row left "YOUR COINS · 24H" (while scrubbing: "Your coins · <Detroit time> ET"); right shows the period change in coins, e.g. "−7 coins (−1.4%)", colored lime when up / red when down (flat = lime) — no dollar BTC price anywhere in the Home hero (verified: no `$` amounts remain in the hero block). Line color follows the period change. Scrub keeps the crosshair + clamped chip, now reading "<Detroit time> · N coins"; the header value swaps to the scrubbed coin total in place and restores on release; hint text is now "Hold & drag to scrub your coins". Everything else in the hero is untouched (odometer bankroll, "N free · N in BTC · started at 500", position P/L line, Enter a duel / Trade BTC). Home stays 3 blocks; locked look unchanged; nothing deployed.

## Edit 2026-11-17 (sixteenth pass) — MOTION / FEEL pass from the 8 design-inspiration platforms (interaction craft only, no new look, no new sections)
- Verbatim request: `Use anything from these deign places and make it even better` — the screenshot lists Bencho, 60fps, regards.design, Ripplix, recent.design, Details.so, posts.design, Spotted in Prod. Built from the finished deep research at `~/workspace/research_notes/design-inspiration-platforms-research-20261117-2148` (`report.md` §2 ranked patterns + `notes/patterns.md`): borrowed INTERACTION CRAFT only. Client-only edit (`client/src/App.tsx` + `client/src/theme.css`); no server, schema, migration, or data change.
- Guardrails held: locked look unchanged (true-black, Robinhood lime, violet feature cards, full-color bottom tab icons); the fifteenth-pass simplification is untouched — same blocks per tab (Home 3, Battle 4 incl. collapsible How-duels-work, Trade 3 headed parts, League 3, Profile 3), no removed content restored, no stat duplicated on a screen (the Trade scrub readout swaps INTO the existing price/change lines in place; the toast is an overlay, not a section). Game data untouched (The Commissioner / Detroit, 500 coins, positions [], duel history, coin-only economy); BTC/USD only, real Coinbase prices; nothing deployed. Patterns the report says to AVOID were not used: no confetti, no gooey/liquid morphs, no parallax/scroll-jacking, no rolling numbers in dense rows (odometer is hero/wallet only), no bouncy springs on utility motion.
- Pattern 1 — Chart scrubbing (60fps / Ripplix / Robinhood Spark grammar, report §2 #1): press-and-hold/drag on the Trade MarketChart and the Home bankroll sparkline (BtcSparkline). Crosshair snaps to the nearest real Coinbase candle, dot on the line, readout chip shows Detroit time (America/Detroit, 12-hour) + price and is clamped inside the chart at both edges (`clamp()` on the chip's left position); `touch-action: pan-y` keeps vertical page scroll working. On Trade, the big price readout updates in place while scrubbing (change line swaps to "Scrubbing · <time> ET") and restores to live on release; Home swaps its header time/price in place the same way.
- Pattern 2 — Odometer numbers (report §2 #2, hero only): `useAnimatedNumber` (rAF, ease-out cubic ~650ms, tabular mono) rolls the Home bankroll hero and the app-bar wallet pill to new values on change (from 0 on first mount); duel scores count up 0 → final via `ScoreCountUp` (~750ms) in the Battle VS room and on completed duel cards in My Duels. Dense rows/tables never roll — they swap as before.
- Pattern 3 — Sliding-pill segmented controls (Bencho, report §2 #3): one measured pill glides (transform + width, 280ms cubic-bezier(0.32,0.72,0,1)) behind chart-type (Candles/Line/Heikin-Ashi), timeframe (24H/7D/1M), and the Buy/Sell trade-side toggle (lime pill for Buy, red for Sell). Indicator toggles (multi-select, so no single pill) keep their pills but gain the selected-chip pop.
- Pattern 4 — Press feedback (Ripplix micro-interactions, report §2 #8/#11): global `button:active` scale 0.97 squash on pointerdown (120ms ease-out, transform only); selected coin chips (10/25/50/100), wager chips (50/100/250), indicator toggles, and League compare chips get a 220ms `chip-pop` snap when they lock in.
- Pattern 5 — Screen transitions (report §2 #12/#14): tab switches keep the fade/slide settle, now 220ms, and panels stagger in on each screen's first mount (`.stagger-in`, 55ms steps, capped at 5 children); the app bar condenses on scroll (56px → 46px, avatar scales to 0.88, `backdrop-filter: blur(14px)` over rgba(5,5,7,0.82)).
- Pattern 6 — Game moments: entering the Battle live room slides YOU in from the left and the rival from the right with a VS pop (380ms, keyed by duel id so it plays when a duel takes over the room); duel finishes get the score count-up plus a win/lose card treatment in My Duels (gold border + gold spine + VICTORY line for a win, red border + red spine + DEFEAT line for a loss). Tasteful and fast — no confetti, per the report's avoid list.
- Pattern 7 — Feedback toasts (Details.so polish, report §2 #10): successful trades (buy/sell/close-all), duel creation, and auto-score finishes confirm with a spring-in toast (300ms, slight overshoot, check icon, server's real message verbatim, 4.2s auto-dismiss, manual dismiss). Failures never toast — they stay on the persistent feedback line, per the report's error rule.
- Pattern 8 — Skeleton loading (report §2 #7): shimmer skeletons at the final layout's exact dimensions replace blank flashes — the app's first load (app-bar + hero + card shapes), the Trade chart block (190px chart + indicator panels) while Coinbase candles load, and the Home sparkline slot. Shimmer is a 1.6s sweep, transform only.
- Pattern 9 — Reduced motion: every animation above (press squash, stagger, chip pop, toast, VS, chart wipe, shimmer sweep, odometer, sliding pill) collapses to instant/fade-only under `prefers-reduced-motion: reduce` via the theme media query + the `usePrefersReducedMotion` hook. Chart first-draw gets a one-time 550ms left-to-right wipe (report §2 #13); range/data updates never re-run it.
- Sources (from the research report, read 2026-11-17): Bencho https://bencho.dev/finds · 60fps review https://atlas.justcallmebryan.com/sites/60fps · Ripplix mobile https://www.ripplix.com/platform/mobile-app · Robinhood Spark scrubbing https://deepwiki.com/robinhood/spark/3.4-scrubbing-interaction · segmented spring https://ui.bytogether.agency/docs/components/tabs · toast timings https://www.stellae.design/components/toast · number ticker guidance https://www.affectui.com/motion/number-ticker — interaction references only; no content, counts, or links from the platforms are rendered in the app.

## Edit 2026-11-17 (fifteenth pass) — SIMPLIFICATION: one job per tab, separated blocks, dev content off the player surface
- Verbatim request: `Everything is all over the place and it just seems confusing and not seperated enough. I need you to go theough this and make it way more simple and look more like a actual game then a vibe coded site` — executed as an information-architecture pass per the parent spec, NOT a restyle: the locked true-black / Robinhood-lime / violet look and full-color bottom tab icons are unchanged. Client-only edit (`client/src/App.tsx`); no server, schema, migration, or data change — milestones, signals, and adjustWallet stay fully intact server-side, just unrendered in player tabs.
- One section pattern app-wide: `SectionTitle` is now small-caps (13px, tracked, uppercase) + at most one caption; blocks sit in the existing cards with consistent mt-5 gaps so nothing flows into the next block. One primary lime button per screen; everything else ghost/secondary.
- HOME (3 blocks): (1) bankroll hero in coins — sparkline inside, ONE lime "Enter a duel" + ghost "Trade BTC", total + single "free · in BTC · started at 500" line (coins counted once; the app-bar pill is the only other coin display); (2) Rookie checklist while the rookie loop is incomplete, swapping to Featured Rooms once it completes (computed from the real record: starter grant + 3 BTC trades + a duel entered + a duel finished) — never both; (3) Activity. REMOVED: the second player-card hero (identity lives in the app bar + Profile), Season Quests, and the "Build: N of N weeks app-ready" button.
- BATTLE (4 blocks, in order): (1) Live room — full VS screen only when a duel is open/active, otherwise a slim one-line empty state (pot shown once, in the escrow strip; the long accept-step explainer trimmed to plain player copy); (2) "Pick a room" — the Tournaments board and Stakes Ladder MERGED into one picker (Rookie Rumble 50 · BTC/USD Cup 100 · High Roller Open 250; pot shown is the real 2× escrow; Enter is a ghost button that sets the wager in the creator, as before); (3) My Duels (the create/manage section, retitled from "Duel rooms" — its lime ESCROW & OPEN ROOM is the tab's one primary button); (4) "How duels work" — the old full Rules card shrunk to a collapsible strip holding the §6 weight bars, the escrow/pot math, house rules, and the Score Lab's one useful line (Score = 0.40·R + 0.25·K + 0.15·C + 0.10·A + 0.10·B).
- TRADE (functionally unchanged, 3 headed blocks): Chart / Your position / Trade ticket — the position card was lifted out of the chart card so each part is its own separated block under its own small-caps heading; the recent-trades feed sits under the ticket.
- LEAGUE (3 blocks): Standings (podium + table + head-to-head) · Season stats (the former Season charts, retitled) · Trophy Shelf & badges — now on this tab ONLY. REMOVED: Score Calculator (its formula line lives in Battle's How duels work).
- PROFILE (3 blocks): Player Card (the one full identity/stats display) · Player settings (incl. welcome-tour replay) · Wallet history (ledger rows only). REMOVED from the player surface: the Adjust wallet admin form, the wallet balance hero (balance already in app bar + Home hero), the second Trophy Shelf, Signals board, Screens Gallery, Build Plan (milestones), Deploy Line, and Blueprint sections — components deleted from the client; all data/actions untouched server-side.
- Badge fix: the "League Ready" badge previously required "6 of 8 build weeks app-ready" (developer content on a player badge) — it now requires reaching 1100 MMR (Gold tier), computed from the real wallet MMR like every other badge. Tour copy that mentioned season quests updated to match the simplified surface.
- Guardrails held: profile "The Commissioner" / Detroit, coin-only economy with server enforcement, BTC/USD only, real Coinbase prices, nothing deployed.

## Edit 2026-11-13 (fourteenth pass) — YOUR BOOK out, one-money coins, chart rebuild, pro sign-in look
- Verbatim asks: remove the circled "YOUR BOOK" box (BTC/USD prototype row + ETH/KAS legacy rows); fix the BTC price pill overlapping candles + add a dashed level line; chart-type switch (line / Heikin-Ashi / candles) + 3 indicators; explain/replace the $50,880 book value with a simple system where play coins ARE the money (everyone starts with 500); opinion/look for official sign-in (email / Google / Apple).
- YOUR BOOK removal: the entire Trade-tab book table is deleted (prototype BTC row, manual Current price input + Update price + Remove, ETH/KAS legacy rows + explainer text). No player-facing "prototype" wording or manual price editing remains; the purple position card is the only position display. Server `updatePrice`/`deletePosition` actions remain defined but have no client entry point.
- Prototype book retired in data: migration `0008_retire_prototype_positions_coin_system.sql` = `DELETE FROM positions WHERE source='prototype'` (BTC 0.52, ETH 5.2, KAS 12,450). Kass's profile (The Commissioner, Detroit, onboarded), 500-coin wallet, MMR and duel history are untouched. `importPrototype` no longer seeds any positions, so a fresh import also starts clean (500 coins, 0 BTC).
- One-money coin system (the design): coins are the ONLY money — one wallet funds trades AND duel wagers; coins locked in an open BTC position or escrowed in a duel are not free to spend elsewhere (server enforces both balances). New actions `buyBtcWithCoins` / `sellBtcForCoins` (20 total): buy spends whole coins at the live Coinbase spot price (server-fetched, qty = coins/price, weighted-avg cost, wallet ledger `trade_buy` + trades row); sell closes a slice measured in current coin value (selling N coins' worth removes N/price BTC and credits exactly N coins; Close all credits the rounded full current value) with ledger `trade_sell` + trades row; both enforce free-coin/position limits and the 60-trades/hour cap, and fail clean (no state change) when Coinbase is unreachable. Position accounting in coins: coins in = qty × avg_cost, current value = qty × live price, P/L = difference (coins + %). Home hero is now BANKROLL IN COINS (free + in-BTC, breakdown "500 free · 0 in BTC · started at 500"); no dollar book value remains player-facing (League bankroll-mix and gallery mocks converted too) — the BTC market price itself stays in dollars as market data. Trade UI: side toggle, quick chips 10/25/50/100/Max + custom amount, live BTC estimate, Close all on sell.
- Chart (Trade tab): the last-price tag moved OUT of the candle area into a reserved 62px right gutter; a dashed line runs across the plot at the last price. Segmented chart-type switch Candles / Line / Heikin-Ashi (HA computed from the real Coinbase candles: HA close = (O+H+L+C)/4, HA open = avg of prior HA open/close). Exactly 3 indicators, all computed client-side from the same real candle closes and toggleable: EMA 20 overlay (sky line + current value), RSI 14 sub-panel (Wilder smoothing, 70/50/30 guides + current value), MACD 12/26/9 sub-panel (MACD + signal lines + histogram + current value).
- Auth presentation: welcome + sign-in steps now lead with the professional pattern — white "Continue with Google" (multicolor G), black "Continue with Apple", dark "Continue with email" — above the player-card setup, with the honest line on screen: one-tap Google/Apple sign-in activates with the store build; in this edition the buttons continue into player-card setup, no OAuth is faked and no email is collected.
- Untouched: duel escrow/pot/scoring (§6 weights), Coinbase candle + spot feeds, bot rivals labeled as bots, BTC/USD-only enforcement, nothing deployed.

## Edit 2026-11-13 (thirteenth pass) — the complete new-player flow + platform v27/v28
- Verbatim request: `I need you to really go through this game and visualize a brand new person downloading this and fix this to be a complete all around finish product of a game... from start screen sign in / sign up landing page to right after you land in home page and whatever pop up or setting up profile then home page and ect. This is to start a BTC/USD only 24/7 duel and tornment paper trading game... Fix it all and give me a truly end product game`
- New-player flow (the app now opens on it until the stored profile says setup is done): (1) Welcome/landing — Season 1 live banner, crossed-swords mark, the real Coinbase BTC/USD 24H sparkline, stat tiles (BTC/USD only market · 500 starter coins · 24/7 rooms & cups), "Create my player card" / "I already play — sign in", honest fine print (paper trading, coins have no cash value, 17+). (2) Sign-in — device-local in this edition and says so plainly (Google sign-in ships with the mobile build); handle entry lands on the same real save. (3) Player-card setup (step 2 of 3) — handle (2–20 chars, validated server-side) + optional home market, a LIVE card preview (initials monogram, tier/level from the real MMR, real coin balance), and the 500-coin starter-grant explainer. (4) Quick tour (step 3 of 3) — three cards (Trade BTC/USD · Duel for the pot with the real §6 weights · Climb the league) ending on "Enter League HQ". A fresh install auto-imports the prototype snapshot in the background during the flow so setup lands on a real league.
- Server: new `player_profile` table (migration `0007_player_profile_onboarding.sql`: handle, home_market, onboarded_at) + two actions (18 total): `completeOnboarding` (saves the card, marks onboarded, pays the 500-coin starter grant ONLY if no starter_grant ledger row exists — idempotent, verified: sandbox wallet already had the prototype grant, so it paid nothing and said so) and `updateProfile` (settings edits). `getState` now returns `profile` (nullable). The stored handle/initials now drive the app bar, Home player card, Battle VS screen, League "You" row, and the Profile player card (no hardcoded name).
- After landing: a Rookie checklist on Home (claim coins → 3 BTC trades → enter a duel → finish one), every step computed from the real record with a working CTA per step, self-removing when the loop is done. Battle gained a Tournaments · 24/7 board (Rookie Rumble 50/500 · BTC/USD Cup 100/1,000 · High Roller Open 250/2,500) whose Enter sets the duel-room wager to the entry fee, with plain copy that entries play out as duel rooms against the bot field in this edition (full brackets = multiplayer build). Profile gained Player settings (edit handle/market on the stored card; failed saves keep typed values and surface the server's answer) + "Replay the welcome tour" (the same 3-card tour as an overlay). Screens gallery updated (sign-in screen now marked live; an 11th Tournaments phone added).
- Platform v27 (guest access) classification, recorded in `server/src/actions.ts`: playing the game is this artifact's intended use, so the gameplay loop (reads, onboarding/profile, trades, price refresh, duels, signals) is open to owner and guest alike — one shared game state by design, no per-user private rows or blobs exist to partition. Owner-only (`ctx.viewer?.isOwner === true`, denial returns a clear result and writes nothing): importPrototype (seed), adjustWallet (arbitrary coin mint/burn), deletePosition (removes a book row), toggleMilestone (owner's build tracker). Evidence: the audit browser session carries NO owner viewer — with every action guarded, setup dead-ended there (first audit's P1); after classification, the probe drove the full flow end-to-end in that same session (welcome → setup → tour → Home) and the profile persisted; `adjustWallet` invoked without a viewer still returns the owner-only denial. Platform v28: no Cloudflare viewerFbid/ownerFbid/displayName reads exist anywhere in the source (checked) — only `isOwner` is used.
- Critic P2 (tour weights "contradiction") checked against source and left as-is: the shipped RulesCard and the server formula both read Returns 40 · Risk control (K) 25 · Consistency (C) 15 · Activity 10 · Bonus 10 — the tour copy matches them exactly; the critic's quoted "prior" weights do not appear in the shipped source.
- Untouched underneath: wallet 500 / MMR 1000, positions incl. legacy ETH/KAS, signals, the void duel, 8 milestones + statuses, BTC/USD-only enforcement, Coinbase feeds, no mining, nothing deployed, no GitHub push (weekly cadence stands).

## Edit 2026-11-04 (twelfth pass) — four-tab verification vs the mockup board + clip fixes
- Follow-up verification on the tenth-pass rebuild: drove Battle, Trade, League, and Profile at phone width (390px) against Kass's mockup board. Battle = Stakes Ladder glow cards (Practice 100 / Mid 200 / High Roller 500 prize pools — the real 2× pots) with lime Enter Now; Trade = Robinhood market view (huge price, real Coinbase candlesticks, lime 24H pill, High/Low/Volume from the fetched candles, Sell/Buy pills, deep-purple position card); League = avatar podium with gold #1 center and the You row lime-glow highlighted at #5; all with zero clipped nodes. Two defects found and fixed in this pass: (1) the Home hero sparkline price could clip its last digit at phone width (the audit's phone capture showed "$77,860.8") — the row now wraps with the price shrink-0/nowrap, and the re-audit capture shows the full price; (2) the purple position card's Value figure overflowed its column by 3px — stat values stepped from 22px to 20px. Also: the Battle live room no longer falls back to the most recent finished/voided duel — only an open or active duel takes over the VS screen, otherwise the room shows its honest empty state. No server, schema, or data change.

## Edit 2026-11-04 (eleventh pass) — delivery fix + Robinhood portfolio hero, editorial remnants out
- Follow-up on the same verbatim request (mockup board + Robinhood photos). Two fixes on top of the tenth-pass rebuild: (1) An audit capture caught a transient `/actions` 500 that stranded the app on the "Couldn't load the league" screen even though `getState` itself was healthy — the state query now retries 3× with backoff and the error screen only renders when there is no loaded state at all (a failed background refresh keeps the last good state on screen). (2) The Home hero still carried the previous design's magazine headline ("Paper Trading League" + explainer paragraph); it is now a Robinhood-style portfolio hero — "Your book value" as the huge number from the real positions, the real unrealized P/L as the lime/red change line, the live BTC 24H sparkline under it — and the numbered editorial section chips (01/02/03/04) left over in `SectionTitle` are removed app-wide. No server, schema, or data change; all 16 actions and every stored row untouched.

## Edit 2026-11-04 (tenth pass) — REBUILD to Kass's mockup board + Robinhood photos: true-black game UI
- Verbatim request: `This doesn't look like a game at all like these do. The two are from Robin Hood Ui. The left is what I picture it to look like` — with three images: his saved Grok-style mockup board for THIS game (market view with candlesticks, PVP live duel room, stakes ladder, avatar podium leaderboard, profile card) and two Robinhood app photos (pure black, lime range pills + huge lime Buy/Sell, deep purple position card). The Editorial/porcelain direction is scrapped entirely.
- New visual system (`client/src/theme.css` + App.tsx): true-black bg #050507, dark glass cards (20px radius, soft shadows), Robinhood lime #C6F135 as the one primary accent (buttons, active range pills, gains, your side), red #FF5252 for losses/rival side, deep violet/purple feature cards (hero wash, position card #2A1A5E family, High Roller), teal #00E5C7 glow borders on room cards, gold only for trophies/champion/#1. Display type is now Archivo black (Anton/editorial removed). Avatar discs rebuilt as designed monogram avatars with per-rival colored gradient rings (gold glow for #1). Bottom tab bar is black; Kass's full-color tab icons kept exactly as-is.
- Screen mapping: HOME = hub (violet hero with a REAL BTC/USD 24H sparkline from Coinbase candles, player card, glow featured rooms, quests, activity). BATTLE = Stakes Ladder (Practice Arena 50 / Mid Stakes 100 / High Roller 250 — "Prize Pool" shown is the real 2× pot, 100/200/500 coins; Enter Now prefills the duel creator wager via a wager request state) + rules + PVP live duel room (you in lime vs rival in red, pot, escrows, score build-up) + duel rooms. TRADE = Market view (huge white BTC price, range pills 24H/7D/1M with lime active fill, real candlestick chart with right-edge last-price tag, High/Low/Volume computed from the fetched candles, huge Sell/Buy pills that set the side and jump to the real trade ticket) + deep-purple position card (Quantity / Value / Average Cost / Total Return % / Unrealized P/L from the real BTC position) + your book + ticket + feed. LEAGUE = avatar podium leaderboard (center #1 gold ring, real MMR order, You row lime-glow highlighted) + table + head-to-head (you lime vs rival red) + trophies/charts/score lab. PROFILE = Profile Card (centered avatar with level badge, tier from real MMR, Duel Record / Win Rate / Total Won from REAL duel history — currently 0 finished duels + 1 void, shown honestly with a note; hexagonal badge icons earned/locked honestly; glowing teal CHALLENGE ME button routing to Battle) + wallet/build/deploy content below in the same style.
- New server action `getBtcCandles` (16 actions total): fetches the free Coinbase Exchange public candles endpoint `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=…` (3600 for 24H, 21600 for 7D, 86400 for 1M; no key), validates numeric [time, low, high, open, close, volume] rows, returns oldest-first (24/28/30 candles). Tested live from the build shell 2026-11-04: returned real hourly candles (BTC ~$77.6k) and stats. On any failure the action returns ok:false with an honest message and the Trade screen falls back to the stored price + a labeled unavailable state — no simulated chart. No schema/migration change; no invented players-online counts, prize pools beyond the real 2× pot math, win rates, or returns anywhere.
- Untouched underneath: wallet 500 / MMR 1000, positions incl. legacy-badged ETH/KAS, 1 BTC signal, void duel history, 8 milestones + statuses, BTC/USD-only enforcement, Coinbase spot feed, no mining, nothing deployed, no GitHub push (weekly cadence stands).

## Edit 2026-11-04 (ninth pass) — REDESIGN: "Editorial League Program" light theme
- Verbatim request: `I don't like the way the ui looks like I have all my other UIs do something completely different then what I would typically see . I don't want it to look janky and vibe coded` — Kass rejected the eighth pass's arena-navy + neon-green system (the same language as his TradingAgent/Lotto dashboards) and ordered something completely different.
- New visual system ONLY (no server, schema, or data change; all 15 actions and every stored row untouched): warm porcelain paper background #FAF6EF, ink-black text #16130E, ONE accent — international orange #FF4D00 — for primary actions/highlights; functional green #177245 / red #C1272D only for gains/losses/P&L and buy/sell direction; gold #C99700 reserved for trophies/champion/coin moments. No navy, no neon, no gradients, no glows, no glassmorphism (backdrop blur removed; podium gold gradient flattened).
- Typography: Anton condensed uppercase display headlines (program-cover hero "THE LEAGUE IS OPEN."), Archivo grotesque body, IBM Plex Mono tabular numerals. Flat white cards with 1px ink borders and ONE radius (8px) everywhere; numbered section headers (01 — Featured Rooms style) with ink rules; buttons are ink-black or orange pills, chips outlined pills; duel room cards carry an orange ticket-stub spine; bottom tab bar is porcelain with Kass's full-color tab icons unchanged (active label/indicator now orange instead of neon green).
- Anti-jank pass: every `truncate` class removed in favor of wrapping (no clipped labels at phone width), consistent 8pt spacing, stat/quick tiles given hairline borders instead of filled blobs.
- Untouched underneath: wallet 500 / MMR 1000, positions incl. legacy-badged ETH/KAS, 1 BTC signal, void duel history, 8 milestones + statuses, BTC/USD-only enforcement, Coinbase feed + labels, no mining, honest quests/badges, nothing deployed, no GitHub push (weekly cadence stands).

## Edit 2026-11-04 (eighth pass) — FULL MAKEOVER: Paper Trading League Game + platform v26
- Verbatim request: `I renamed the project to what I'm trying to do with it. Look in my drive and under Mac projects and into the paper trading league game and then give the entire app a make over in whatever style you want do whatever you want to create something amazing when it comes to the UI and fun. Give it a 100 percent run thru upgrade advanced and your vision , Go` — the artifact is renamed "Paper Trading League Game" (space.json name already updated by the rename) and the entire presentation layer was rebuilt around Kass's own league design.
- Drive sources read for this pass (Google Drive, connected account): folder "Mac Projects" (id 1T0srwQDo_YjNsnN48KnfYn6aQNQtNoJW) contains "Trading-League-Game copy"; the prototype `TradingLeagueApp.jsx` (29,386 bytes, in folder "01 — Projects", file id 1_IBaQinG6lm6VGfjW0nfDld9jrx8J2kS) was downloaded and read in full — its design language (dark arena, black italic display type, gradient hero cards, collectible player card with tier, coins economy, tournaments list, gold-#1 rankings) grounds the makeover. Its demo data (mock standings, fake P/L, seeded tournaments) was NOT carried over — every number in the app still comes from stored state. The makeover brief's summary of the Trading-League-Game README (tournaments/duel rooms, public trader identity, leaderboards, coins, badges/trophy shelf, seasons, sports-league weighted scoring = the app's real R .40 / K .25 / C .15 / A .10 / B .10 formula) matches the blueprint already in `~/workspace/g-asisit-work/README.md`.
- New visual system (`client/src/theme.css`): arena navy (#060b18 bg, #0d1526/#131e35/#1c2a49 surfaces, #22335a borders), neon-green accent #3ddc84 (Kass's Lotto neon), gold #f5c542 reserved for trophies/champion moments, teal for rivals, Archivo italic black display type + IBM Plex Mono numerals. Hero-wash/gold-wash gradient classes on hero surfaces only; tab-enter settle animation + width-animated bars, all disabled under prefers-reduced-motion; live-dot pulse for LIVE markers.
- Per tab: HOME = League HQ (Season 1 live banner, player-card hero with tier/level/XP from real MMR, MMR/W-L/coins/book-P-L tiles, quick actions, Featured Rooms = the six bot rivals as duel rooms, Season Quests, real-state Activity feed merged from wallet ledger + trades + duel results, build chip). BATTLE = Tournament Lobby (Rules card with the five real scoring weights as labeled bars + escrow/pot math + anti-abuse in plain words, dramatic VS Live Room with animated component bars, create-a-room form with wager preset chips 50/100/250 + pot preview, duel room cards with all existing actions). TRADE = Trading Room (BTC/USD hero with the live Coinbase price big, "your book" position cards, EXECUTE BUY/SELL action-panel ticket, room feed). LEAGUE = Standings (MMR podium with gold champion, full table, You-vs-rival head-to-head bars from real record vs the bot's published card, Trophy Shelf + badges, season charts, Score Lab). PROFILE = collectible Player Card (identity/tier/XP/stats), trophy shelf + badges, gold Coin Wallet card + adjust + full ledger history, signal board, screens gallery updated to the new names/look, build plan, Deploy Line, blueprint.
- Honesty rules kept: quests (First Blood, Warm-Up Laps, Duelist, The Climb, Open a Book, Signal Caller), badges (First Win, Sharpshooter, Active Trader, Veteran, Coin Baron, League Ready), trophies (1/3/5/10 wins) and the activity feed are all computed client-side from getState's real rows — locked items render locked with the requirement named; nothing is fake-completed. Tier (Bronze/Silver/Gold/Platinum) and level derive from real MMR by the same 100-MMR-per-level rule the app already used. Rival MMR/win-rate remain the game's published bot-league cards, labeled as bots.
- Untouched: server logic and data (only `description` fields added — see v26 below), BTC/USD-only enforcement, Coinbase feed, full-color bottom tab icons (same 5 tabs/order, green active label + line), phone shell, no mining/Project-Mine content, no deploy, no GitHub push (weekly cadence stands).
- Platform upgrade v26 (agent-readable actions): a one-sentence `description` was added to all 15 defineAction calls in `server/src/actions.ts`; names, schemas, handlers, and guards unchanged. Verified via artifact.list_actions after build.

## Edit 2026-10-30 (seventh pass) — price feed switched to the free Coinbase public API
- Verbatim request: `How about we connect the free coinbase api to get that so we don't have to pay right now` — Kass chose Coinbase's free public API for real BTC/USD prices instead of paid Polygon.io. (The same message's git-cadence change — weekly pushes instead of per-change — is process, handled outside the app; no GitHub push in this build.)
- `refreshPrices` now fetches Coinbase's public spot endpoint `https://api.coinbase.com/v2/prices/BTC-USD/spot` server-side (no API key, no account, no cost), parses `data.amount` (a string) only when `data.base` is `BTC` and `data.currency` is `USD` and the amount is a positive finite number, and writes it into the BTC position's `current_price` only (BTC/USD-only, unchanged). Failure paths unchanged in behavior: HTTP error / network failure / unusable payload → ok:false, prices untouched (last known price stands), message names Coinbase and says the last known price stands; hand entry still works.
- Tested source — Coinbase public spot price API (keyless): test command `curl -s "https://api.coinbase.com/v2/prices/BTC-USD/spot"` from the build shell on 2026-10-30 returned HTTP 200 with `{"data":{"amount":"76581.005","base":"BTC","currency":"USD"}}`.
- Every user-facing CoinGecko label replaced with Coinbase: the Trade screen price-source label, the server refresh success/failure messages, the Deploy Line "waiting" list (prices now listed as solved — free Coinbase feed, Polygon.io no longer required) and its next-moves note, and the blueprint footer note. A full-source scan confirms zero CoinGecko references remain in `client/src` / `server/src`.
- Week 8 milestone record: `importPrototype` writes the new note (live BTC/USD price via the free Coinbase public API is ready — no key, no account, no cost; store submission still a deploy step; Polygon.io no longer required), and migration `0006_week8_note_coinbase_feed.sql` sets the same `status_note` on the existing Week 8 row. No other rows touched; game data (wallet 500 / MMR 1000, positions, signals, duels, milestones' other fields) unchanged. BTC/USD-only, full-color bottom tab icons, and the Project-Mine removal all stand. Nothing deployed, nothing pushed to GitHub.

## Edit 2026-10-30 (sixth pass) — Project-Mine removed; game only
- Verbatim request: `I need you to relook over this game bc this project mine was a completly different project then this one please only keep the game in building in here` — Kass's correction: Project-Mine is a completely separate project of his that entered this artifact only via the old prototype snapshot. It does not belong in G-Board.
- Removed everywhere: the Mining section on the Profile tab (hashrate / KAS logged / value logged stat cards, the log-entry list, and the "Log a mining day" form), the KAS-per-log bars chart in League charts (and the pickaxe icon that only served it), the screens-gallery entry (now "10 · Profile" — MMR, record, signals, build plan), the prototype-import copy that mentioned it, and the server surface: `getState` no longer returns mining logs, `importPrototype` no longer seeds one, and the `addMiningLog` / `deleteMiningLog` actions are deleted. The game's state is the duel game only.
- Data safety: no game data was touched — wallet 500 / MMR 1000, the 3 positions (BTC tradable; ETH/KAS remain legacy portfolio holdings — holdings, not the removed project), signals, duels, trades, and milestones are unchanged. The stored mining rows were not deleted either: the `mining_logs` table definition stays dormant in the schema (no action reads or writes it) so nothing of Kass's is destroyed; his Project-Mine data lives in its own project and in the GitHub prototype (app.py).
- Kept intact: BTC/USD-only enforcement, the bottom tab bar (Home/Battle/Trade/League/Profile), and the AAA dark finish. Nothing deployed.

## Edit 2026-10-30 (fifth pass) — BTC/USD only + AAA visual rebuild
- Verbatim requests: `only start with btcusd as the only thing we should be able to trade and we'll add more stuff later` + `I want this to look less like a vibe coded game and more like a absolute AAA platform game`, with the parent's specifics: BTC/USD enforced everywhere (not just hidden), bottom tab bar kept (same 5 tabs, same order, green active-indicator line from Kass's screenshot), ALL emoji replaced with one consistent professional icon set, premium dark finish, no deploy.
- BTC/USD-only enforcement (server, `server/src/actions.ts`): a `normalizeTradableSymbol` helper accepts BTC / BTCUSD / BTC/USD / BTC-USD spellings and normalizes to the stored symbol `BTC`; `addTrade` and `addSignal` reject any other symbol with "This edition trades BTC/USD only — more pairs arrive in a later edition. Nothing was recorded." `updatePrice` rejects non-BTC positions as legacy holdings. `refreshPrices` now fetches bitcoin only (`https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd`) and reprices only the BTC position. `autoCompleteDuel` scores duels from the BTC position + BTC trades only; the Battle preview and score lab do the same client-side.
- Client: the Trade ticket is locked to a BTC/USD pair card (no free symbol entry) with a Buy/Sell segmented control; the signal form is likewise locked to BTC/USD; duel copy states duels are BTC/USD. Kass's data is NOT deleted: ETH (5.2) and KAS (12,450) prototype positions remain on the books, badged "LEGACY HOLDING — not tradable in this BTC/USD-only edition", with no price-edit controls and no live repricing; ETH/KAS prototype signals remain, marked legacy. Wallet 500 / MMR 1000 and all other records unchanged (verified via getState before/after in the sandbox; sandbox test writes never reach production).
- Migration `0005_week8_note_btc_only.sql` corrects the stored Week 8 milestone `status_note` (written by 0004) from "Live BTC/ETH/KAS prices…" to the BTC/USD wording; `importPrototype` writes the same corrected note for fresh imports. No other rows touched.
- AAA rebuild (client + theme): `theme.css` is now a premium dark finish in both system modes — deep charcoal-green surfaces, hairline strong borders, one lime accent (#bff747, the tab-bar green Kass screenshotted), gold/teal secondaries, card/pop elevation shadows, tightened display type. A single stroke-based SVG `Icon` set (24px grid, 1.7 stroke, round caps) replaces every emoji in the UI — bottom tabs (Home/Battle/Trade/League/Profile, same order, 3px lime indicator on the active tab), app-bar coin pill, quick actions, battle VS screen, charts, deploy line, and the screens gallery. Fox/bot emoji avatars became monogram discs (K for Kass, rival initials). Rival copy refocused on BTC (KasKing is now a "BTC range trader"). Verified by a full-source scan: no emoji characters remain in `client/src/App.tsx` (remaining KAS mentions are the KAS legacy holding — a portfolio position, not a market in this edition).
- Sandbox verification: ETH trade rejected, KAS signal rejected, "BTC/USD" buy accepted and stored as BTC, refreshPrices updated BTC only ($76,638 at test time) leaving ETH at its prototype price, updatePrice on the ETH position rejected with the legacy-holding message.


## Edit 2026-10-29 (fourth pass) — milestone status moved into the data
- Parent addendum: the Home chip said "6 of 8 weeks app-ready · prices live" from a hardcoded client `WEEK_STATUS` map while `getState` returned all milestones `done:false` — fix at the record level. Migration `0004_milestone_status_records.sql` adds `milestones.status` (ready / app-scope / deploy-step / mixed) + `milestones.status_note` and sets them on the existing rows by week; `importPrototype` writes the identical status + note for fresh imports. Statuses: Weeks 1, 2, 5 = ready; Weeks 3, 4, 6 = app-scope with the shipped-app limit named in the record's note (Week 3: bot accept, not a human deep-link; Week 4: polling, not Socket.io; Week 6: device check belongs to the shipped app); Week 7 = deploy-step only; Week 8 = mixed (prices ready via CoinGecko, store submission is a deploy step). No week was bulk-marked done — the `done` checkbox column is untouched — and no other data changed (wallet 500 / MMR 1000, 3 positions, 3 signals, 0 duels/trades preserved).
- Client: the `WEEK_STATUS` map is deleted. `getState` now returns `status` + `status_note` per milestone; the Home build chip computes its count from the records (ready + app-scope = app-ready; Week 8 mixed = prices live), and the build-plan badges and Deploy Line week list render each record's own status pill and note. Only presentation helpers (`statusPill`/`statusTone`) translate a status value into a label/color — no per-week status content lives in the client anymore.

## Edit 2026-10-29 (third pass) — exactly a mobile phone app + honesty fixes
- Verbatim requests: `Don't forget to make it like a Mobil phone app would be exactly` plus the parent's addendum (fix the 0/8-vs-ready contradiction; make duel accept a real matched-escrow ledger record; label the accept as bot-rival accept, never a human invite link).
- Mobile-app restructure (client only): the page is now an app shell — a centered max-430px phone column (full-bleed on a phone) with a sticky app bar (avatar, level/MMR/record, coin pill, live-duel strip), exactly one tab screen visible at a time, and a fixed bottom tab bar with safe-area padding: Home (greeting, portfolio hero card with quick actions Duel/Trade/Prices/League, build chip, Arena rival list, recent activity), Battle (VS screen + duel creator/list + wallet), Trade (portfolio & paper trades), League (leaderboard + charts + score lab), Profile (profile card, signals, swipeable all-screens gallery, build plan, deploy line, blueprint). All viewport-based multi-column grid classes were removed so the phone column never squeezes desktop layouts; the pill anchor nav and the desktop stats grid are gone. All prior actions/data preserved; challenge buttons prefill the duel creator via a challenge request state.
- Milestone honesty fix: one `WEEK_STATUS` map in the client is now the single source for the Home build chip ("6 of 8 weeks app-ready · prices live"), the per-week badges/notes in the 8-week build order, and the Deploy Line screen's week list — they cannot disagree again. Ready: Weeks 1, 2, 5. Ready — app scope: 3 (bot accept + matched escrow; human deep-link belongs to the shipped app), 4 (15s auto-refresh, not Socket.io), 6 (min-3-trades void, rate caps, rematch cooldown; device check belongs to the shipped app). Week 8: live prices via CoinGecko ready, store submission = deploy step. Week 7 TestFlight = deploy step, never marked ready. Milestone checkbox rows in the DB were not rewritten; the checkbox remains the user's own tracker and the verified badge beside it is labeled as the verified state.
- Real bot escrow (schema + actions): migration `0003_duel_opponent_escrow.sql` adds `duels.opponent_escrow` + `opponent_escrow_at`. `startDuel` (the accept step) now records the named bot rival's matched escrow on the duel row AND as a zero-amount `opponent_escrow` ledger row (zero because bot money never moves the user's balance; the row makes both sides of the pot visible in the ledger). `completeDuel`/`autoCompleteDuel` record the bot escrow first if a duel is finished straight from open, so a 2× pot is never paid without both escrows on record; void paths write an `opponent_escrow_release` row when an escrow existed. UI shows both escrows and the real pot (wager + opponent escrow) on the battle screen and every duel card, and all copy states plainly: rivals are bots, the accept is the bot's, and no human invite/deep link exists in this single-user edition.

## Edit 2026-10-29 (second pass) — live prices, anti-abuse caps, deploy-line screen
- Same verbatim request as below (build all the way until deploy is said). This pass adds: (1) `refreshPrices` server action — real BTC/ETH/KAS spot quotes from the CoinGecko public API, written into matching positions' `current_price`; labeled in UI as CoinGecko, explicitly NOT Polygon.io (Polygon still needs Kass's own API key). (2) Blueprint anti-abuse enforced server-side in `createDuel`/`addTrade`: 5 duels/hour cap, 60 trades/hour cap, 24h rematch cooldown vs the same opponent after a completed duel (plus the existing under-3-trades auto-void in `autoCompleteDuel`). (3) Explicit accept step in the UI: your wager escrows on create; Accept = bot rival escrows a matching wager, pot = 2× wager, battle goes live. (4) Arena now carries all six bot rivals (added PixelPete, HodlQueen). (5) A "Deploy line" (Week 8 readiness) screen: what's ready vs what waits on deploy/keys, with the stop-before-deploy state stated plainly.
- Tested source — CoinGecko public price API (keyless): `https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,kaspa&vs_currencies=usd` — test command `curl` from the build shell on 2026-10-29 returned `{"bitcoin":{"usd":76952},"ethereum":{"usd":2211.45},"kaspa":{"usd":0.03367101}}`. Coinbase spot endpoint also spot-checked as a fallback reference (`https://api.coinbase.com/v2/prices/BTC-USD/spot` → 76799.005) but CoinGecko is the one wired in, since it covers KAS in the same call. On any fetch failure the action returns ok:false and leaves prices unchanged; hand entry still works.
- Milestone checkboxes stay user-controlled: Weeks 1, 2, 5 and the dashboard-scope parts of 3, 4, 6 are delivered and demonstrable in the UI; Week 7 (TestFlight) and literal Week 8 store submission remain deploy steps. No milestone rows were rewritten from code.

## Edit 2026-10-29 — build to the deploy line (duel game, all screens)
- Verbatim edit request: `Let's build it All the way up right untill I say deploy . I think you can literally do it all on your end muse. I'll give permission to whatever for u to control. I want u to handle all the hard stuff. I want this to be a duel game that's fun. With simple graphs and charts and cool fun way. Lets get all the way to what every screen will look like in this game` — interpreted in dashboard scope: game nav, Arena with bot rivals, a live Battle (VS) screen, simple charts, league leaderboard, an "Every screen in the game" gallery of 10 designed screens, server-side auto-scoring, 15s near-realtime refresh, and the phone horizontal-scroll fix. STOP before deploy/store submission until Kass explicitly says deploy.
- Bot rivals (Nova, BearTrap, KasKing, SteadyEddie, PixelPete, HodlQueen) are game-mechanics opponents invented for the game loop, labeled in the UI as bot rivals / bot league — not real people or real records. The user's leaderboard row, battle score, charts, and wallet line all derive from his real stored rows.
- `autoCompleteDuel` action: your score is computed server-side from your actual positions/trades with the blueprint §6 formula; the bot rival's card is deterministic from duel id + rival name (game mechanics, labeled as bot in UI). Anti-abuse: under 3 trades on record → duel auto-voids and refunds. Manual complete/void/start flows unchanged.
- No live price source added: Polygon.io needs Kass's own API key (none connected); prices remain user-entered per the blueprint mock stage, and the UI says so. No deployment or store submission performed.

## Context provenance
- `Pick anyone of my other projects in any of my drives or git and work on that and create a dashboard in the library for me and make sure to name it correctly. Fix up whatever u need to. Like work on the trading bot` (verbatim build request; the trading bot chosen is G-Asisit, per the artifact name the user approved, and its real project files in the workspace)
- Parent conversation inventory: `stock sheets + ticker_data → bot1, the options/ML/crypto plans → G-Asisit or your v0-ml-trading-bot` (assistant inventory of the user's Drive files, read in the parent chat; confirms G-Asisit is the trading-bot project. A separate mining README in that inventory belongs to Kass's separate Project-Mine project — per his 2026-10-30 correction it is not part of G-Asisit/G-Board and nothing from it belongs in this artifact)
- `~/workspace/g-asisit-work/README.md` — 'G-Asisit — Production Blueprint (V3)': a skill-based PvP paper-trading game (duels + tournaments), wallet starts at 500 coins, duel ruleset starting_cash 10000, scoring formula Score = 0.40·R + 0.25·K + 0.15·C + 0.10·A + 0.10·B, trade/position P/L rules, 8-week build order (builder-read source file; grounds the dashboard's structure, formula, and labels)
- `~/workspace/g-asisit-work/app.py` — the user's Streamlit prototype with tabs Tournaments / Portfolio / ML Signals and its exact prototype values (portfolio BTC 0.52 / $33,280, ETH 5.2 / $13,420, KAS 12,450 / $4,180, total $50,880 +1.8%; signals BTC BUY 87, KAS STRONG BUY 94, ETH HOLD 52; rank #7 of 124, prize pool $2,450) (builder-read source file; these exact supplied values seed the dashboard's starting state, labeled as the prototype snapshot, and every one stays editable/deletable by the user)
- `~/workspace/g-asisit-work/ROADMAP.md` — '1. Core tabs done 2. Add paper trading 3. Real data' (builder-read source file; the dashboard delivers step 2, a working paper-trading desk)

## Tested sources
### Local project files (user's own G-Asisit work folder)
**Used by**: seed/state actions and all reference copy (getState, addTrade, duel and scoring actions)
**Test command**: `muse.read` on `~/workspace/g-asisit-work/README.md`, `app.py`, `ROADMAP.md`, `requirements.txt`; `ls` on `screenshots/` (8 UI mockup PNGs present)
**Sample output**: Blueprint stack (Expo + NestJS + Supabase + Redis, Polygon.io market data later), Prisma-style models (User/Wallet/CoinTransaction/Duel/Trade/Position), scoring components R/K/C/A/B with weights 0.40/0.25/0.15/0.10/0.10, prototype portfolio/signals values listed above
**Processing**: Prototype values are imported once as clearly-labeled starting rows (source = prototype) via the dashboard's normal create actions; all formulas (weighted avg cost, unrealized P/L = (current − avg_cost) × qty, duel score) implemented exactly as the blueprint specifies. No live market prices are fetched or simulated — current prices are user-entered, matching the blueprint's 'Mock → Polygon.io' stage.

## Web-search sources
None — no web search used; all content comes from the user's own project files.

## Agent-task sources
None.

## Long-term data behavior
- **Refresh policy**: No external refresh; data changes only through user actions in the dashboard. No cron/refresh triggers.
- **Growth**: Trades, wallet transactions, duels, and signals append over time; positions upsert per symbol. Lists return newest-first with sensible caps.
- **Ordering**: Trades/txns/logs newest first; positions by market value descending; duels by status then recency.
- **Time semantics**: created_at stored as epoch-ms instants, rendered viewer-local.

## Rejected approaches
- **Tried**: Live market prices via a public quote API
  **Why rejected**: The blueprint itself specifies mock prices first with Polygon.io as a later upgrade, and no API key/account is connected; inventing or simulating 'live' prices would misrepresent the project's actual stage. Prices are user-editable instead, and P/L math follows the blueprint.
- **Tried**: Building the dashboard around bot1 or the Drive stock-bot sheets
  **Why rejected**: The parent-chat inventory established those sheets are copies of a public template (stockbot.us) with no original code, while G-Asisit has a real blueprint + working prototype in the workspace and matches the artifact name the user approved.

Imagery not needed: this is a data-dense trading terminal (numbers, tables, score bars); the subject has no photographic content, and the project's own mockup screenshots are design references, not dashboard content.

## Edit 2026-12-12 — Design Pass 1 (Claude design critique picks)
- Source: Kass asked Claude (claude.ai) for a design critique of the game (brief + theme.css sent 2026-12-12), then delegated: "pick the best stuff of it's suggestions that will make our game more better looking and also more enjoyable and just all around better". Full critique saved at `~/workspace/goals/project-g-board/hidden_files/claude-design-critique-2026-12-12.md`.
- Built (pass 1): two CSS bug fixes (placeholder selector painting inputs grey; unlayered base styles overriding Tailwind utilities), cards lit from above + surface/border token lifts, physical lip on Buy/Sell + Join + Daily Pick Up/Down, sliding active-tab pill under full-color icons, one-glow-per-screen discipline (hero only; gold-wash rank/win only), numbers as artwork (Archivo width axis; 56px bankroll hero + 24H change pill; 40px duel scores/BTC price), contrast token fixes (--faint, violet text, text on red), radius scale tokens, premium sheets (28px radius, grabber, 72% backdrop, full-height enter + 220ms exit), web-habit removal (selection/callout off game UI, overscroll, touch-action, tap highlight, touch scrollbars, theme-color #050507).
- Queued next pass, NOT built: broadcast scoreboard duel room, chart-owns-Trade layout, podium staging, coin asset/tier stacks, win coin-flight, sound, haptics.
- No behavior, data, or server changes; locked look (true black, lime, violet feature cards, full-color tab icons, chart color families) preserved.

## Edit 2026-12-12 — Duel rebuild Stage 1 (integrity + Claude's ship-three)
- Source: Kass ordered Claude's duel-fun plan built ("Do it all in whatever order you think and do what's best for the game!!"). Full plan at `~/workspace/goals/project-g-board/hidden_files/claude-duels-critique-2026-12-12.md`. This edit is Stage 1 only: integrity fixes, sprint view + broadcast scoreboard, run-it-back best-of-3, sealed opening. Later stages (turning-point replay, rival-move blips, final bell, laps, bot habits/bankroll, pot/bounties, quarter rule, rivalry ladder) are NOT built here.
- Integrity (server-enforced, pure rules in `server/src/duelLogic.ts`): void+refund only when BOTH sides under 3 qualifying trades; one side under 3 vs 3+ forfeits the pot; a trade qualifies only at >=10% of duel buying power; activity credit full at 3, flat after; 24h rematch cooldown replaced by max 3 games per opponent per 24h (series games count, void games excluded so a void replay is never cap-blocked); 5 duels/hour and 60 trades/hour kept (duel trades now count toward the trade cap).
- Equal buying power: every duel side trades an isolated 1,000-duel-coin portfolio (cash + BTC) regardless of wallet size; wallet and Trade-tab position never enter duel scoring. Exposure-target trading (0/25/50/75/100%).
- Sprint: 3 minutes from the sealed flip; live line from real Coinbase spot ticks sampled server-side (~2s), vertical span never tighter than 0.1% of price; points display (1 pt = 0.01% return), settlement keeps the weighted formula (R40/K25/C15/A10/B10) with returns mapped from sprint points (flat=50, ±50pts saturates), risk from tick-record drawdown, consistency from time at/above buying power.
- Sealed opening: 10s secret pick 0/25/50/100% (no pick = 0%, >0% counts qualifying); bot pick generated server-side at accept from rival style + per-duel seed, stored hidden until reveal; both fill at one live Coinbase price. Bot moves at 40/95/150s, style-driven, each >=15 exposure points so each qualifies; bot trades hidden live, revealed after the bell.
- Series: best-of-3, series dots, gold Decider at 1-1, void replays same game number, decided series run-it-back opens a fresh series; each game own escrow + caps; accept deadline/accepted timestamps stored for the future 30s human accept window (bots accept instantly, labeled).
- Manual score entry and live-duel void retired server-side (escape hatches); open rooms can still be cancelled for refund. Legacy duels settle under the new integrity rules.
- No new external source: prices remain the free Coinbase public API already in use. Production game data untouched; verification in sandbox copies only.

## Edit 2026-12-12 — Duel rebuild Stage 2 (the middle and the ending)
- Source: Kass ordered Claude's duel-fun plan built in full ("Do it all in whatever order you think and do what's best for the game!!"). Full plan at `~/workspace/goals/project-g-board/hidden_files/claude-duels-critique-2026-12-12.md`. Stage 1 (integrity + sprint + series + sealed opening) shipped first; this edit is Stage 2 only: turning-point replay, rival-move blips, final bell, laps + market moments. Stage 3 (bot habits/bankroll, pot/bounties, quarter rule, comeback room, rivalry ladder) is NOT built here.
- Rival moves: `getDuelSprint` returns `opp_moves` — the blip (time + price) lands the moment the bot trades; kind/coins stay server-side until 20s after the move (anti-copy delay) or the finish. Your trades mark the line in lime as they happen; rival blips are violet (diamond while unrevealed, triangle once revealed). The sprint line's x-axis is now true duel time so markers/shade/replay sit at their real moments.
- Final bell (server-enforced): 2:00 timer gold (Stage 1) + closing-stretch gold shade/frame on the chart; 2:30 holdings snapshot derived exactly from stored duel trades + the tick nearest the mark (both exposures revealed; missed snapshot says so); 2:50 orders lock — `duelTrade` refuses server-side, UI disables exposure buttons and says why; settlement price = average of real Coinbase ticks sampled over the final 10 seconds (room polls 1s in the final stretch, ticks sample ~1/sec), stored on the duel row with its tick count (`settlement_price`/`settlement_tick_count`, migration 0021). Feed stall in the window (too few ticks / long gap / nothing near the bell, assessed in `duelLogic.assessSettlementWindow` after a 15s grace) voids + refunds both sides with reason `void_feed_stall` and a plain explanation — never settles on a stale price.
- Laps + market moments: leader at each 30s mark takes a lap dot by their avatar (6 total, read off the tick record; dead-even/no-tick marks award none); laps break score ties only in `settleDecision`, never override score. Market-moment banner (crossing opening price / new duel high / new duel low) from real ticks, max one per 10s, pointer-events off.
- Turning-point replay (result card): result + margin 2s → ~4s redraw with both sides' trade markers → freeze at the last lead change (shared `lastLeadChange` rule) with a plain fact caption naming the nearest real trade, plus ONE true fact about the player's duel computed from their trades/ticks (cash-through-the-rise, best trade vs the bell, or time over 50% exposed). Tap to skip; Run it back always below; reduced-motion and reopened old results show the static frozen frame + captions with a Replay button.
- Bot third move moved 150s → 140s so its 20s reveal and the 2:30 snapshot both land before the 2:50 lock instead of stacking on one second.
- No new external source: prices remain the free Coinbase public API. Production game data untouched; verification in sandbox copies only.

## Edit 2026-12-12 — Duel rebuild Stage 3 (rivals, stakes, the coin)
- Source: Kass ordered Claude's duel-fun plan built in full ("Do it all in whatever order you think and do what's best for the game!!"); plan at `~/workspace/goals/project-g-board/hidden_files/claude-duels-critique-2026-12-12.md`, coin/tier design from `claude-design-critique-2026-12-12.md`. Stages 1-2 shipped first; this is the last duel stage.
- Bot habits: existing named rivals keep identity/history and map to four published rule-based styles that actually drive sealed picks + in-sprint targets (Nova/PixelPete Breakout Chaser, BearTrap/KasKing Dip Buyer, HodlQueen Holder, SteadyEddie Closer with late move offsets). Bots stay labeled BOT/bot rival.
- Bankroll: each bot can lose at most 500 coins net to the player per Detroit day, derived from the completed-duel record (pure math in `server/src/duelLogic.ts`), server-enforced at creation (resting/insufficient-bank refusals name the bank); emptying it stamps bank_broken + Bank Breaker title/badge and the bot rests till tomorrow. Bank bars on Featured Rooms, room-sheet rival picker, scouting report.
- Pot + bounties: VS intro coins fly from both sides into the pot (2x wager), pinned in the live room all duel. A 3+ win streak (player overall, bot vs this player) carries a bounty worth 20% of the wager, separate from the pot, paid once per pair per Detroit day, ledger-recorded (bounty_win/bounty_refund/bounty_lost); a player-carried bounty escrows with the wager and refunds on win/void/cancel.
- Quarter rule + Comeback room: stake <= 25% of free wallet (50 needs 200, 100 needs 400, 250 needs 1,000), server-enforced on create/rematch with plain refusals; locked rooms/chips/sheets show the requirement. Under 200 free coins: free Comeback duel vs a bot, win pays 25, max 4 paid wins per Detroit day (creation + settlement checks), counts for XP/quests, never MMR (stated in the room); bot bank still applies.
- Rivalry ladder + titles: Rival at 3 meetings, Nemesis when the bot leads by 2 (red ring/chip; beating them stamps +25 XP bonus = double duel-win XP, exactly once), Solved when the player leads by 3 (standing title on the player card). Facts-only memory lines from the real record; no bot dialogue. Titles Revenge / Comeback (trailing at the 2:30 snapshot) / Bank Breaker stamped at settlement, shown on player card + trophy shelf with locked explanations.
- One coin + tiers: single Coin asset (face #ffc93c, rim #e0a800, highlight #fff3c4) everywhere money shows; Practice 50 / Mid 100 / High Roller 250 carry 1/2/3 coin stacks with bronze/silver/gold trim; join sheet + creator show "Win +X coins · Lose −X coins" (plus bounty escrow/payout) before committing. Gold reserved for pot/winnings/rank.
- Migration 0022 adds kind/bounty/xp_bonus/earned_titles/bank_broken to duels. No new external source: prices remain the free Coinbase public API. Production game data untouched; money paths proven in sandbox + pure-logic fixtures.

## Edit 2026-12-12 — App-feel Stage 3 (rendered objects + one moment per tab)
- Source: Kass approved the full duel-clarity + app-feel plan (`~/workspace/goals/project-g-board/hidden_files/claude-duel-clarity-critique-2026-12-12.md`); Stage 1 (duel clarity) and Stage 2 (depth/motion/type) shipped first. This is Stage 3 of 3: A2 rendered 3D objects + A5 one "this is real" moment per tab. No new external source; prices remain the free Coinbase public API. Production record untouched; money paths verified in sandbox only.
- A2 object set (`client/src/objects.tsx`, layered SVG, one top-left light, ~20° camera, contact shadows, no blur layers): Coin3D replaces the flat coin everywhere money shows (wallet pill, bankroll stack, pots, shop, flights); CoinStack3D stake stacks (Practice 2 discs bronze trim / Mid 4 silver / High Roller 6 gold); Crown3D (duel leader, podium champion); Trophy3D gold earned / slate locked (shelf, sheet, season stats, quest sheet); Lock3D steel padlock for every locked state. Coin flights spin 12 frames (stepped rotateY). Avatars break their frame by 12px over a 56×10 soft shadow on the Profile player card, podium champion, and player-card sheet.
- A5 moments: Battle arena entry (avatars land on a lit floor ellipse with contact shadows, coins spin into the pot stack; secret-pick cards/timing unchanged); Home coin-drop only on a real wallet-balance rise vs the device-stored last-seen balance (`ptl:last-seen-balance`, seeded silently on first visit, marker moves at load so in-session gains never relabel; a fall states "−N since your last visit" with no drop; unchanged shows nothing); League row lift/slide only on a real rank change vs `ptl:last-seen-rank` (same seeding discipline, "▲/▼ from #N" pill); Profile drag-tilt ≤8° + tap flip to a stats back (same record re-presented, full-card sheet one tap from the back, springs flat on release); Trade order chip flies ticket→chart on a real fill only, AVG entry line (new: position average entry drawn on the chart, edge-pinned with an arrow tag when far off-scale) draws in, position card rises.
- Reduced motion: fades only — no tilt/spin/flight/drop/slide; delta and rank facts still stated as text/pill. Transforms/opacity only; no new blur layers beyond Stage 2's budget. No schema/server changes.

## 2026-12-13 full audit + fix-on-sight (owner bug report)

- Root cause of "pop-ups won't scroll / stops at 2": the Muse shell
  viewport runs under its own header + bottom tab bar. The SDK root
  pads the scrolling page via `--header-height` / `--bottom-padding`,
  but `position: fixed`/sticky surfaces ignore root padding — sheet
  bottoms, the game tab bar, and the toast rendered under the shell
  bar, and the sticky app bar stuck under the shell header (clipped
  identity row). Fix: host-inset utilities in theme.css
  (.sheet-panel/.app-bar-sticky/.tab-bar-host/.toast-host/
  .fullscreen-host/.tour-host) consuming those vars + safe-area.
  Verified by temporarily simulating --header-height:110px /
  --bottom-padding:92px in the running game (help sheet item 3,
  sticky header, tab icons all clear), then reverting the simulation.
- Comeback "0-coin pot": settlement now stamps actual coins credited
  in duels.payout_coins (migration 0024); all result/payout copy
  derives from it via duelPayoutCoins/duelWinPhrase/duelLossPhrase
  with a legacy fallback (comeback win = 25). Profile/League
  "total won" sums actual payouts.
- Also fixed in the same pass: animated-number clock (bankroll hero
  pinned at 0), sheet focus-on-open (keyboard scroll was dead),
  Setup level numbers wrapping mid-digit, room-sheet stakes ladder
  clipping the THIS ROOM pill, grammar plurals (1 day, 1 loss,
  "How your score is built").

## Edit 2026-12-12 — Nightly upgrade 1/3: League Power Rankings
- Source: nightly research pick #1 (2026-12-12) via the g-board-nightly-upgrades schedule. One "Power Rankings" doorway row on the League tab (between Standings and Activity) opens a sheet ranking every league player by current strength from finished duels only.
- Server: new read-only `getPowerRankings` action derives everything from the full stored duel record (same record standings/scouting read): GP, W–L, win %, average duel score (final score stamped on each finished duel), last-5 form (oldest→newest), net coins per duel (pots + bounties + Comeback payouts won from / lost to the other side; returned own escrow excluded; legacy rows without payout_coins use the same arithmetic from duel terms). Bots never play each other: a bot row is only its finished duels against the player; the player's row is all finished duels, including any vs a non-league opponent (named in the sheet, no row created).
- Formula (printed in the sheet): only 3+ finished duels rank; among ranked, category points by league rank in average score / win % / last-5 form (best gets N, next N−1…; ties share the better rank's points; no stored score ranks last in that category), summed; total tie breaks on average score, win %, name. Movement = standings rank − power rank. Under 3 finished duels = Provisional divider with real numbers, no rank. Void and live/open duels excluded and counted as excluded in the sheet footer.
- Row taps open the existing Rival Scouting sheet (bots) or player card (own row). Opening moves no coins and starts no duel; no schema change, no new external source. Production record untouched; verification in sandbox copies only.

## Edit 2026-12-13 — Massive Upgrade Phase 1: bot wallets + title ledger
- Source: Kass ordered the massive upgrade started ("Go ahead and build everything you need to and make this game the best it can be! Start the massive upgrade"). Design source of truth: `~/workspace/goals/project-g-board/hidden_files/mockups-v1/muse-v1-mockups.html` (FINAL v1) + FINAL v1 merge record in `claude-premium-deepdive-critique-2026-12-12.md`. Phase 1 of 5 only: server foundation + minimal honest readouts; objects/tabs (2), tab surfaces (3), ceremonies (4), loading screen (5) NOT built here. Tonight's queued midnight 3 (ATR Risk Planner, Shareable Result Card, Cosmetic Collection Sets) untouched.
- Bot wallets (migration 0025: bot_wallets + bot_wallet_txns): six rivals seeded ONCE idempotently on first read at HodlQueen 2,500 / Nova 1,800 / BearTrap 1,200 / SteadyEddie 800 / KasKing 1,000 / PixelPete 650. Duel escrow (wager + a bot-carried bounty) debits the bot's real stack at accept; settlement credits back exactly once under duels.bot_stack_settled (bot win: escrow + player wager + player bounty; player win: escrow/bounty stay with player; void/cancel: escrow released). No top-ups in a season. Creation/start/rematch refuse honestly when the stack cannot cover the stake; rooms/rival pickers show the stack and disable short-stack rivals. 500/day bot bank cap unchanged. House coins documented in code: Comeback +25 and quest/pick/quiz/starter rewards are league-house money, never debited from a bot stack.
- Champion Belt (title_state + title_history): Nova opens House Champion, 0 defenses, BOT-tagged. Shot = 3 straight WAGERED-duel wins vs 2+ different rivals (Comeback/title games never count, voids don't break it) OR #1 Power Ranking (existing formula); progress derives from the duel record after a shot epoch (losing/winning a title fight moves the epoch = streak reset). Title fight = free best-of-3 vs holder via createTitleFight + run-it-back (kind "title", wager 0, no escrow, caps exempt so a series always finishes; decided series cannot run back). Win transfers belt, defenses reset 0, permanent history (dates/opponent/series score). Player-held: defense due +3 days, 7 more days to play or belt returns to house (Nova) with permanent history (lazy expiry on title reads/creation, never while a defense series is live); challenger = best bot not yet beaten for the title, then Power Ranking/MMR order. Bot-held belt has no defense clock (bots don't play each other).
- Richest Crown: HodlQueen opens at 2,500. Value = free coins + open BTC at cost (never live-marked). Checked ONLY on duel settle (completed) or sale close (market/limit/bracket/manual sell); ties stay, strictly greater takes it; transfers permanent with amounts. Player stack + exact coins-to-crown + check-pending exposed. Pure decision rules in duelLogic (crownTransfer, shotStreak) fixture-proven at boundaries (2,500 tie stays, 2,501 takes it).
- Client (minimal, no tab redesign): gold TitlesStrip on Battle (holders + BOT tags, defenses, shot progress/earned, defense due/challenger, crown stack + chase, Challenge/Defend button when earned/holding) and League (readout); standings rows show real coin stacks + 👑/🏆 holder marks + BOT tags; Featured Rooms + room-sheet rival picker show stacks and can't-cover states. getState gains titles{} + rival stack/seeded_stack + duel title_kind.
- Production record: seeding is idempotent and touches only the new bot/title tables; Kass's wallet/position/MMR/history untouched (his real record already earns the shot: 3 straight standard wins vs 3 rivals + #1 power at seed time). All money/title paths verified in sandbox only (escrow 650→630, void release, settle win 630→670 exact, title series 2–0 belt transfer + defense due/challenger/history, crown check on settle + sale close). No new external source; Coinbase prices unchanged. Nothing deployed.

## Edit 2026-12-13 — Massive Upgrade Phase 3: Home / Battle / League / Profile surfaces
- Source: same Kass order; FINAL v1 mockups Boards 2/3/7/8 + FINAL merge record. Phases 4 (ceremonies) and 5 (loading screen) NOT built here; title-fight entry uses the existing createTitleFight flow. Tonight's queued midnight 3 untouched.
- Home (Board 2): stack hero + 24H coin curve (existing), Champion Belt strip (belt 80, holder + BOT, defenses, shot pips 0/3–3/3 + plain-words next step or defense due/challenger; tap → Battle), Richest Crown strip (crown 72, holder + BOT, holder stack, "N+1 takes it", chase meter with exact player stack + coins-to-crown; tap → League), Daily Pick + quest rows (existing states), Find a duel CTA (replaces hero Enter/Trade buttons — one duel doorway), Pattern Hunter / Setup of the Day / Featured Rooms / Activity rows unchanged and reachable. Streak flame stays in the app bar.
- Battle (Board 3): violet arena title-path hero (champion avatar gold ring, holder + BOT + style, defenses, pips + "win N more in a row, against 2+ rivals" / earned lime "Fight for the belt" / defense-due challenger + dates), run-it-back card only while a best-of-3 series is live (undecided, no game open), duel rooms Practice 50/Mid 100/High Roller 250 with coin-stack objects, suggested rival + BOT (smallest real stack that covers the stake, from duel_meta; Enter prefills creator rival+wager), quarter-rule locks stated plainly, no-rival-can-cover state honest + Enter disabled, Comeback room when eligible (existing). Scouting / My Duels / rules sheet unchanged.
- League (Board 7): Richest Crown showcase top (crown 96, holder avatar gold ring + BOT, exact stack, "biggest real stack · N+1 takes it" + chase; tap → scouting/player card), Champion Belt strip (belt 64, holder + BOT, defenses, shot progress; tap → Battle), standings re-sorted by REAL coin stack (player + six bots, belt/crown object marks, own row lime, rank-slide marker re-seeded under a new key so MMR rank never reads as a move; MMR/W–L second on the row). MMR podium removed (showcase is the podium now); head-to-head compare, Power Rankings, Activity, trophy shelf stay reachable. Power Rankings movement now compares against stack standings (server stackRanks; getPowerRankings passes real stacks). No invented bot-vs-bot history.
- Profile (Board 8): fighter card (avatar, handle, home market, level, Contender/Champion/Crown-holder chip as real state, stack + shot pills; champion state belt hero 120 + defenses, crown-holder crown 96), record/defenses/best-streak trio from real record (best_win_streak added to duel_meta, derived server-side from the full record; win rate/total won stay on the flip back), Titles section (both holders + BOT, exact distance/shot; rows → Battle/League), earned/locked hex badges on the card (existing), Locker & frames row labeled cosmetics-only-never-stats (renamed Customize doorway). Levels, cosmetics shop, journal/wallet history, settings reachable; drag-tilt/tap-flip preserved.
- Verification (sandbox, 390px probe, clicked through): Home strips (shot earned 3/3, chase 1,313 of 2,501 = 1,188 exact), belt strip → Battle hero earned state + run-it-back live card, High Roller room rival/lock copy, Comeback eligible, League showcase/standings order 2,500/1,800/1,313/1,200/1,000/800/650 exact, standings row → scouting, belt strip → Battle, Profile contender card (5–1, defenses —, best streak 4), Titles rows, locker → cosmetics sheet. Zero console errors, zero phone overflow. GAPS (not staged — sandbox actions cannot reach them without playing real duels or owner wallet adjustment, which is owner-gated): locked-shot button state, champion/defense-due hero + belt-hero card, crown-holder showcase/chip. Those render from the same server state fields verified in the bot-held/earned states. Production data untouched apart from lazy bot/title seeding; nothing deployed.

## Massive Upgrade Phase 4 — title-fight flow + ceremonies (2026-12-13)

Design sources: mockups-v1 Boards 4–5 + motion notes and the FINAL v1 merge
record in claude-premium-deepdive-critique-2026-12-12.md. No new external
source; prices remain live Coinbase only. No schema change/migration.

- Server: getState.titles.history now carries from_kind/to_kind (limit 50);
  trophy/crown emoji removed from all server title copy; createTitleFight
  refuses a fresh game 1 over an undecided series (returns last duelId);
  defense expiry never fires mid-series.
- Client: ceremonies derive from permanent title_history rows (opening and
  bot-to-bot rows never ceremonial), queue behind live duels/sheets/off-tab,
  belt on Battle, crown on League/Battle, exactly-once via localStorage
  marker seeded at first sight so pre-Phase-4 events never replay. Variants:
  NEW CHAMPION (belt 140, 120px rise 450ms cubic-bezier(.32,.72,0,1), sheen,
  name scale, buttons 1.8s, real XP/defenses chips, first-defense card,
  Defend/Share/Done), STILL CHAMPION (defense count roll), belt lost /
  shot lost / belt returned (900ms respectful fade), crown won/lost
  (crown 130, 32px spring stiffness 300 damping 22). Tap skips; reduced
  motion = fades. Share uses navigator.share/clipboard only (no result card).
- Live title duel dressing around shipped controls: gold TITLE FIGHT pill
  (game N of 3, Decider at 1–1), dark outlined name pills (rival two-line
  name · BOT / style; Champion · defending vs Challenger on defense),
  honest "Free title fight — no wager, no pot. The belt is the prize." on
  focus, result, VS intro, duel list, scoreboard aria. Run-it-back enters
  the next game; decided series shows no rematch.
- Profile Titles gains Title history sheet: permanent belt/crown rows
  newest first (date Detroit, opponent + BOT, score/amounts, detail),
  honest opening-record state before any event.

Sandbox verification at 390px (audit 2026-12-13T22-22-22Z, pass, 0 console
errors, 0 overflow/clipping): three full title series on live Coinbase
prices — shot lost 1–2 with Decider (respectful ceremony, Back to Battle),
reload with no replay, Profile history row exact, NEW CHAMPION 2–0
(+50 XP, 0 defenses, first defense due Dec 16 vs Nova BOT, Share copied,
Defend the belt started the defense), defense lost 0–2 (belt changes
hands ceremony). Wallet stayed 115 coins through every series (free, no
escrow). Production untouched; Kass's earned shot remains his.

Named gaps (not observed): STILL CHAMPION, crown won/lost, and
belt-returned ceremonies (sandbox stack 1,313 vs HodlQueen 2,500 cannot
honestly cross; defense was lost), reduced-motion fade path (probe cannot
emulate), tap-to-skip mid-choreography. Logic proof: server crown check +
history row shape, client ceremonyKindOf derivation, overlay render/actions,
audit content/security review.

## Massive Upgrade Phase 5 — loading screen (2026-12-13)

Final v1 Board 1 built: gold-arena splash on every game open
(radial gold top / violet bottom / #050507), HOUSE CHAMPION pill
(CHAMPION when the player holds the belt), the REAL belt holder
from getState.titles (avatar in gold ring, name + BOT tag, style,
defenses — empty gold ring + reserved lines until title state
lands, never an invented holder), Belt3D full-width hero, stacked
PAPER/TRADING(lime)/LEAGUE wordmark, "Earned. Never bought.",
lime bar tied to getState load/completion + "Loading arena…".
Dismisses when state lands past a 1.8s readable minimum; tap
skips once ready; load error drops to the existing Retry screen.
Game mounts underneath (tab/scroll restore untouched), splash
precedes first-run onboarding without replacing it. Reduced
motion: static frame, no fade/rise, bar fill jumps. No server,
schema, or data change; production untouched.

Sandbox verification at 390px: splash frame observed held in
sandbox (minimum temporarily extended for capture, reverted to
1.8s before submit) — Nova BOT, Breakout Chaser, 0 defenses,
belt hero, wordmark, tagline, full bar, no clipping/overflow,
0 console errors; tap-skip landed on Home; shipped-timing
reloads auto-dismissed into the game. Named gaps: player-as-
champion variant (sandbox belt sits with Nova; winning it back
is a live title series), reduced-motion frame (probe cannot
emulate), first-run onboarding behind splash (sandbox profile
already onboarded), pre-load placeholder frame (state lands
before capture).

## Nightly upgrade 2026-12-13 research #2 — Shareable Result Card (built 2026-12-14)

Client-only; no server, schema, or data change and no external source.
A "Share result" button on a finished duel (Battle result card incl.
full-screen, My-duels cards, duel detail sheet), on a settled Daily
Pick (settled-today card + settled history rows), and on real
title-history rows (never the opening seed rows) opens one result
card in a bottom sheet: avatar in equipped ring, equipped card frame
on the card edge, handle in equipped nameplate style, result in big
type (VICTORY/DEFEAT/VOID, CALLED IT/MISSED, NEW/STILL CHAMPION,
BELT LOST/STAYS, RICHEST CROWN/CROWN MOVES), rival labeled BOT,
score/points, pot/payout or pick prices, series, date — every figure
read off the stored duel/pick/title-ledger row already in client
state. Under the card: a one/two-line copy-text version (handle,
result, score, pot/pick, date, "Earned. Never bought.") copied via
clipboard (textarea fallback), plus the device share sheet where
navigator.share exists. The game posts nothing; no feed, no follower
counts, no coins move; loss cards share the same clean layout.
Title-fight duel results decided at series level headline the belt
outcome; the ceremony overlay keeps its existing share line.

Verification (390px probe, sandbox copy): Battle latest result Share
→ VICTORY +25 coins vs HodlQueen (BOT), score 70.8–67.4, series 1–0,
Dec 12, 2026; Copy text → "Copied ✓" (clipboard works in probe;
navigator.share absent in the Library-shell probe, so no device
Share button rendered — that path shows only where the device offers
it). My-duels loss card → DEFEAT, nothing lost, 52.7–54.1, series
1–1, Dec 12. Daily Pick history Share → CALLED IT +10, UP,
$47,552.13 → $48,089.01 (+1.13%), Dec 12 (pick settled in the
sandbox copy only; durable/production rows unchanged — duels 7,
wallet_txns 24, title_history 0 — so production settlement remains
Kass's own open). Title variant sandbox-staged by playing the real
title series vs Nova (BOT): game 1 VICTORY +8.4–+7.2 card, Decider
NEW CHAMPION card (series 2–1, Dec 14), and the Profile title-history
row card (NEW CHAMPION, Nova BOT, 2–1) — all sandbox only, no fake
production title result. Crown card not observed: sandbox stack
1,303 cannot honestly cross HodlQueen's 2,500 and adjustWallet is
owner-only; same builder/sheet as the belt card. Wallet pill stayed
105 through every share tap; zero console errors; no overflow.

## Nightly upgrade 2026-12-13 research #3 — Cosmetic Collection Sets (built 2026-12-14)

Inside the existing Profile Customize sheet only (zero new Profile
blocks): a "Collection sets" section above the shop sections groups
the shop + Trader Level cosmetics into three named sets, each one
ring + one frame + one nameplate — Lime Surge (Teal ring, Lime Surge
frame, Lime Glow nameplate; bonus +25), Violet Aura (Frost ring,
Violet Aura frame, Violet nameplate; +30), Champion Gold (Crimson
ring, Champion Gold frame, Gold nameplate; +50). Every piece is in
COSMETIC_CATALOG (buyable today) and on the level ladder (granted
free), so every set is completable; the Ember ring stays standalone
as the shop's coin-only top ring, labeled as such in the sheet. Each
set card shows pieces filled when owned ("Yours", with level-reward
source where granted) and "Still to find" with shop price + free
level source when missing, a progress count ("1 of 3") and segment
bar, and the fixed bonus stated up front. Completing a set never
auto-pays: the bonus is claimable by the player's own tap
(claimCosmeticSet), paid once through the wallet ledger (type
"cosmetic_set_bonus") in one batch with the cosmetic_set_claims row,
whose unique set_id index makes a second payment impossible at the
storage layer; partial sets and re-claims refuse and pay nothing.
Set state is read by no duel/trade/scoring path (grep-verified:
catalog, loadState claimed list, claim action, sheet only); the
bonus is the only coin movement. Migration 0026 adds
cosmetic_set_claims; getState profile gains claimed_cosmetic_sets.

Production state at build: Kass owns 2 cosmetics (Teal ring L2,
Violet nameplate L3), so Lime Surge 1/3, Violet Aura 1/3, Champion
Gold 0/3 — no complete set, nothing claimable, nothing auto-paid
(durable cosmetic_set_claims 0, cosmetic_purchases 2).

Verification (390px probe, sandbox copy): Profile → Locker & frames
→ Customize; hand-checked all three sets against catalog/ladder
(prices 40/75, 60/60, 75/100/50; grant levels 2/4/9, 5/7/3, 8/10/6;
progress 1/3, 1/3, 0/3; bonuses +25/+30/+50). Bought Lime Surge frame
(-40, 115→75) and Lime Glow nameplate (-75, →0) by taps; set showed
3 of 3 with claim button and no auto-pay; tapped claim → completion
moment in sheet ("Set complete — Lime Surge! +25 coins…"), wallet
25, toast "paid once, through your ledger. Wallet: 25 coins."
Close/reopen and full reload both showed "Bonus claimed — +25
coins, paid once" at wallet 25 with no claim button. Profile ledger
showed exactly one "Collection set complete — Lime Surge +25" row.
Equip per piece still works (Violet nameplate → Lime Glow nameplate
re-equipped by taps). Server-side in the action sandbox: partial
claim refused ("still to find… Partial sets pay nothing"), complete
claim paid +25 (wallet 30), immediate re-claim refused ("already
claimed — it pays once, ever. Nothing was paid again"). Zero console
errors, no overflow/clipping at 390px. All purchases/claims were
sandbox-only; durable/production record untouched. Note: sandbox
copies settled the Dec 12 Daily Pick on open (+10 rows in the probe
ledger, wallet 115 vs durable 95 free) — pre-existing sandbox
behavior, not this upgrade; durable rows unchanged.

## Nightly upgrade 2026-12-14 research #1 — Free Season Track (built 2026-12-15)

Season 1 is a 14-Detroit-day FREE-ONLY reward track (no premium/pay
track ever): Home row ("Season 1 · free track", points, Day N/14,
days left, progress bar, claimable pill) → season sheet; Profile
flair row under the player card. Season 1 anchors on the first
Detroit day the track is live in the player's game (first
getSeasonState read creates the seasons row; sheet states the start
date and that only in-window actions earn). Points derive server-side
from the real record inside the window only, exact table printed in
the sheet with the player's counts: finished duel 10, quest claimed
5, Daily Pick settled 10, Pattern Hunter round answered 5, BTC sale
5. Day attribution uses each record's own Detroit day (quest_date /
pick day_key / quiz day_key), so a pre-season pick settled lazily
after the season starts earns nothing. 10 milestones (25/50/100/150/
200/275/350/450/550/700 pts): coin prizes 10/15/25/30/—/40/50/75/
100/150 house-paid through the wallet ledger (type "season_reward")
on the player's claim tap only (no auto-pay), exactly once via
season_claims unique (season_id, milestone_id) in the same batch;
200 pts is the "Season N Veteran" flair (Profile row + a
title_history "season" row, share card included), 700 also writes a
track-completed title-history row. Milestone rows expand to what
earned the points (recent earning events) + Claim; locked Claim taps
surface the server refusal with points-to-go. Sheet carries a
progress ring (pts/700), next-milestone line, and days-left
countdown from real Detroit dates. Season end: first read past the
end day stamps final_points + a final-standings snapshot (points,
milestones/coins claimed, league stacks) on the season row, starts
the next season clean that day, past seasons stay viewable via chips
with earned milestones still claimable. Migration 0027 adds seasons
+ season_claims. Actions: getSeasonState, claimSeasonMilestone.

Verification (390px probe, sandbox copy; production untouched —
durable seasons 0 / season_claims 0, wallet 95): Home row read
"0 pts · Day 1/14 · 14 days left" (pre-season record counted zero);
sheet Dec 15–28, ring 0/700, exact points table all ×0, milestones
locked with distances; locked First-steps Claim refused in-sheet
("needs 25… you have 0… Nothing was paid"), wallet unchanged.
Earned 25 pts for real in the sandbox: Pattern Hunter 3 rounds
answered (1 correct, +5 coins) = 15 pts + free Comeback duel vs
HodlQueen finished/won (−7.7 vs −14.7, +25 coins) = 10 pts; quests
2 done but unclaimed counted 0, Dec 12 pick counted 0. Sheet
breakdown hand-matched (duel ×1=10, pattern ×3=15, total 25) and
the expanded milestone listed the 4 earning events. Claimed First
steps: wallet 145→155, Claimed pill, exactly one ledger row
"Season 1 milestone — First steps (25 pts) +10 Dec 15"; locked
Finding-rhythm Claim refused in-sheet with reason, wallet stayed
155; close/reopen and full reload kept Claimed at 155 (no re-pay).
Profile flair row rendered locked state ("25 of 200 pts toward
Season 1 Veteran flair"). Zero console errors, zero overflow at
390px. NOT observed (gaps): earned flair on Profile / season
title-history row (200 pts not honestly stageable in one sandbox
session), season-end rollover + final-standings snapshot +
past-season view (needs a season to actually end; code path mirrors
the verified claim/derivation paths but was not seen on screen).

Gap attempts this build: gap 15 CLOSED — Read My Chart sheet
scrolled in-game: Stoch(12,5) %K 8.1 row, Bearish Engulfing pattern
card, "Tally −4 → SELL read", honesty block, all unclipped at 390px.
Gap 16 CLOSED — Setup of the Day (stop $44,324.31 stated) copied to
chart, Trade chart switched to 7D: red stop line + "STP 44,324"
gutter tag drawn at the stated stop (ENT/TGT tags also shown).
Gap 20 NOT closed — sandbox record has 4 closed trades; Journal
showed the unlocked scorecard (−1.56 coins, 0W–4L); under-3 locked
frame still needs a fresh record. Gap 25 PARTIAL — ranked ▼ pill
now observed (HodlQueen #2 ▼1 vs standings #1; Kass #1 ▲2, 6 pts =
2+2+2, HodlQueen 3 = 1+1+1) but still only 2 ranked players, so
the >2 ranked formula remains unobserved. Gap 26 NOT closed —
streak calendar Dec 2026 shows played Dec 12/15, missed 13/14,
"Weekly freeze ready", no frozen cell exists (streak_saves 0).

## Nightly upgrade 2026-12-14 research #2 — Chart Bar Replay Trainer (built 2026-12-15)

Trade-tab doorway row ("Bar Replay Trainer", +10 XP / Practice pill)
under the unchanged Trade chart → trainer sheet. Server picks a
random past window of REAL Coinbase BTC/USD hourly candles (24
history shown + 12 replay steps, contiguous, ending ≥48h before
now), stores the full window in replay_sessions (migration 0028),
and sends only revealed candles with timestamps stripped — future
candles and dates never reach the device until the end-screen
reveal (full Detroit date+year, cut/final prices, B/S markers,
calls list). Each step: Buy (all-in) / Sell (all-out) / Hold
executes at the last shown real close, Next candle reveals the
next real candle and marks the 1,000-coin PRACTICE stack at its
close. Practice stack lives only in the session row; no replay
path touches wallet/ledger/positions/trades. End screen grades
practice result vs buy-and-hold (same 1,000 from cut close to
final close, identical window). First completed replay per
Detroit day earns +10 Trader Level XP exactly once
(replay_credits unique day_key; XP derives from counting credit
rows, new "Bar Replay scored days" source); later replays are
labeled practice-only with no credit and never pay coins.
Actions: getReplayStatus, startReplay, stepReplay.

Verification (390px probe, sandbox copy; production untouched —
durable replay_sessions 0 / replay_credits 0): entry row +10 XP,
intro scored/practice labeling, start dealt 24 hidden-date
candles. Run 1 (final build): Buy at cut $69,295.67 → step 1
marked 1,002.22 at $69,449.46, Hold marked 1,001.16 at
$69,375.72, Sell there for 1,001.16, 9 Holds flat; end
1,001.16 vs buy-and-hold 1,004.40 (beat by 3.25), +10 XP,
reveal Mar 10, 2026 11:00 PM → Mar 12, 2026 10:00 AM Detroit.
Independent Coinbase fetch of that window matched every close,
mark, and the buy-and-hold figure exactly (an earlier run,
Aug 12–13 2024, likewise matched to the cent). Replay again:
labeled Practice-only · no credit (entry row flipped too),
completed 12 Holds flat at 1,000.00 vs buy-and-hold 1,011.01,
end screen "no XP credit". Profile: 203 XP total (193 + 10
once), levels sheet "Bar Replay scored days +10 XP each · 1 on
your record · 10 XP". Wallet pill 115 before and after both
runs, trade history unchanged, latest ledger row still the
pre-existing Dec 12 Daily Pick settlement — no replay ledger
row. Zero console errors, zero overflow/clipping at 390px.

## Order Book Depth — "Buyers vs Sellers" (nightly upgrade 3, 2026-12-15)

- Source: Coinbase Exchange public level-2 book, `GET https://api.exchange.coinbase.com/products/BTC-USD/book?level=2` (free, no key; verified live at build time — HTTP 200, bids/asks as [price, size, num-orders] string tuples plus sequence).
- Server action `getOrderBook` aggregates into 10 price buckets per side (width ≈0.05% of mid snapped to a clean dollar step), returns best bid/ask, spread $/%, bucket BTC/USD totals, level counts, biggest-wall flag per side, lean (bids/asks/even at a 10% band), sequence, and snapshot timestamp. Read-only: nothing stored, no coins/orders moved.
- Client sheet is snapshot-only (loads on open + Refresh tap, shows snapshot age, stale banner on failed refresh, honest unavailable state on failed first load — never invented levels).

## Weekend Tournament Gauntlet (2026-12-16 nightly upgrade 1 of 3)

- Window: Fri 12:00 AM – Sun 11:59 PM America/Detroit (closes Monday
  00:00 Detroit), one entry per weekend, weekend key = Friday Detroit
  date. Before Friday the bracket sheet shows a real server-anchored
  countdown to Friday plus last weekend's result if one exists.
- Bracket: 8 slots, only the player's path is real — quarterfinal →
  semifinal → final Sprint duels (existing duel room, sealed pick,
  live Coinbase BTC/USD). Seeds snapshot at entry from Power Rankings
  order (ranked first, then provisional): weakest bot seed in the
  quarterfinal, third-strongest bot in the semifinal, top bot seed in
  the final. The other three seeded bots plus an open seed-#8 slot show
  as "awaiting"; no bot-vs-bot scores or results are ever invented.
- Money: fixed 25-coin stake per round, escrowed only when the round
  starts (entry moves no coins). Quarter rule still applies (25 needs
  100 free); insufficient-free and quarter-rule entries/rounds are
  refused with the reason and take no entry. Win takes the normal
  50-coin pot from the bot's real finite stack. Winning the final
  before Sunday midnight pays a one-time +50 house champion bonus
  through the wallet ledger (`gauntlet_bonus`) plus a dated Gauntlet
  Champion trophy (sheet + trophy shelf). Loss ends the run, stake
  lost as in any duel. Void refunds and the round can replay in the
  same weekend. Unfinished runs expire at Sunday midnight; a duel
  still live then settles for its pot only, no bonus/trophy (final
  bell must beat midnight).
- Storage: migration 0029 adds `gauntlet_entries` (unique weekend_key,
  seed snapshot JSON, per-round duel links, status, bonus stamp) and
  `gauntlet_bonus_claims` (unique weekend_key) — the claim row makes
  the +50 exactly-once inside one DB batch with the wallet credit and
  ledger row. Duel kind `gauntlet`: wagered Sprint, no series, no
  bounty, no rematch, counts toward the title-shot streak.
- Actions: `getGauntletState`, `enterGauntlet`, `playGauntletRound`
  (re-entering a live round returns the same duel, never re-escrows).
  Settlement hook reconciles the bracket inside `autoCompleteDuel`.
- Surfaces: Battle tab doorway row → bracket sheet; one-line League
  strip above Power Rankings; Gauntlet Champion row in the trophy
  shelf; gauntlet labels in the duel room, VS intro, result screen
  ("Back to the bracket", no rematch), duel lists, How Duels Work.
- Verification (sandbox only, 390px probe, 2026-12-16): shipped-clock
  Wednesday state showed the countdown to Fri Dec 18 with projected
  seeds (Commissioner #1, PixelPete #7 QF, BearTrap #4 SF, HodlQueen
  #2 final, Nova/KasKing/SteadyEddie + open slot awaiting, BOT labels,
  no invented scores). With a temporary simulated gauntlet clock
  (reverted before ship) three simulated weekends were played:
  insufficient-coins (24 free) and quarter-rule (95 free) entry
  refusals observed inline; entry locked seeds and moved no coins;
  quarterfinal escrowed exactly 25 once (wallet 115→90, bot stack
  650→625); all three quarterfinals were lost at live prices, each
  ending the run with the stake lost, no bonus, and the bracket
  showing where it ended. League strip and locked trophy observed;
  VS intro showed the teal cosmetics ring (gap 5). NOT observed
  (open gaps): semifinal/final advance, champion bonus + dated
  trophy + no-repay on reopen, Sunday-midnight expiry, last-weekend
  result card, void replay, second-entry server message, and gap 4
  reduced-motion VS skip (probe has no reduced-motion emulation).
- Production untouched: The Commissioner/Detroit, wallet 95, ledger
  24 rows, 7 duels, 6 trades, BTC qty 0.01853361 before and after;
  durable gauntlet tables empty. All play was sandbox-only.

## Visible-Range Volume Profile (nightly upgrade 2026-12-16, pick #2)
- Source: real Coinbase BTC/USD hourly candles via the existing
  `getBtcCandles` action (free public API, no new source). Client-side
  derivation only; nothing stored, no order placed, no schema change.
- Doorway: third violet pill inside Read My Chart (chip row already
  wraps at 390px), one entry point.
- Window follows chart range: 24H = last 24 closed hourly candles,
  7D = 168, 1M = 720 (still-forming hour excluded, stated in sheet,
  so numbers are hand-checkable exactly). 24 equal buckets over the
  window low–high; each candle's whole volume allocated by typical
  price (high+low+close)/3, stated in sheet. POC = heaviest bucket
  (midpoint line), 70% Value Area grown to heavier neighbour,
  VAH/VAL = area edges. POC/VAH/VAL chart lines + gutter tags only
  while the sheet is open.

## Receipts Wall (nightly upgrade 2026-12-16, pick #3)
- Source: the stored game record only — no new external source, no
  schema change, nothing stored, no coins move. One "Receipts" row
  on Profile (between Title history and Locker & frames) opens a
  sheet of curated receipt cards; League entry skipped (Profile
  only, no new stacked block).
- Derivation: biggest duel win (biggest pot, then payout, then
  newest; pot + score + rival with BOT tag), best closed trade
  (FIFO Coach's Review walk, most coins booked, grade recomputed
  with the review's exact candle inputs), and title moments
  (belt/crown history rows the player was part of; opening house
  rows and season-flair rows excluded) derive client-side from
  getState. Longest Daily Pick streak (correct settled picks on
  consecutive Detroit days), best Pattern Hunter day (most correct,
  then coins, then newest; needs a correct round), and highest
  season milestone reached (points at/past threshold, claimed or
  claimable) come from the new read-only `getReceipts` action.
- Read-only guarantees: `getReceipts` reads already-settled pick
  rows only and never calls settleDueDailyPicks, and reads season
  rows as stored without ensureSeasons — opening Receipts settles
  nothing, creates no season, and writes nothing. A category with
  no real event returns null / renders no card (never zero-filled).
- Order stated in-sheet: prestige — title moments newest first,
  biggest duel win (biggest pot), best closed trade, longest Daily
  Pick streak, best Pattern Hunter day, highest season milestone
  reached. Taps open the existing Shareable Result Card surface
  (duel/title via their existing builders; pick streak / Pattern
  Hunter / season via the same card sheet) or Coach's Review for
  the trade.
- Verification (sandbox only, 390px probe, 2026-12-16): Profile →
  Receipts row → sheet showed exactly 3 cards, hand-checked against
  the record — Beat Nova (BOT), 800-coin pot, 95.0–65.0, Nov 17
  2026; best closed trade −0.13 coins booked, Coach grade C
  (47/100), −1.3%, sold Nov 17 2026 (all four closes booked
  negative; this is the best); Daily Pick streak 1, +10 coins,
  final call UP Dec 12 2026. Title moments (only the two opening
  house rows), Pattern Hunter (no correct day), and season
  milestone (Season 1 at 0 pts) were absent, not zero-filled.
  Duel receipt → Share result card matched (VICTORY, 800-coin pot,
  Nova · BOT, 95.0–65.0, Nov 17); trade receipt → Coach's Review
  matched (C, 47/100, −0.13 coins, −1.3%); pick receipt → CALLED
  IT card matched (+10, UP, Dec 12, BTC $47,552.13 → $48,089.01).
  Sheet fit whole at 390px (footer visible, scroll no-op), page
  locked behind, closed cleanly to the same Profile scroll, zero
  console errors, zero clipped text, zero horizontal overflow.
  NOT observed (open gaps): title-moment, Pattern Hunter, and
  season-milestone receipt cards and their tap-throughs — no such
  event exists on the record yet, so those frames are unobserved,
  not verified.
- Production untouched: The Commissioner/Detroit, wallet 95,
  ledger 24 rows, 7 duels, 6 trades, BTC qty 0.01853361,
  gauntlet_entries 0 before and after (audit durable-row counts +
  sandbox action reads). `getReceipts` on the sandbox copy returned
  all-null categories and moved nothing. NOTE: the probe sandbox
  copy showed wallet 115 with two identical "Daily pick settled
  +10" ledger rows — the audit's concurrent desktop+mobile loads
  raced the pre-existing lazy settlement in getDailyPick (pays
  before stamping settled_at, no conditional claim), settling the
  due Dec 12 pick twice in the sandbox only. Receipts taps moved
  no coins (115 before and after). The settlement race is a
  pre-existing money-path issue flagged for a separate fix, not
  changed in this upgrade.

## Auto Fibonacci Levels (Trade) — nightly upgrade 2 of 3, 2026-12-17

- Sky-blue MAIN-family chip `Fib·<lookback>` (default `Fib·168`, off):
  tap toggles the lines directly, gear opens the indicator settings
  sheet at the Fib section (Kass's 2026-12-11 chart rules). Settings
  `fibOn` / `fibLookback` (24–720, step 24) persist server-side in the
  existing indicator-settings JSON; old profiles load off/168.
- Math: highest high / lowest low of the last `lookback` CLOSED
  hourly Coinbase candles (rides the existing 800-candle hourly
  fetch; forming hour never anchors). Later extreme = swing end:
  levels 0 / 0.236 / 0.382 / 0.5 / 0.618 / 0.786 / 1 measure
  retracement from that end, so 0.618 is always the deep line.
  Lines join the chart scale while on; gutter widens for exact-cent
  ratio+price tags, de-collided against each other, the price tag,
  and the AVG tag. Nothing stored beyond settings; no order/coins.
- Settings sheet states swing high/low prices + Detroit dates,
  every level to the cent, between-levels line, and a direction-
  aware plain-words read ("…levels are watched prices, not
  promises"). Read My Chart cites the nearest Fib level (0 pts)
  only while the lines are on.
- Verification (sandbox only, 390px probe, 2026-12-17): Trade →
  Fib·168 chip on (no sheet): 7 sky lines, tags 1 48,862.05 /
  0.786 47,489.87 / 0.618 46,412.65 / 0.500 45,656.03 /
  0.382 44,899.40 / 0.236 43,963.24 / 0 42,450.00 — hand-recomputed
  exact to the cent from a direct Coinbase hourly fetch (168 closed
  candles, down-swing, high Dec 10 1:00 AM ET, low Dec 16 1:00 PM
  ET). Chip off restored the chart. Gear sheet showed anchors +
  dates + "Price $45,033.29 sits between the 0.382 level
  ($44,899.40) and the 0.500 level ($45,656.03)" and the
  holding-below-0.618 plain read. Lookback 168→144 moved the high
  anchor to $48,720.72 (Dec 13 12:00 AM ET) with all levels matching
  the 144 hand-recompute; Save + chip on + reload kept Fib·144 on;
  Read My Chart cited "Fib·144 nearest 0.382 at $44,845.42 — price
  0.4% above". Sheet scrolled inside with page locked, closed
  cleanly; zero console errors, zero clipped text, zero horizontal
  overflow. Sandbox settings restored to off/168 afterward.
  Production untouched: The Commissioner/Detroit, wallet 95,
  ledger 24 rows, position 0.01853361 BTC, 7 duels (audit durable
  counts + sandbox getState before/after). NOTE: probe copy pill
  showed 105 coins — the pre-existing lazy Daily Pick settlement
  in the sandbox copy only, same as prior nights; no Fib tap moved
  coins or orders.

## Today in the League — Morning Briefing (Home) — nightly upgrade 3 of 3, 2026-12-17

- ONE "Today in the League" row directly under the Home bankroll hero
  (named choice: Home already carries its doorway rows, so the briefing
  takes the top slot instead of lengthening the page; no per-card Home
  rows). Headline = nearest real deadline (belt defense due / Daily Pick
  noon lock or midnight settle / quest board end / gauntlet open-close /
  season end) + season day.
- Sheet of five swipeable snap cards (dots + Prev/Next too), every figure
  derived read-only from state the game already loaded (getState, Daily
  Pick, quests/streak, season, gauntlet, Power Rankings, limit orders,
  price/indicator alerts, bracket) plus real Coinbase hourly candles
  (300h, existing getBtcCandles) and spot (existing getBtcSpot) for the
  overnight move and book mark. The briefing calls NO settling action —
  it reuses the Daily Pick state Home already fetched, so opening it
  cannot settle a pick, move coins, or store anything.
- Cards: (1) BTC overnight — Detroit-midnight candle open → live spot
  $/% with "can still reverse" plain words + nearest labeled key level
  among VWAP·Day (existing anchored-VWAP engine), POC (existing 24h
  volume-profile engine), EMA(player period, hourly), other two listed;
  (2) Due today — Daily Pick lock/settle state, quests done/left with
  titles+progress, streak state, real Detroit times; (3) Season — day
  X/14, points, days left, next milestone gap (claimable named when
  true); (4) Battle — gauntlet countdown/open rounds-left, title
  defense line ONLY when the player holds the belt with a defense due,
  rival-to-beat ONLY when a Power Rankings row sits above the player
  (BOT-labeled, points gap); (5) Your book — free coins, BTC qty marked
  at live spot in coins, limit-order/alert counts, bracket line only
  when active. Absent facts are absent lines/cards, never zero-filled.
  Every line and card footer taps through to its existing sheet/tab
  (Trade, Daily Pick, quests, streak calendar, season track, gauntlet
  bracket, Power Rankings, Battle) — no duplicate UI.
- Verification (sandbox only, 390px probe, 2026-12-17 ~12:42–12:49 AM
  ET): Home row under hero read "Daily Pick locks 12:00 PM · Season day
  1/14". Card 1/5: +$97.07 (+0.22%), midnight Detroit $44,962.15 → spot
  $45,059.22, nearest VWAP·Day $45,000.87 (above by $58.35, 0.13%),
  POC $43,831.16, EMA(20) $44,313.37 — midnight open and POC exact vs a
  direct Coinbase hourly fetch, move arithmetic exact, VWAP/EMA within
  forming-candle drift of the hand recompute. Card 2/5: pick not picked
  yet locks 12:00 PM, quests 0 of 3 (Finish a duel up on coins 0/1 ·
  Buy BTC with coins 0/1 · Make 5 trades 0/5), no streak yet. Card 3/5:
  Day 1 of 14, 0 pts, 14 days left, ends after Dec 30, next First steps
  25 pts to go. Card 4/5: gauntlet only — opens Fri 12:00 AM Detroit in
  23h 17m (Fri Dec 18 – Sun Dec 20); NO title-defense line (Nova (BOT)
  holds the belt) and NO rival line (player is Power #1, 6 pts) —
  absent as designed. Card 5/5: 105 coins free in the probe copy (see
  settlement note), 0.01853361 BTC marked ≈833 coins at live $44,956.2
  (1,198 coins in), 0 limit orders · 0 alerts. Taps driven: Next/dot
  through all five cards; footers/lines landed on Trade (Fib·168 chip
  intact — upgrade 2 unregressed), Daily Pick sheet (unpicked, Dec 12
  +10 history; UP/DOWN not tapped), Daily quests sheet, Streak
  calendar, Season 1 track, Weekend Gauntlet bracket; League tab still
  shows the Bronze division badge (upgrade 1 unregressed). Briefing
  closed cleanly to the same Home scroll; wallet pill 105 before and
  after every briefing tap; zero console errors, zero clipped card
  text, zero horizontal overflow (off-screen snap cards are the swipe
  deck, not page overflow). NOT observed (open gaps): the finger-swipe
  gesture itself (probe has no swipe op — Next/Prev/dots and the snap
  container were driven/seen), and the title-defense / rival-to-beat /
  gauntlet-open / claimable-milestone / bracket lines — none is true on
  the current record, so those frames are unobserved, not verified.
- Production untouched: The Commissioner/Detroit, wallet 95, ledger 24
  rows, position 0.01853361 BTC, 7 duels (audit durable-row counts +
  sandbox action reads before/after; sandbox balance still 95 after).
  NOTE: the probe copy pill showed 105 — the pre-existing lazy Daily
  Pick settlement in the sandbox copy only, triggered by the game's
  existing Home load (getDailyPick), before any briefing tap; the
  briefing itself adds no settling call and moved no coins.

## Pattern Library + Your Hit Rate — nightly upgrade 1 of 3, 2026-12-18

- Entry inside the Trade Pattern Radar sheet and a link in the Home
  Pattern Hunter sheet (summary and round views) open one Pattern
  Library sheet. No new rows on Trade/Home tabs.
- The library covers exactly the 11 patterns Pattern Radar detects
  (morning/evening star, three white soldiers, three black crows,
  bullish/bearish engulfing, bullish/bearish harami, hammer,
  shooting star, doji) — server mirrors the client's scanPatterns
  definitions exactly (scanRadarPatterns in server/src/actions.ts).
- New read-only action getPatternLibrary: fetches closed Coinbase
  BTC-USD hourly candles (api.exchange.coinbase.com, existing
  source) paged in 300-candle windows; sample = last 720 closed
  hourly candles scanned alone; an occurrence counts only when
  four hourly closes follow its final candle inside the sample;
  forward-4h move = close four candles after the final pattern
  candle vs its close, beyond ±0.25% = up/down, inside = sideways
  (threshold and window printed in the sheet). Example = most
  recent counted occurrence, else most recent in the wider
  3,600-closed-candle search window, labeled older than the
  sample; zero-count patterns say so plainly. A missing candle
  page shortens the search window (reported) instead of splicing
  a gap; under 720 contiguous closed candles = honest error state.
- Hit rate: answered pattern_hunter_plays rows re-read from their
  stored cut points; a round counts toward a pattern when it fired
  ending on the last candle of the 24-candle snippet the player
  saw; hit = stored correct flag; unreadable snippets reported,
  never guessed. Nothing stored, no coins move.
- Verification (sandbox, 390px probe, 2026-12-18 ~12:05 AM ET):
  Trade → Patterns (9 found) → Pattern Library entry at top of
  Radar sheet → library loaded: sample Nov 18, 2026 12:00 AM –
  Dec 18, 2026 12:00 AM ET, ±0.25% rule, 7 of 7 answered Hunter
  rounds re-read. All 11 cards present (aria + screenshots):
  Morning Star 3 (up 0/down 2/sideways 1), Evening Star 0,
  Three White Soldiers 0, Three Black Crows 3 (3/0/0), Bullish
  Engulfing 67 (24/34/9), Bearish Engulfing 56 (18/27/11),
  Bullish Harami 39 (14/20/5), Bearish Harami 49 (15/25/9),
  Hammer 8 (2/3/3), Shooting Star 14 (6/5/3), Doji 86 (29/40/17).
  Independent recomputation from a direct Coinbase fetch of the
  exact stated sample matched all 11 occurrence + partition
  counts exactly; Morning Star / Evening Star / Three White
  Soldiers / Doji example candles matched direct Coinbase hourly
  fetches candle-for-candle (OHLC exact). Zero patterns show
  older examples labeled as such (Evening Star Nov 8, 2026;
  Soldiers Oct 1–2, 2026, from the 3,600-candle search). Hit
  rates: Bullish Engulfing 0 of 2, Bearish Engulfing 0 of 1,
  other nine "No reads yet — Pattern Hunter will fill this in".
  Tapped Morning Star and Evening Star cards → detail sheets with
  enlarged example candles + per-candle Detroit OHLC, same
  numbers; close returned to the library. Home → Pattern Hunter
  → Library link opened the same library (today's quiz unplayed
  in sandbox, so the summary frame itself was not observed; the
  same button renders in summary and round views). Wallet pill
  0 before/after every tap; zero console errors; no clipped
  library text or horizontal overflow at 390px (only the
  pre-existing sr-only "Custom coin amount" label flag).
- Step 0 gap attempts (sandbox probe): Gap 36 — Fib settings at
  720: swing high $64,889.54 Nov 18 2:00 AM ET, swing low
  $40,787.96 Dec 5 8:00 AM ET, "High came first, then the low —
  a down-swing; levels measure the bounce up from the low",
  levels 0/0.236/0.382/0.5/0.618/0.786/1 listed; set 24: high
  $46,444.44 Dec 17 1:00 PM, low $44,257.34 Dec 17 9:00 PM, same
  down-swing wording, levels relisted; restored to 720 and closed
  without saving (chip stayed Fib·720, off). Gap 11 — Profile:
  lime progress ring around avatar, level badge 3 on profile and
  header avatars, XP 80/150; tap avatar → Trader Levels sheet
  (Level 3 of 10, 230 XP, XP table); Locker & frames → Customize:
  Teal ring "Yours — Level reward · Level 2 · Apprentice" with
  check, a second "Yours" piece, Equipped ×3 + Equip button in
  aria, clipped [] at 390px. Gap 33 — Read My Chart → Volume
  Profile: "Most trading happened near $45,669.84; price is below
  the value area — above value often means buyers in control,
  below means sellers; it can still reverse." Latest closed hour
  $44,585.32, value area $45,077.5–$46,262.18 holds 74.6%;
  POC $45,669.84 / VAH $46,262.18 / VAL $45,077.5 rendered in
  sheet; chart gutter tags not observed (sheet covers chart and
  lines leave on close) — remains unobserved.
- Production untouched: audit durable rows unchanged (sandbox
  pattern_hunter_plays 24 vs durable 21 = today's rounds
  generated in sandbox copy only); no Daily Pick settlement
  triggered by this upgrade, no orders/trades/duels placed.

## Personal Records + Tiered Medals — nightly upgrade 3 of 3, 2026-12-18

- One Personal Records row on Profile, immediately after Receipts
  and before Locker & frames, opens one sheet. No new blocks
  elsewhere. The row carries only the earned-medal count; the
  sheet carries the eight records, rendered Medal3D medallions
  (gold/silver/bronze, dark slate when unearned), printed tier
  thresholds, exact next-tier gaps, and source event/date.
- Read-only derivation (getPersonalRecords) from the real record:
  best duel score = max stamped your_score on completed duels;
  biggest pot won = max wager + opponent_escrow on completed
  duel wins; longest duel win streak = finished duels in record
  order, matching the fighter card/bounty rule; best closed
  trade = Trade Journal FIFO booked coin P&L; longest Daily
  Pick streak = settled correct picks on consecutive Detroit
  days (opening records settles nothing); best Pattern Hunter
  day = answered rounds grouped by day_key, most correct then
  most coins; most Season Points = stored season rows only,
  stamped finalPoints or the season track's own points table,
  running season labeled as still able to grow; longest play
  streak = streak calendar rule (Detroit days with a trade or
  duel entered, freeze-saved days included, looking records no
  freeze). No coins are paid for records.
- Thresholds (bronze/silver/gold), anchored to the game's own
  scale: duel score 55/70/85; pot won 100/200/500 coins (the
  Practice/Mid/High Roller pots); duel win streak 3/5/8 (bronze
  = the existing 3-win bounty/title-shot line); best closed
  trade +5/+25/+100 coins; Daily Pick streak 2/4/7; Pattern
  Hunter day 1/2/3 correct (gold = perfect day); Season Points
  100/275/550 (season milestone ladder); play streak 3/7/14
  days (silver = the existing 7-day streak milestone).
- Honest states: no underlying event = value null, shown as
  "None yet" with no gap measured from an invented zero; a real
  below-bronze best stays visible and reads "Not yet — bronze
  at X" plus the exact gap. Record taps open the underlying
  duel sheet, Coach's Review, or share card nested above the
  records sheet, so closing returns to the records.
- One-time moment: personal_record_moments (migration 0032)
  stores only a JSON snapshot {record_key: {value, tier}} plus
  a version counter — celebration bookkeeping no coin, duel,
  trade, or record code reads. First Profile open posts medals
  already earned once; later, a tier-up or a new best on a
  medal record (Season Points at tier-ups only while a season
  runs) is pending until the next Profile open.
  claimPersonalRecordMoments recomputes and advances the
  snapshot under a version guard; only the claim whose write
  lands returns moments, so reload/second-device claims return
  none. A failed claim shows nothing and retries next Profile
  open. The overlay mirrors the title-ceremony shape (fixed
  dim, inner scroller, no portal/scroll lock) and reuses the
  moment-in/ceremony-sheen CSS that collapses under
  prefers-reduced-motion.
- Legacy duel sheet fix found during verification: completed
  legacy duels carry a stamped 0–100 badge score, not sprint
  points; the DuelSheet scoreboard now shows that stamped score
  (95.0–65.0, "You won by 30.0") instead of 0.0–0.0 "Tied"
  contradicting its own final-score line.
- Verification (sandbox, 390px probe, 2026-12-18 ~12:53 AM ET):
  Profile tab → board moment fired once ("Your records are on
  the board": Best duel score 95.0 Gold, Biggest pot won 800
  coins Gold, Longest duel win streak 4 Bronze, Best Pattern
  Hunter day 1 correct Bronze) → tapped "See your records" →
  sheet matched hand recomputation from the real record:
  95.0 gold vs Nova (BOT) Nov 17 (55/70/85); 800 coins gold vs
  Nova (BOT) Nov 17 (100/200/500); 4 straight wins bronze
  Nov 17–Dec 12, 1 more to silver (3/5/8); best closed trade
  −0.13 coins, "Not yet — bronze at +5.00 coins · 5.13 coins
  to go" (+5/+25/+100), sold Nov 17, entry $65,286.77 → exit
  $64,423.36; Daily Pick streak 1, bronze at 2, 1 more correct
  in a row (2/4/7), Dec 12; Pattern Hunter 1 correct bronze,
  1 more to silver (1/2/3), Dec 17, 1 of 3, +5 coins; Season
  Points 20 pts, bronze at 100, 80 pts to go (100/275/550),
  Season 1 Dec 17–30 still running; play streak 2 days,
  bronze at 3, 1 more day (3/7/14), Nov 16–17. Bots labeled
  BOT; gold/bronze/slate medallions rendered unclipped.
  Taps: Best duel score → DuelSheet You vs Nova 95.0–65.0
  FINAL, 800-coin pot, close returned to records; Best closed
  trade → Coach's Review booked −0.13 coins, entry $65,286.77,
  close returned; Best Pattern Hunter day → share card 1/3
  correct, +5 coins, Dec 17, close returned; Close Personal
  Records → Profile row beside Receipts reading 4 medals,
  wallet pill 0 throughout. Reload landed on Profile with no
  moment re-fire (exactly once). Regression: Trade →
  Templates opened (presets, 0 of 5 saved, nothing applied or
  saved); Trade → Patterns → Pattern Library opened (Morning
  Star card, 720-candle sample rule), closed cleanly. Zero
  console errors; clipped [] and no horizontal overflow on
  the moment/records/duel/coach/share surfaces at 390px (only
  the pre-existing sr-only "Custom coin amount" label flag on
  Trade).
- Open gaps, named not claimed: the "None yet" state is not
  present on the current record (all eight records have real
  events), so it was not observed on screen; a post-baseline
  tier-up/new-PR moment was not staged (only the first
  board-posting moment and its exactly-once reload were
  observed); no silver medallion is earned on the current
  record, so the silver medal object itself was not observed
  (silver threshold chips were); reduced-motion collapse rests
  on the shared ceremony/moment CSS, not a direct probe
  observation.
- Production untouched: audit durable rows show
  personal_record_moments 0 and duels 7 (sandbox
  pattern_hunter_plays 24 vs durable 21 remains the earlier
  sandbox-only round generation); the only write this upgrade
  made anywhere was the sandbox moment-baseline claim. No
  trades, duels, or picks placed; wallet pill stayed 0.

## Modern Arena pass (2026-12-19, Kass approved; Muse+Claude plan)
- Night 0: motion tokens (4 durations, 3 easings, 2 CSS linear()
  springs) in theme.css; safe timings migrated (tab enter, stagger,
  sheets, tab pill/icon, screen shrink). One light direction:
  top-left (card wash, object/avatar rim + contact shadow).
  Display outline ring on screen titles, duel scores, ceremony
  headline.
- Night 1: ArenaBackdrop (client/src/arena.tsx) — painted 2.5D
  arena per tab (back wall, perspective floor, ~3% SVG grain),
  ambient light breathing with real BTC direction from the shared
  btc-spot query (up lime / down violet-red / flat violet), 14
  capped deterministic dust motes on Battle only, paused when the
  page is hidden, static under reduced motion. Duel lead-flip
  bump+flash at most once per 5s (useLeadFlip; real + practice
  duels; no shake, no vignette). Sound opt-in mute-first persisted
  (localStorage ptl:sound-enabled, Profile settings toggle), ZzFX
  1.4.0 (MIT) lazy-loaded, 4 cues only: fill, lead, win, bell;
  never before a user gesture, silent under reduced motion.
- Night 2: belt/crown/coin-stack object-alive (clipped sheen sweep
  once on mount + on press, top-left rim, contact shadow), avatar
  rim/contact shadow, tab icon squash on select. Anime.js 5.1.0
  (MIT) lazy-imported for title ceremonies only: timeline with
  tap-to-skip complete(), revert() on complete/skip/unmount so no
  inline transform is retained; reduced motion keeps fades.
- Night 3: Home/League/Profile backdrops (same system, quieter;
  Trade quietest), chart forming-candle halo pulse + last-price
  ring (never distorts candle reading), Trade indicator/tool
  chips collapsed behind a Setup pill (sprawl confirmed: 10 chips
  wrapped 3 rows at 390px), transform/opacity-only ambient work.
- Tools frozen: only animejs + zzfx added. No server/schema/data
  changes; production profile/wallet/duels untouched (audit
  sandbox row counts identical to durable).
- Verified in game at 390px (probe): Home/Battle/Trade/League/
  Profile render with arena backdrops, zero console errors, no
  clipped text or horizontal overflow; tab switches (squash),
  Setup pill expand/collapse, Templates sheet open/close, Arena
  sound toggle Off->On->Off. First audit caught the object sheen
  escaping its bounds (stray gold slashes); clipped with
  overflow:hidden and re-audit confirmed resolved.
- Gaps, named not claimed: lead-flip bump not observed live (needs
  a live duel lead change; wallet 0 free and coach practice closed
  for this profile, BTC-dependent); Anime.js ceremony not observed
  (no title event to stage without mutating title history);
  forming-candle pulse/price ring not observed (Coinbase candles
  unreachable in the audit sandbox, stored price shown instead);
  reduced-motion and mid-Android 60fps rest on the CSS
  (transform/opacity only, reduced-motion blocks), not a device
  measurement.

## Road Back (nightly upgrade 1, 2026-12-19 picks)

- One Home row ("Road Back — X free coins") shown only while free
  coins are under 100 (the Gauntlet stake line: 25-coin stake needs
  100 under the quarter rule), plus a link under the Battle Gauntlet
  row in the same state; both open one sheet, both gone at 100+.
- Sheet order: BTC position first (qty + coins a close-all sell
  would free, Math.round(qty x live Coinbase spot via getBtcSpot,
  refreshed 15s; tap goes to Trade, sells nothing), earnable today
  from existing paths only (Comeback paid wins left x25 with rival
  bank cover checked, Daily Pick +10 state/lock/settle timing,
  unclaimed quests with values, Pattern Hunter rounds left with
  perfect-bonus aliveness), plain verdict computed from those
  ceilings (reachable / only-if-all-Comeback-wins / midnight-only /
  not reachable with closest honest tier; selling BTC named first
  when it alone clears 100), stake tiers 25/50/100, title-shot path
  (real shot progress + Power Ranking; Comeback wins don't count,
  smallest wager 10 needs 40 free). No new coins, no rule changes,
  no server/schema changes; a path that fails to load is named and
  excluded from the verdict, never guessed.
- Deep-links: Trade, Comeback Room card in Battle (#comeback-room
  scroll target), quest sheet, Daily Pick sheet, Pattern Hunter
  sheet. Opening the sheet moves no coins, starts no duel, sells
  nothing.
- STEP 0 gap 31 re-check 2026-12-20: Coinbase Exchange host had
  recovered — Order Book sheet showed a live snapshot (best bid
  $46,388.58 / ask $46,388.59, spread $0.01, 10 buckets a side,
  biggest wall labeled). Gap 31's unavailable/stale failure state
  remains unobserved; not claimed closed.

## Duel Game Review (nightly upgrade 2, 2026-12-19 picks)

- One Review button on Battle's finished-duel surfaces only: a chip
  beside Scout on every finished card in "My duels" (completed and
  void, gauntlet included) and a Review button beside Share result
  on the Battle result surface. Live duel screen untouched; the
  duel detail sheet (opened from League/Profile) does not carry it.
- New read-only server action getDuelReview: no tickDuel advance,
  no writes, no coins. Lap snapshots are the stored tick equities
  at each 30s mark (nearest tick within 6s, the same rule the lap
  dots use), exposures from the stored duel trades at the mark,
  BTC move from the stored Coinbase tick prices, lap 6 anchored to
  the stamped final points at the settlement price (score-era
  duels: stored portfolios valued at the stored settlement price).
  Points travel in integer tenths, so the six lap deltas sum
  exactly to the final points gap at displayed precision.
- Sheet reuses the shipped TurningPointReplay chart (turning point
  named in its caption), then neutral Best lap / Costliest lap with
  real deltas, the six lap rows (positions, BTC move, score, gap
  delta), and the reconciliation line. No accuracy/consistency
  score, no Blunder/Mistake labels. No stored lap record (legacy
  duels, cancelled rooms, a lap mark no tick landed near) reads
  "No lap data for this duel" plainly; nothing reconstructed.
  Bots labeled (BOT). Title-fight series review (best-of-3
  aggregate) not built — per-duel review only.
- Verified in sandbox at 390px: title game 2 vs Nova (BOT) review
  from the result Review button — turning point 0:42, Best lap
  +0.9 (Lap 3), Costliest lap −4.1 (Lap 2), lap deltas
  +0.6 −4.1 +0.9 +0.8 +0.6 −0.1 = −1.3 = final gap (you −1.2,
  Nova +0.1); sheet scrolled inside with the page behind locked,
  Escape closed and restored scroll. Legacy void vs BearTrap from
  its card chip read "No lap data for this duel" plainly; close
  restored the exact card position. Title game 1 reconciled via
  the action: +5.0 −0.6 −0.5 0.0 −3.5 −1.0 = −0.6 (you −7.0,
  Nova −6.4), best Lap 1, costliest Lap 5. Lap BTC prices
  bracketed by real Coinbase 1m candles for the duel window
  (lap 2 tick $46,869 = that minute's low). Zero console errors,
  zero clipped text, zero horizontal overflow; wallet stayed 0.

## Supertrend (nightly upgrade 3, 2026-12-19 picks)
- One sky MAIN-family chip on Trade (Setup chips, after Fib·720):
  label always live settings (`ST·10·3.0`), tap toggles the band,
  gear opens the indicator settings sheet at the Supertrend
  section (ATR period 2–100 + multiplier 0.5–10.0 steppers/sliders,
  plain-words read: band level, side + since when, price distance
  %, ATR, closed-candle count + as-of close, forming hour stated
  as not counted). Ships OFF at the classic ATR(10) × 3.0; chart
  unchanged until tapped on. No new blocks; legend line + ST
  gutter tag (whole dollars, de-collided) + chart aria name the
  exact band.
- Math (client `computeSupertrend`, documented in code): real
  Coinbase HOURLY candles only (rides the existing 800-candle
  VWAP/Fib fetch — Advanced Trade primary, Exchange fallback,
  labeled last-good unchanged), CLOSED candles only, so the band
  flips only on an hourly close and never repaints from the
  forming candle (newest closed band carries across the forming
  slot at the same level). ATR is the Risk Planner's own Wilder
  ATR, now one shared `wilderAtrSeries` (planner reads its last
  value; planner numbers unchanged). Bands: hl2 ± multiplier·ATR
  with the classic final-band ratchet (tightens toward price,
  resets on a close through); direction seeds on the first ATR
  candle (close vs hl2), flips on a close through the final band.
  Drawn as a sky step band mapped by time like VWAP (24H/7D/1M
  show the same hourly band), near-level scale rule like VWAP.
- Settings persist server-side in the existing indicator-settings
  JSON (`stOn`/`stPeriod`/`stMultiplier`, no migration; stored
  profiles/templates load OFF 10·3.0). Saved chart Templates
  carry them in the full snapshot (on-line + settings line name
  ST; presets updated: Trend turns ST on, Momentum/Levels off,
  membership printed). Read My Chart cites Supertrend only while
  on (indicator row + 0-point reason line, tally unchanged; a
  forming-hour poke through the band is named unflipped).
- Verified in sandbox at 390px (probe, 49/49 acts ok, zero
  console errors, zero overflow; only clipped node the
  pre-existing sr-only "Custom coin amount" label): Trade → Setup
  showed ST·10·3.0 dim in MAIN; tap on → solid sky chip, step
  band under price, ST 46,267 tag, legend $46,267.41 +0.2%
  uptrend. Gear sheet: band $46,267.41 uptrend since Dec 18
  11:00 AM ET, price $46,384.15 0.25% above, ATR(10) $305.84,
  799 closed, as of Dec 20 12:00 AM ET. Independent recompute
  from a direct Coinbase Advanced Trade hourly fetch (800
  candles, closed only) matched band/ATR/side/since/as-of
  exactly. Period 10→14 + multiplier 3.0→2.0 in the sheet:
  band $47,054.81 downtrend since Dec 19 10:00 PM ET, ATR(14)
  $328.88, price 1.43% below — also exact vs the recompute;
  Save → chip ST·14·2.0; reload → settings + band persisted,
  forming price moved $46,373.7→$46,367.52 with the band
  unchanged at $47,054.81 (no repaint observed). Template
  "ST check" saved carrying ST·14·2.0 on; settings changed back
  to 10·3.0 and saved; applying the template restored
  ST·14·2.0 on, band $47,054.81. Read My Chart row + reason:
  "ST·14·2.0 band $47,054.81 — price 1.5% below · downtrend
  side (0)". ATR Risk Planner regression: ATR(14) $328.88, 299
  closed — identical to recompute. ST off removed the band; 7D
  drew the same hourly band (ST 47,055 tag). Sheet scrolled
  inside with page behind locked; closes restored.
- Production untouched: durable `app.db` sha256 50a7db62… and
  mtime 2026-12-19 17:40 UTC identical before/after (The
  Commissioner/Detroit, wallet 0, ledger 33, BTC 0.02188473,
  9 duels; Kass's saved settings/templates never written — all
  taps landed in sandbox copies). Nothing deployed. ADX held
  as alternate, not built.

## Week in the League recap + weekly awards (nightly upgrade 1, 2026-12-20 picks)

- One League-tab row ("Week in the League — Mon Dec 14 – Sun Dec 20")
  opens a bottom sheet recapping the most recently completed
  Mon–Sun America/Detroit week; a chip switcher inside reads
  earlier completed weeks back to the earliest week the record
  touches (Oct 19, 2026 on the current record, 9 weeks). New
  read-only server action getWeekRecap derives everything from
  the stored record — finished duels, wallet ledger, Daily Pick
  rows, play streak (read-only walk), gauntlet entries, judged
  division history, season/title rows for the preview. It writes
  nothing and moves no coins; the client only asks after the
  existing division/gauntlet reads land, so their exactly-once
  lazy judging/reconcile is never duplicated by the recap.
- Sheet order: week switcher, plain "No duels that week" state
  when applicable, gauntlet result for that Fri–Sun (champion
  with final score, eliminated/expired round, or plain "No
  entry" — no champion named when the record can't prove one,
  since only the player's bracket path is tracked), division
  outcome from judged history only (promoted/relegated/stayed
  with best-5 score; plain "No judged division outcome" with the
  anchor-week reason for pre-ladder weeks), weekly awards only
  when data qualifies, your week line, next-week preview.
- Award rules printed in the sheet: Biggest Blowout / Closest
  Duel use points margins when the week's finished duels carry
  points, else score margins — never mixed, basis labeled;
  closest needs 2+ comparable duels; ties list every tied duel
  (headline names deduped). Top Coin Mover is net pot-stake
  wager coins (free comeback/title duels net 0; bounties and
  house bonuses excluded, labeled), omitted when everyone nets
  zero. Most Duel Wins omitted on zero wins, ties named. Bots
  labeled (BOT) in every headline/detail. No roast text.
- Your week line: duels W–L, ledger coins in/out/net with row
  count (reconciles row-for-row to wallet_txns in the Detroit
  week window), Daily Pick record for picks whose day_key falls
  in the week (settled correct–missed, unsettled counted,
  reward shown), current play streak labeled as of today.
- Preview strip from the live record: season end + days left
  including today (Season 1's stored window is Dec 17–30, so it
  reads "Season 1 ends Wed Dec 30 · 10 days left including
  today" on Dec 21 — the brief's Dec 28 did not match the
  record and the record wins), title defense due date +
  challenger (BOT) only when the player holds the belt with a
  due date (none now — Nova (BOT) holds it, so the line is
  omitted), next Gauntlet Fri–Sun (Dec 25–27).
- Verified in game at 390px (probe, sandbox): League row read
  "Week in the League — Mon Dec 14 – Sun Dec 20 · 0W–2L · Bronze
  — stayed · Gauntlet: No entry · 3 awards"; sheet showed No
  entry (Fri Dec 18–20), Bronze — stayed (#2 of 7, best-5
  111.7 pts, 2 finished, quiet-week reason), awards Nova (BOT)
  Biggest Blowout 1.3 pts (duel #9) / Closest 0.6 pts (duel #8)
  / Most Duel Wins 2 — Top Coin Mover correctly absent (title
  duels wager 0, everyone nets zero); week line 0W–2L, ledger
  +60 in / −155 out / −95 net over 9 rows (hand-checked against
  ledger ids 25–33), no Daily Picks, streak 0 days; preview
  Season 1 ends Wed Dec 30 (10 days incl. today), Next Gauntlet
  Fri Dec 25 – Sun Dec 27, no defense line. Switcher: Nov 23–29
  read "No duels that week" plainly with no awards; Nov 16–22
  showed score-basis awards (Blowout 50 score tied duels #2/#3,
  Closest 30, Top Coin Mover +700, Most Wins 3), 3W–0L, ledger
  +1,510/−2,010/−500 over 15 rows. Escape closed the sheet with
  the page unmoved; reload kept the same row and wallet 0.
  Zero console errors, zero clipped text in the sheet, zero
  horizontal overflow (audit mobile pass).
- Open gaps re-attempted: (a) Division rollover — sandbox
  getDivisionState judged Dec 14–20 exactly once (Bronze held,
  #2, 111.7 pts, 2 finished; repeat read identical, one history
  row) and the Division sheet history showed "Week of Dec 14 —
  Bronze, held" in game; durable division_history still 0, so
  production judges on Kass's next open via the existing path.
  (b) Gauntlet Dec 18–20 — no entry on record (last_weekend
  null); gauntlet sheet shows the Dec 25–27 countdown, recap
  names the no-entry plainly. (c) Order Book — live snapshot in
  game (best bid $45,566.46 / ask $45,566.47, spread $0.01, 10
  buckets a side, biggest walls labeled); the unavailable state
  remains unobserved.
- Gaps named, not claimed: gauntlet champion/eliminated recap
  states and a promoted/relegated division outcome are not on
  the current record, so those sheet states were not observed
  on screen; title-defense preview line likewise (no defense
  due). Production untouched: durable rows identical except
  sandbox-only division_history 1 (the sandbox rollover above)
  and the pre-existing sandbox pattern_hunter_plays delta;
  wallet 0, ledger 33, duels 9, BTC 0.02188473. Nothing deployed.

## Journal Notes/Tags/Mood + Plan-Followed (nightly upgrade 2, 2026-12-20 picks; built 2026-12-21)

- Inside the existing Trade Journal sheet only: each closed trade
  in the list carries a tappable tag row ("Tag this trade" when
  untagged; "Setup · Plan followed/not followed · Mood" + note +
  "Edit tag" once tagged) opening a tag editor sheet — fixed setup
  list (Trend Follow / Breakout / Dip Buy / Range / News Move /
  Gut Call, no free-text tag), Plan followed? Yes/No, fixed mood
  list (Calm / Confident / FOMO / Tilted / Bored), and an optional
  note capped at 140 characters (cap stated in the UI with a live
  counter; the server rejects a longer note, never truncates).
  Save requires setup + plan + mood.
- Storage: new journal_trade_tags table (migration 0033), one row
  per closed trade keyed by sell_id (unique index) — the FIFO
  closed slice's sell trade id — so a tag survives reload and
  re-attaches to the same close. saveJournalTag validates
  setup/mood/plan against the fixed lists in its request schema
  (invalid values refused, nothing stored), refuses a sell_id
  that is not a real FIFO closed trade, and writes only the tag
  table: wallet, ledger, trades, and P&L are never touched.
  getTradeJournal joins tags onto slices and derives the groups.
- "By setup" section inside the Journal sheet (above the closed
  list): one row per setup plus a Plan followed vs not split,
  each showing closed count, win rate, and net coins from the
  real closed-trade P&L — locked as "Tag 3 closed trades to
  unlock · N/3" with null aggregates (no fake 0%) until that
  group has 3 tagged closes.
- Verified in game at 390px (probe, sandbox only): staged 3 extra
  10-coin sells in sandbox (7 closes, realized −14.56, free coins
  30) and tagged all 7 through the UI across Trend Follow /
  Breakout / Dip Buy, moods Calm/FOMO/Confident/Tilted/Bored, and
  plan yes/no. Locked frames observed at 0/3, 1/3, 2/3; Trend
  Follow unlocked at exactly 3 (3 closed · 0% wins · −12.99 net,
  hand sum −4.3304−4.3304−4.3331), Breakout at 3 (−1.20), Dip Buy
  stayed locked 1/3; plan followed unlocked at 3 (−8.80), plan
  not followed at 3 (−5.40) then 4 (−5.76) — all hand-checked
  against slice P&L. A 160-char note fill stopped at 140/140 in
  the UI; server refused invalid setup/mood/plan, a 141-char
  note, and sell_id 9999 with nothing stored. Tag rows updated on
  save, an edit (Dip Buy mood Bored→Calm) updated in place, and
  tags persisted across reload. Free coins stayed 30 and realized
  stayed −14.56 across 7 closes before/after all tagging; sheets
  closed with the Trade page unmoved; zero console errors, zero
  horizontal overflow. Week in the League row/sheet regression:
  opened Mon Dec 14 – Sun Dec 20 (No entry, Bronze — stayed).
- Open gap: the Journal under-3-closes locked scorecard frame
  (gap 20) still could not be staged honestly — the record holds
  4 real closes, so a <3-close record cannot be produced without
  falsifying it. Production untouched: durable journal_trade_tags
  0 rows, wallet 0, ledger 33, duels 9, BTC 0.02188473; no real
  closed trade was tagged. Nothing deployed.

## Avatar Reactions (nightly upgrade 3, 2026-12-20 picks; built 2026-12-21)

- Battle tab only, inside the existing duel surfaces: a small lime
  chat button by the player's avatar (score header live/result in
  fullscreen + Battle card, and over the sealed/flipping cards)
  opens a pop-in with exactly six preset respectful reactions —
  "Good luck", "Well played", "Wow", "Thanks", "Good game",
  "Oops" — no free-text chat, free for everyone. Sending pops a
  lime speech bubble over the player's avatar (spring pop, fades
  ~2s; `prefers-reduced-motion` removes the pop animation) and
  starts a 10s cooldown: the button counts 10s→1s, presets are
  disabled with "Next reaction in Xs", rapid re-send is blocked.
  Sound is a soft pop through the existing opt-in arena-sound cue
  path only — never on by default.
- Bots answer on a short in-character delay (Nova 0.7s …
  HodlQueen 1.5s) with a preset respectful line picked from a
  fixed table by reaction + rival, in a violet bubble over the
  bot avatar with a BOT tag (name row keeps its BOT label too).
  The reply reads nothing about the duel — no sealed pick, no
  position — and reactions move no coins, scores, positions, or
  duel state (no server write on send at all).
- Mute toggle inside the pop-in ("Bot reactions On/Muted")
  silences bot bubbles (including a reply already on its way)
  and persists server-side: `player_profile.bot_reactions_muted`
  (migration 0034, default 0) via `setBotReactionsMuted`, read
  back in `getState` as `profile.bot_reactions_muted`.
- Verified in game at 390px (probe, sandbox only): result card
  (Nova title game, wallet 0, −1.2/+0.1) — pop-in showed the six
  presets + mute; sent "Good game", lime bubble over the player
  avatar with exact text, Nova BOT bubble "Good game!" over her
  avatar, button counted 10s→7s→expired (presets disabled
  mid-cooldown), bubbles faded; muted bot reactions, sent "Wow"
  — own bubble only, no bot bubble, wallet/scores unchanged;
  reload kept MUTED, then unmuted back to On. Staged a free
  Comeback duel vs Nova in sandbox: sealed screen showed the
  reaction button by the player card avatar; live at 2:51 the
  pop-in sat over the chart while bet buttons stayed tappable
  (tapped ½ in with it open), sent "Good luck" — bubbles both
  sides ("Thanks — let's run it clean!"), 9s cooldown, wallet
  still 0, position still 0.0219 BTC / 0 free on Trade. The
  staged duel voided on the existing feed-stall rule while left
  during regression checks; on its result card sent "Well
  played" — both bubbles, +2.4/−0.3 and wallet 0 unchanged.
  Arena sound toggle read Off and was not changed. Zero console
  errors, zero clipped nodes, zero horizontal overflow (audit
  mobile pass). Regressions: Week in the League sheet opened
  (Dec 14–20, Bronze — stayed); Trade Journal sheet opened with
  "Tag this trade" rows on the closed trades.
- Open gaps named, not claimed: reduced-motion path not reachable
  in the probe (CSS media query only); reaction sound not heard
  (toggle off, not turned on per guardrails); sealed-phase send
  not observed (button seen on the sealed cards, the flip landed
  before the tap — send observed live + result); real-human
  reactions are multiplayer-later, bot-only tonight. Production
  untouched: sandbox duel/mute writes only; durable wallet 0,
  ledger 33, duels 9, BTC 0.02188473. Nothing deployed.

## ADX Trend-Strength Pane (nightly upgrade 1, 2026-12-21 picks; built 2026-12-22)

- Trade tab only: lime sub-chart family chip "ADX·14" in the Setup
  chip row (solid lime on, dim lime off, label always the live
  period). Tap toggles its own pane under the oscillator pane
  directly (no sheet); the gear opens the indicator settings sheet
  at the ADX section. Ships OFF at Wilder period 14 — a profile
  stored before ADX existed loads unchanged.
- Math is classic Wilder over CLOSED Coinbase hourly candles only
  (the same 800-hourly fetch VWAP/Fib/Supertrend ride; the
  still-forming hour is excluded, so the lines never repaint
  mid-hour): +DM/−DM/TR summed over the first period, then
  Wilder-smoothed; +DI/−DI = 100·smoothed(±DM)/smoothed(TR);
  DX from the DI gap; first ADX = mean of the first period DX
  values, then ADX = (ADX·(period−1)+DX)/period. Too few closed
  candles to seed (2·period) = no result, never a shorter
  smoothing wearing the period's name. Pane plots ADX (gold),
  +DI (lime), −DI (red) with dashed guides at 20 and 25 and live
  readings for all three lines.
- Gear sheet: period 2–100 (stepper + slider, draft previews on
  the chart, Save persists server-side in the indicator-settings
  JSON as adxOn/adxPeriod — no migration), live ADX/+DI/−DI
  readings with closed-candle count and as-of time, a plain-words
  read (chop under 20, forming 20–25, real trend over 25, rising/
  easing, buyers vs sellers from the DI gap), and the honest line
  that ADX confirms late and says strength, not direction.
- Saved Templates carry ADX on/off + period (full-settings
  snapshot; the template on-line and settings line name it), and
  the Trend preset turns it on while Momentum/Levels turn it off,
  membership lines stating so. Read My Chart cites ADX (row +
  0-point reason) only while the pane is on.
- Verified in game at 390px (probe, sandbox only): fresh Trade
  load showed no ADX pane (ships off); Setup chip row showed dim
  ADX·14 in the Sub group; chip tap turned it solid lime and the
  pane appeared with no sheet (ADX 30.1 · +DI 22.8 · −DI 19.9);
  independent Python recompute from a direct Coinbase Advanced
  Trade fetch (800 hourly, 799 closed) matched to the decimal at
  period 14 (30.0901/22.8224/19.8880) and, after stepping the gear
  period 14→7 and saving, at period 7 on screen 35.8/30.4/13.5
  vs recompute 35.8095/30.4151/13.5168; chip label followed to
  ADX·7; reload kept pane on at period 7; the forming hour's
  price moved $45,568.5 → $45,578.14 with readings unchanged
  (no repaint); Read My Chart cited ADX·7 (row + reason) while on
  and carried no ADX citation while off; saved template "ADX
  check" with ADX on, turned ADX off, applying the template
  restored pane on at period 7 (template then deleted, period
  restored to 14, pane off). Zero console errors, zero horizontal
  overflow; the only clipped node is the pre-existing sr-only
  "Custom coin amount" label. Production untouched: sandbox
  settings/template writes only; durable wallet 0, ledger 33,
  duels 9, BTC 0.02188473. Nothing deployed.

## Series Review (nightly upgrade 2, 2026-12-21 picks; built 2026-12-22)

- Battle tab only, read-only, moves no coins. The deciding game of
  any finished best-of-3 (run-it-back or title series) carries a
  gold "Series Review" entry in the two places the per-duel Review
  already lives: the Battle result surface (full-width ghost button
  under Review/Share) and that game's My duels card (gold chip).
  Earlier games and undecided series get no entry; the live duel
  screen and DuelSheet are untouched. Server: `getSeriesReview`
  (any duel id in the series) reuses `loadDuelReview` per completed
  game, so lap derivation and missing-lap rules match the per-duel
  Review exactly; gauntlet rounds and undecided series are refused
  in plain words. No schema change, no writes.
- Sheet: big series score with opponent BOT badge and winner line,
  per-game tappable rows (score, winner, "No lap data for this
  game" where stored laps are absent; tap opens that game's
  existing Duel Review over the sheet, close returns), combined lap
  deltas per lap-data game reconciling in integer tenths to the
  summed points gap with summed points shown, series turning point
  (single largest lap swing, game + lap), best/costliest lap in
  neutral words. Missing-lap games are excluded from lap math with
  the exclusion stated in the sheet; a series with no lap data at
  all reads "No lap data for this series — scores only."
- Verified in game at 390px (probe, sandbox only; production copy
  in sandbox, staging played in the probe UI):
  - Real title series 0–2 vs Nova (BOT): games −7.0–−6.4 and
    −1.2–+0.1; laps +5.0 −0.6 −0.5 0.0 −3.5 −1.0 = −0.6 and
    +0.6 −4.1 +0.9 +0.8 +0.6 −0.1 = −1.3; combined −1.9 = summed
    gap (you −8.2, Nova −6.3); turning point Game 1 Lap 1 +5.0
    (true largest swing); best +5.0 G1L1, costliest −4.1 G2L2.
    Opened from result surface and from the deciding card chip;
    Game 1 row opened its Duel Review, X returned to the sheet;
    wallet stayed 0. This closes gap 41 (title-series aggregate).
  - Staged 2–0 vs BearTrap (BOT), played live: +10.7–+3.6,
    −2.2–−17.5; combined lap delta +22.4 = summed gap (you +8.5,
    BearTrap −13.9); turning point Game 2 Lap 6 +10.8; best +10.8,
    costliest −6.2 G2L3.
  - Staged 1–2 vs HodlQueen (BOT) comeback decider forfeited with
    lap marks unsampled: Game 3 row read "No lap data for this
    game", its Duel Review read "No lap data for this duel", lap
    math covered games 1–2 only with the exclusion stated;
    combined −3.6 = −2.6 + −1.0 (you −16.4, HodlQueen −12.8);
    turning point Game 2 Lap 3 −2.0.
  - Legacy HodlQueen series finished 1–2 (game 1 legacy 90.0–40.0,
    no lap data; game 2 forfeit 0.0–+2.9; decider 0.0–+0.7):
    combined −3.6 across games 2–3 (you 0.0, HodlQueen +3.6),
    game 1 exclusion stated; turning point Game 3 Lap 5 −8.4;
    best +4.2 G2L4, costliest −8.4 G3L5.
  - Undecided series cards showed Review with no Series Review
    entry; bots labeled BOT everywhere; opening/closing reviews
    moved no coins (wallet changes came only from staged duel
    results and a sandbox BTC sale). Zero console errors, zero
    horizontal overflow. One clipped node found in staging — the
    BOT badge beside long names (HodlQueen) in the score header —
    fixed by wrapping the name/badge row at 13px.
- Open gaps named, not claimed: a staged 2–1 series was not
  observed — the legacy decider meant to land 2–1 finished 0.0–+0.7
  for 1–2, and the 5-creations/hour cap blocked another attempt
  that hour (2–1 uses the same score path as the observed 2–0 and
  1–2 frames). A series with no lap data in any game was not
  staged, so the scores-only sheet was not seen live. Kass's real
  Dec 18 title series was verified in the sandbox copy of
  production, not in production itself. Production untouched:
  durable wallet 0, ledger 33, duels 9, BTC 0.02188473. Nothing
  deployed.

## Nightly build Dec 22, 2026 — upgrade 3 of 3: Quest Reroll + Weekly Quest

- Home quests sheet only; no new Home row. Daily quests: one free
  swap per Detroit day on an unstarted quest, server-enforced
  (`swapQuest`, `quest_rerolls` unique per day, migration 0035).
  Replacement is a different quest of the same reward tier, never a
  duplicate of the other two, itself at zero progress today; five
  reroll-only quests (one per reward tier: Make 1 trade 15, Make 2
  trades 20, Enter 2 duels 25, Make 4 trades 30, Win 2 duels 35)
  guarantee a candidate without changing any day's dealt board.
  Started/completed/claimed quests refuse with the reason on screen;
  refusals never consume the reroll; a swap moves no coins and
  writes no ledger row.
- Weekly quest: one Mon–Sun Detroit quest rotating through a fixed
  pool of five (Enter 5 duels 50, Win 3 duels 75, Make 15 trades 60,
  Finish 5 duels 60, Claim 5 daily quests 75), launch week Mon
  Dec 21, 2026 opening on Enter 5. Progress counts only in-window
  real record; claim pays exactly once per week through the ledger
  (`weekly_quest_reward`, `weekly_quest_claims` unique per week);
  unclaimed weeks expire at Monday midnight, no penalty. Home quest
  row caption gains "Weekly x/y"; claim pill and Home badge count a
  claimable weekly reward.
- Verified in the running game at 390px (sandbox): caption "0 of 3
  done today · Weekly 0/5"; tapped Swap on Sell BTC for coins (15)
  → Enter a duel (15), progress 0, toast "same 15 coins. No coins
  moved"; second Swap tap on Win 1 duel refused on screen ("Today's
  free swap is already used…"); reload kept the swapped board and
  used-reroll state. Entered 5 free Comeback duels through the UI
  (HodlQueen, Nova, BearTrap, KasKing, SteadyEddie): weekly moved
  0/5 → 5/5 (the 9 pre-Dec-21 duels on record never counted),
  daily Enter a duel completed with no Swap button on it. Tapped
  weekly Claim → +50 (total 1,023 → 1,073, 50 free), tapped daily
  Claim → +15, wallet 65 free, caption "Weekly 5/5 claimed";
  reload/reopen showed Claimed chips and no Claim buttons, no
  re-pay. Zero console errors, zero clipped text, zero horizontal
  overflow in probe frames and audit.
- Server checks in the action sandbox: weekly claim at 2/5 refused
  with progress; swap Sell BTC → Buy BTC (same 15; Enter a duel was
  excluded as already-progressed); completed-quest swap refused,
  claimed-quest swap refused, both with reasons; weekly claim paid
  +50 once, second claim refused. Wallet/ledger reconcile to the
  coin: 75 = 0 +20 sell −10 buy +15 daily +50 weekly; ledger 37
  rows = 33 + 4, exactly one `weekly_quest_reward` row, swap wrote
  none.
- Open gaps named, not claimed: real Sunday-midnight weekly
  rollover unobserved — expiry is stated in the sheet and in-window
  counting was hand-checked, but no clock was staged across the
  boundary. The partial-progress ("already started") swap refusal
  message was not observed live (today's board targets were all 1;
  completed and claimed refusals were observed, and started quests
  show no Swap button in the UI). Production untouched: wallet 0,
  ledger 33, duels 9, BTC 0.02188473. Nothing deployed.

## Nightly build Dec 23, 2026 — upgrade 1 of 3: Chart Measure Tool

- Trade tab chart card only: a "Measure" pill beside Setup toggles
  measure mode (solid lime while on). Tap one visible candle, tap a
  second (a drag past 12px measures nothing; gutter taps are inert)
  and a shaded box between the two closes (magnet to close, violet
  guides/dots, diagonal start → end; lime up / red down / violet
  flat) carries a clamped label: signed $ move, signed % move,
  signed bars and hours in tap order, total BTC volume from the
  earlier to the later candle with both end candles included, and
  start/end Detroit times with closes, plus the plain line
  "Measuring only — no order placed." Values always derive from the
  raw Coinbase candles in the visible window (never Heikin-Ashi
  closes), points are stored as candle timestamps so a refresh
  re-anchors to the same candles (and clears if one slides out of
  view), a third tap clears, toggling Measure off clears and
  restores scrub/pin, and a range switch clears the points while
  leaving Measure on (different granularity — no re-interpretation).
  Local only: nothing stored, no order placed, no coins moved.
- Verified in the running game at 390px (sandbox, tap by tap):
  Measure on showed the lime chip, "Measure — tap the first candle"
  pill and the measuring-only hint; tapped the chart center =
  Dec 22, 3:00 PM ET candle, start pill read $47,001.09; turned
  Fib·720 on (wider gutter) and tapped chart center again =
  Dec 22, 4:00 PM ET $47,980.66; label read "▲ +$979.57 (+2.08%)
  +1 bar · +1h, Start Dec 22, 3:00 PM ET $47,001.09 → End Dec 22,
  4:00 PM ET $47,980.66, Vol 4,770.16 BTC (incl. both ends) ·
  Measuring only — no order placed", unclipped, box/guides/dots
  visible above the label (crop-checked). Hand-recomputed from a
  direct Coinbase Exchange hourly fetch: closes 47,001.09 →
  47,980.66 = +979.57, +2.0841% → +2.08%, volumes
  2,195.61009341 + 2,574.54621129 = 4,770.16 BTC — exact match.
  Tap-again cleared to the first-candle prompt. Reverse order
  (4:00 PM first, 3:00 PM second) read "▼ −$979.57 (−2.04%)
  −1 bar · −1h", same volume — signs correct. Range switch to 7D
  cleared the ruler with Measure still on; measuring there
  (Dec 20, 1:00 AM ET $46,466.60 → 1:00 PM ET $46,402.85) read
  "−$63.75 (−0.14%) +2 bars · +12h, Vol 5,059.84 BTC", matching a
  direct Coinbase 6-hour fetch exactly (642.84323911 +
  2,754.65642512 + 1,662.34093862 = 5,059.84). Back on 24H, a
  fresh start point plus Measure toggle-off cleared everything;
  the next chart tap scrubbed/pinned as before (Buy / Sell / TP /
  SL / + Alert chips at $47,001.09), no order placed. Zero console
  errors in probe frames; audit mobile overflow 0, clipped
  desktop/mobile empty (the probe's one "clipped" node is the
  pre-existing 1×1 sr-only "Custom coin amount" label).
- Open gaps attempted, named not claimed: (a) Order Book sheet
  was LIVE — Buyers vs Sellers showed best bid $47,092.98, best
  ask $47,092.99, spread $0.0100 (0.000021%), 138.91 BTC buy vs
  117.22 BTC sell in shown buckets, snapshot 12:11:40 AM Detroit,
  0s ago, $25 buckets, 799 levels; no stale/unavailable state to
  confirm. (b) Volume Profile sheet was live (POC $47,555.23,
  VAH $49,500, VAL $45,405.75, value area 70.6%, 24 closed hourly
  candles, 18,723.83 BTC) and the chart's aria label carried the
  same POC/VAH/VAL levels, but the POC/VAH/VAL gutter-tag pixels
  themselves were NOT seen — at 390px the sheet covers the chart
  while it is open. (c) Price-alert toast NOT observed: alerts
  staged ±$3 around live spot in the action sandbox (up
  $47,108.09 / down $47,102.09 vs spot $47,105.09) never appeared
  in the probe copy (bell read "none active" even after reload —
  separate sandbox copies), spot crossed both levels during
  ~3 minutes of watching with no toast, and the staged alerts
  were deleted afterward; alert list and limit orders verified
  empty. Production untouched: The Commissioner / Detroit,
  wallet 0, ledger 33, BTC 0.02188473, 9 duels, before and after.
  Nothing deployed.

## Nightly build Dec 23, 2026 — upgrade 2 of 3: Perfect Streak + Freeze Transparency
- Perfect streak (look only, no coins/prize): `computeStreak` now
  derives `perfectStreak` (7+ counted Detroit days, no freeze day
  inside the counted run, no unsaved at-risk gap), the freeze days
  inside the run, and freezes left this week (a covered-but-unrecorded
  head gap now correctly spends its week's freeze in read-only walks
  too). Counting, freeze, and buyback rules unchanged; calendar count
  is still the flame's counted set. Home flame turns gold with a
  "PERFECT" label only in that state (a normal live streak flame is
  now lime, at-risk red, zero faint — gold means perfect); the streak
  sheet header reads gold "PERFECT STREAK" with a gold count, and the
  sheet's How-it-counts paragraph prints the rule (7+ straight counted
  days, no freeze used, look only, no coins or prize; a freeze day
  keeps the streak counting but ends the perfect look). The wider
  gold pill drops the header subtitle's MMR segment on Home while
  perfect so nothing truncates at 390px.
- Freeze transparency: `getStreakCalendar` returns `freeze_covered`
  (every freeze-covered day in the current run plus this week's
  covered day, with weekly vs bought-back kind) and
  `freezes_left_this_week`. The sheet's counted line names the exact
  Detroit day ("Weekly freeze covered Tuesday, December 22, 2026
  (Detroit). Freezes left this week: 0."), tapping the sky+shield
  frozen cell shows the same caption in the selected-day box, and the
  cell's accessible name carries it too. No new rows/blocks; captions
  live inside the shipped flame/sheet only.
- Verified in the running game at 390px (sandbox copies only, staged
  trade rows joining the real Dec 17–18 activity, removed after):
  staged Dec 19–23 played days → gold "7 PERFECT" flame, sheet gold
  PERFECT STREAK 7, counted 7 = flame 7, lit Dec 17–23, rule printed
  at sheet bottom, zero clipped text after the header repair. Removed
  the Dec 22 staged day → flame lime 7 (not gold, no Perfect), sheet
  CURRENT STREAK white 7, sky caption naming Tuesday, December 22,
  2026 (Detroit) with freezes left 0, pill "Freeze used this week",
  frozen 22 cell sky+shield, tap showed the matching caption, counted
  7 = flame 7. Unstaged real record: flame 0 faint, current 0, best 2
  (ended Dec 18), counted 0, weekly freeze ready, no freeze caption
  or invented freeze day. No coins moved in any scenario (wallet 0
  throughout). Zero console errors, zero horizontal overflow; the
  only clipped node seen was the pre-existing 1×1 sr-only "Custom
  coin amount" label on Trade. Chart Measure chip still present on
  Trade (upgrade 1 not regressed).
- Open gap attempted (partial-progress quest swap refusal): today's
  board had "Make 5 trades" (target 5); staged to 1 of 5 in sandbox
  and opened Daily quests in-game — the card shows NO Swap button
  (the client only renders Swap at 0 progress), so the refusal text
  cannot be tapped in the UI. Server refusal verified in the action
  sandbox instead: swapQuest(trades_5) → ok:false, "\"Make 5 trades\"
  is already started (1 of 5) — only unstarted quests can swap.",
  reroll still unused and wallet still 0 afterward. Gap remains open
  on the UI side by design; not claimed as observed on screen.
- Honest gap: a real 7-day perfect streak on Kass's own record
  remains unobserved (staged only); his real streak is 0, best 2.
  Production untouched: The Commissioner / Detroit, wallet 0, ledger
  33, BTC 0.02188473, 9 duels, before and after. Nothing deployed.

## Nightly build Dec 23, 2026 — upgrade 3 of 3: League Record Book
- One "Record Book" row on League (between Power Rankings and
  Activity; trophy icon, violet tile, "All-time" pill, no record
  stat on the row so nothing duplicates the book on the League
  screen) opens one sheet of all-time category leaders, derived
  server-side on every read (`getLeagueRecordBook`, read-only,
  writes nothing) from finished duels against Kass only — no
  bot-vs-bot history counted or implied. Categories in spec order:
  biggest pot won (wager + matched escrow; free rooms never
  qualify), best duel score (stamped 0–100 final score, either
  side, win or lose), longest win streak (record-order runs; a
  bot's run walks only its meetings with Kass, like its scouting
  streak; under 2 omitted), closest duel / biggest blowout
  (final-score margins — the one margin every finished duel
  carries, basis printed on the sheet; closest needs 2+ scored
  duels, blowout a gap above zero), most duel wins. Each entry:
  holder avatar + YOU/BOT pill, value, detail, Detroit date
  (streak = run date range; most wins = most recent win), tap
  opens the source duel nested above the sheet — or its Series
  Review when that duel decided its best-of-3 — closing returns
  to the book. Ties list every tied holder as its own row (week-
  awards honesty); unqualified categories are omitted, never
  zero-filled; the footer states the finished count and that void
  + live/open duels are excluded, never counted.
- Verified in the running game at 390px (probe sandbox, real
  record read-only, tap by tap): League → scrolled → Record Book
  row → sheet showed 8 entries, hand-computed from the 8 finished
  duels (void BearTrap duel excluded) and exact on screen:
  Biggest pot won — The Commissioner, 800 coins, Nov 17, 2026
  (400 + 400 vs Nova); Best duel score — The Commissioner, 95.0,
  Nov 17 (95.0–65.0 vs Nova); Longest win streak — The
  Commissioner, 4 straight wins, Nov 17 – Dec 12 (Challenger #1,
  HodlQueen, Nova, HodlQueen in record order); Closest duel,
  tied — The Commissioner 1.4 pts Dec 12 (50.6–49.2 vs HodlQueen)
  and HodlQueen (BOT) 1.4 pts Dec 12 (54.1–52.7); Biggest blowout,
  tied — The Commissioner 50.0 pts Nov 17 twice (80.0–30.0 vs
  Challenger #1, 90.0–40.0 vs HodlQueen); Most duel wins — The
  Commissioner, 5 wins in 8 finished duels, Dec 12. Footer read
  "From 8 finished duels against you … 1 void and 0 live/open
  duels excluded, never counted." Every one of the 8 rows was
  tapped and landed on its correct source duel (pot + best score
  → Nova 95.0–65.0, 800 pot; streak + closest-Kass → HodlQueen
  50.6–49.2; closest-HodlQueen → 52.7–54.1; blowouts → Challenger
  #1 80.0–30.0 and HodlQueen 90.0–40.0; most wins → HodlQueen
  70.8–67.4), closing returned to the book each time. No record
  source duel decided its series, so the Series Review tap path
  was not exercised from the book (code routes deciding-game
  sources there). Zero console errors, zero clipped nodes, audit
  mobile overflow 0. Chart Measure + Perfect Streak upgrades not
  touched.
- Open gaps attempted: (b) Power Rankings opened in-game — ranked
  movement pills are Nova ▲1 (standings #2 → power #1), The
  Commissioner ▲1 (#3 → #2), HodlQueen ▼2 (#1 → #3), hand-checked;
  no ranked "—" movement pill exists on the current record.
  (a) Existing title Series Review opened from Battle: 0–2 vs
  Nova, game scores −7.0/−6.4 and −1.2/+0.1 pts, lap sums −0.6 and
  −1.3, combined −1.9 = summed gap (you −8.2, Nova −6.3) — exact.
  A 3-game (2–1/1–2) series and a no-lap-data series were NOT
  observed: the free Comeback decider of the 1–1 HodlQueen series
  was staged in the probe sandbox only (Run it back · free, sealed
  pick ½ in, sprint live at 1:45 left, HodlQueen leading +2.9 to
  +1.3), but the service restarted mid-sprint and killed the probe
  session before the bell, so neither its Series Review nor (c) a
  Duel Game Review within 10 minutes of a fresh bell was seen —
  named, not claimed. No-lap series would need forcing
  forfeit/no-poll games; not staged.
- Production untouched: The Commissioner / Detroit, wallet 0,
  ledger 33, BTC 0.02188473, 9 duels (1 void), verified before;
  staging was probe-sandbox only. Nothing deployed.

## Nightly build Dec 24, 2026 — Trailing Stop, Chart Drawings v1, Gauntlet Scouting Path
- Step 0 gaps (sandbox only): 31 Order Book live (bid $47,167.49 /
  ask $47,167.50, spread $0.01) — failure state still unobserved,
  gap open. 33 VP values POC $47,129.87 / VAH $47,329.80 / VAL
  $46,701.45 from sheet; gutter-tag pixels still covered by sheet,
  gap open. 25 Power pills Nova ▲1, Commissioner ▲1, HodlQueen ▼2
  hand-checked; no ranked — pill exists, gap open. 44/41: sandbox
  HodlQueen series was 1–0 (not 1–1); staged Game 2 to bell
  (−3.2 vs −5.0, series 2–0); Duel Review fresh replay phase
  observed (gap 41 seen); Series Review 2–0 frame exact (lap sums
  +4.0/+1.8, combined +5.8); 2–1/1–2 and no-lap frames unobserved,
  gap 44 open. 3: alert set +$4.91 above spot in sandbox UI, fired
  and cleared; fire toast not seen (sheets covered screen), gap open.
- Upgrade 1 Trailing Stop (trailing_stops table, server spot,
  ratchet-up-only, claim-once fill, OCO conflict refused both ways,
  dissolve on any position-changing trade): 390px verified — 2%
  trail from $47,309.60 → stop $46,363.41 exact; ratcheted live to
  $46,439.14 at high $47,386.88 exact; bracket-while-trailing
  refused on screen; reload persistence + TS gutter tag; Orders
  sheet manage/cancel; 0.1% trail ratcheted up only; live touch
  filled in sandbox (SELL 0.0219 @ $47,448.74, 1,038 coins =
  round(0.02188473×47,448.74); second sandbox lane @ $47,309.98,
  1,035 coins, stop $47,451.94); no-position refusal on screen;
  manual Close-all dissolved stop with toast note and Orders badge
  cleared (query invalidation fixed after first stale-badge sighting).
  Action sandbox: dip did not lower stop; deleted stop claim
  filled=false.
- Upgrade 2 Chart Drawings v1 (chart_drawings, max 5, time+price
  anchors): 390px verified — ray $47,140.60, trendline
  $47,140.60→$45,119.86, correct across 24H/7D/1M + reload, 6th
  refused with reason, tag-tap delete, list delete/clear-all,
  Measure + scrub still work, no orders/coins moved.
- Upgrade 3 Gauntlet Scouting Path (read-only, real record):
  390px verified — every seeded rival scouted (Nova avg 59.0
  1W–2L Power #1; HodlQueen 52.7 3W–1L #3; PixelPete/BearTrap/
  KasKing/SteadyEddie first-meeting, No history, Provisional);
  path line exact: "QF vs PixelPete — no history yet → SF vs
  BearTrap — no history yet → Final avg 59.0…"; Tale of the Tape
  tap-through landed; countdown/entry unchanged. Live Friday
  bracket state unobserved until Dec 25.
- Production untouched: The Commissioner / Detroit, wallet 0,
  ledger 33, BTC 0.02188473, 9 duels (durable positions 1, duels 9,
  chart_drawings 0 in final audit); all staging sandbox-only.
  Nothing deployed. Zero console errors, mobile overflow 0.

## Nightly build Dec 25 2026

- Upgrade 1 My Levels (Trade): read-only aggregation over existing stores
  (chart drawings, price alerts, limit orders, OCO bracket, trailing stop,
  copied Analyst Setup lines) with live Coinbase spot via existing
  getBtcSpot. No new tables, no coin movement.
- Upgrade 2 Cosmetic Try-On Locker (Profile Customize sheet): preview
  state is sheet-local React state only; buying reuses existing
  buyCosmetic (wallet ledger, equip on buy). Preview never persists and
  no other surface reads it. Collection-set progress counts owned only.
- Upgrade 3 Ichimoku Cloud (Trade): cloudOn/cloudTenkan/cloudKijun/
  cloudSenkou added to the existing indicator-settings JSON (profile +
  chart templates, parsed over defaults, ships off 9/26/52). Computed
  client-side from the same 800 closed Coinbase hourly candles VWAP/Fib/
  Supertrend/ADX use; spans displaced kijun hours forward; forming hour
  excluded. Read My Chart cites it 0-point while on.

## Nightly build Dec 26 2026

- Upgrade 1 Drawing-Cross Alerts (Trade): price_alerts gains
  drawing_id/drawing_kind (migration 0037); a drawing alert IS a
  price-alert row, so it counts in the same max of 3, fires through
  the existing firePriceAlert claim (exactly once), and lists in the
  Alerts sheet / My Levels with a pencil icon. toggleDrawingAlert
  auto-sets direction server-side from live Coinbase spot vs the
  line price now (ray fixed; trendline extrapolated from its
  time+price anchors, never candle index). Watcher crosses on the
  signed spot-minus-line gap flipping. Deleting/clearing drawings
  deletes linked alerts with a stated note. No orders, no coins.
- Verified 390px sandbox click-through: ray above spot $49,365.47
  alert on crossing up (spot $49,004.44 below); ray below
  $47,177.30 crossing down; trendline $44,237.80 (Dec 14 7PM ET) ->
  $49,365.47 (Dec 25 3PM ET) line-now server $49,546.20 at
  05:09:50 UTC = hand math $49,546.17; 3 of 3 used, 4th toggle
  refused with reason in-sheet + feedback banner; toggle off/on in
  My Levels bell; delete drawing deleted its alert (toast note,
  levels 7->5, alerts 3->2); reload persistence (Draw 3 saved,
  Alerts 2 active). Action sandbox: cap refused both ways
  (drawing toggle and plain createPriceAlert), fire claim
  fired=true then fired=false, cascade delete note exact.
  Near-spot ray $49,047.61 alert on crossing up (spot $48,909.50,
  $138 gap) did not cross during the session — fire toast not
  observed in game; claim + toast path verified server-side.
  Probe browser clock ran ~6 min behind server, so client
  line-now read ~$1.93 under the server figure on that trendline.
- Step 0 gaps: 31 Order Book live bid $48,936.56 / ask
  $48,936.57, spread $0.01 — failure state still unobserved, gap
  open. 33 VP POC $49,816.83 / VAH $49,940.33 / VAL $49,281.66
  from sheet; gutter tags still covered by sheet, gap open.
  25 Power Rankings opened: doorway '#1 Nova · 3 ranked, 4
  provisional'; ranked Nova 8 pts ▲1, The Commissioner 7 ▲1,
  HodlQueen 3 ▼2; 4 provisional rows show — rank, 'needs 3
  more finished duels to rank'. Ledger confirmed 33 entries
  ending 0 coins in League season stats. 3/17: no near-spot
  plain alert could be staged with probe center-taps (pin level
  $49,365.47, ~$440 from spot); fire toast not seen, gap open.
- Production untouched: durable chart_drawings 0, duels 9,
  positions 1; Home shows The Commissioner, 0 free coins.
  All staging sandbox-only. Nothing deployed.

- Upgrade 2 Pivot Points (Trade): pivotOn/pivotPeriod added to
  indicator settings JSON (no migration; defaults off/daily, old
  profiles/templates parse-fill). Classic floor P/R1-R3/S1-S3 from
  prior UTC period real Coinbase DAILY candles (daily = prior UTC
  day candle; weekly = prior Mon-Sun UTC week's 7 daily candles,
  strict UTC-midnight coverage or no levels). Daily candles chosen
  over hourly aggregation: Dec 19 17:00 UTC hourly candle missing
  on both Coinbase feeds, daily set complete. Sky Main chip
  Pivot-Daily/Weekly, gear sheet daily/weekly radio + exact levels
  + formulas + UTC-not-Detroit + display-only/no-alerting copy,
  chart lines with exact gutter tags (near-level scale rule),
  legend plain-words read, My Levels 7 rows nearest-first + read
  block; row tap highlights + opens pivot sheet, x turns pivots
  off. Templates/presets name pivot state (presets keep it off).
- Verified 390px sandbox click-through: Setup -> Pivot-Daily on;
  daily tags R3 52,312.54 R2 51,496.93 R1 50,685.11 P 49,869.50
  S1 49,057.68 S2 48,242.07 S3 47,430.25 = hand math from direct
  Coinbase fetch prior UTC day Dec 25 H 50,681.33 L 49,053.90
  C 49,873.28 exact to cent. My Levels spot 48,947.87 read
  between S2/S1 closer S1; rows S1,S2,P,S3,R1,R2,R3 nearest-first.
  Row tap -> pivot sheet; Weekly preview R3 54,338.40
  R2 51,170.15 R1 48,786.50 P 45,618.25 S1 43,234.60
  S2 40,066.35 S3 37,682.70 = hand math prior UTC week
  Dec 14-20 H 48,001.90 L 42,450.00 C 46,402.85 exact; spot
  48,952.17 between R1/R2 closer R1. Save -> reload Pivot-Weekly
  still on (server persistence); toggle off cleared lines/badge.
  Drawing-Cross regression: ray 49,780.92 drawn, bell on crossing
  up (spot 48,934.89), bell off, drawing deleted, Levels empty.
  Zero console errors, no clipped pivot text, no h-overflow.
  Bug caught+fixed in verification: daily fetch limit 21 under
  action min 24 -> 30.
- Production untouched: sandbox-only staging; durable duels 9,
  positions 1, chart_drawings 0 per audit scope; Home
  The Commissioner 0 free coins. Nothing deployed.

## Saved Looks presets (nightly upgrade 3 of 3, Dec 26)

- 3 named outfit presets (avatar + ring + frame + nameplate) as a
  chip row at the top of Profile → Customize / Try-On Locker.
  Defaults "Look 1/2/3", rename ≤16 chars (longer refused plainly
  with the count, never truncated silently).
- Storage: saved_looks table (migration 0038), one row per slot
  1..3, combo stored as equip values. getState profile.saved_looks.
  Actions: saveSavedLook / equipSavedLook / renameSavedLook /
  deleteSavedLook. Equip is one atomic player_profile write.
- A preset saved from a Try-On preview may reference an unowned
  shop piece: it is named "Not owned" on chip + panel, skipped on
  equip (current piece stays, stated in the toast), never grants
  ownership, never charges coins. Ownership stays solely in
  cosmetic_purchases; collection-set progress counts owned only.
  Cosmetic-only: no duel/trade/scoring path reads saved_looks.
  No banner slot (cut by Kass to a separate decision).
- Verified in sandbox at 390px, clicked through: save Look 1
  (fox/teal/default/violet), changed pieces (default nameplate,
  Owl + pink ring), save Look 2, rename 21-char refused then
  "Night Owl", one-tap equip Look 1 restored all four together
  (Profile card + Home banner + League #3 row + Battle VS spot),
  Preview Night Owl on card + close reverts to Fox, Ember-ring
  preview saved as Look 3 shows Not owned and equip skips only
  the ring, overwrite + two-tap delete, reload persistence.
  Zero console errors, no clipped text, no horizontal overflow.
- Production untouched: all staging in sandbox/audit session;
  audit scope durable rows unchanged (cosmetic_purchases 2,
  duels 9, positions 1); equipped loadout/owned cosmetics never
  written outside sandbox. Nothing deployed.

## My Trade Markers on Chart (nightly upgrade 1 of 3, Dec 27)

- Trade chart draws Kass's real BTC fills at exact time + fill
  price: lime B pill below the candle for buys, red S pill above
  for sells, coin amount in the label (e.g. "S 10c"); dot at the
  exact fill point with a stem to the pill. Only fills inside the
  visible candle window draw; markers never join the price scale.
  Pills that would overlap cluster greedily into one "×N" marker
  (same-side keeps B/S, mixed is violet). Open buys (per Coach's
  FIFO open lots) carry OPEN in the label + white inset ring.
- Toggle: "My Trades" row in chart Setup, default on, persisted
  server-side as tradeMarkersOn inside indicator_settings JSON
  (backward-compatible: stored settings without it default on;
  templates/presets carry it). Count badge + plain in-range count
  ("No trades of yours in this 24H range" honest empty).
- Tap a single marker opens that trade's Coach Review; tap a
  cluster opens a "N trades here" list, each row opens its Coach
  sheet. Coach sheet now also shows "Your journal tag" (setup /
  plan / mood / note) when the closing sell is tagged. Markers
  move no coins; while Measure/Draw is armed marker pills dim,
  go pointer-events-none + aria-hidden, so tool taps win (stated
  in the toggle row). Drag starting on a marker scrubs.
- Verified in sandbox at 390px, clicked through: 24H 0 markers,
  7D 0, 1M 3 (Dec 17 105c @46,089.12, Dec 17 20c @46,220.26,
  Dec 19 30c @46,859.07 — all still open, clustered "B ×3 OPEN"
  because their pills overlap at daily spacing); cluster list
  rows hand-checked vs ledger; Buy 30 row opened Coach OPEN
  sheet (+1.50 coins marked, RSI(3) 72 entry). Real Nov sells
  outside every range — no real sell marker visible; sandbox-only
  10c sell staged in probe to observe red "S 10c" above the
  candle, single-tap Coach, journal tag (Dip Buy / Plan followed
  / Calm / note) inside Coach. Toggle off hides, reload keeps
  off (server-persisted), on restores. Scrub pin + Measure tap
  observed with markers on (marker dimmed/inert while armed;
  exact pill-pixel fall-through and drag-from-marker not
  observable with probe ops). Zero console errors, 0px overflow.
- STEP 0 gaps: Gap 31 Order Book live (bid 49,196.25 / ask
  49,196.26 / spread $0.01; failure state still unobserved).
  Gap 33 Volume Profile sheet POC 46,570.88 / VAH 52,353.8 /
  VAL 43,457 (gutter-tag pixels unobservable behind sheet at
  390px). Gap 25 Power Rankings ranked pills (#1 Nova 8 pts,
  #2 Commissioner 7, #3 HodlQueen 3) + unranked "—" pills seen.
  Gap 3/51/48 alert toast still open: probe pin level $49,408
  vs spot ~$49,175 too far to cross in-session and action-sandbox
  alerts never reach the probe DB, so no fire toast observed.
  Gap 44 Series Review 2-1/no-lap not staged (duel caps).
- Production untouched: all staging (sell, journal tag, toggle)
  in sandbox/audit session only; baseline Commissioner/Detroit,
  wallet 0, ledger 33, BTC qty 0.02188473, 9 duels, 9 trades.
  Nothing deployed.

## Market Structure Map (nightly upgrade 2 of 3, Dec 27)

- Trade-only sky MAIN chip "Structure·5" (tap toggles, gear opens
  settings, ships OFF at swing length 5; chip always shows the
  live length). Settings persist server-side as structureOn /
  structureLength (3|5|8) inside indicator_settings JSON
  (backward-compatible: stored settings without them default
  off·5); saved templates + presets carry it (Trend on,
  Momentum/Levels off; on/settings lines name it).
- Math (gear sheet states it exactly): swing high at length N =
  closed hourly candle whose high is strictly higher than the N
  closed hourly candles each side (low mirrors); labeled only
  once its N right-side candles have closed, so labels never
  repaint and the forming hour never counts. HH/HL lime, LH/LL
  red (strictly higher earns HH/HL; equal counts LH/LL); chart
  shows newest in-window labels, max 8, spaced ≥30 units so
  pills never collide at 390px (gear lists last 8 exactly with
  swing + confirmation Detroit times).
- Breaks close-only through the latest unbroken confirmed
  swing (wick ≠ break; broken swing consumed): BOS dashed
  (lime up / red down) with the standing direction, CHoCH
  solid GOLD against it (gold only to distinguish character
  change) flipping direction; last 3 breaks drawn (segment
  swing→break full strength, faint extension to right edge).
  Direction seeds from first agreeing pair (HH+HL / LH+LL),
  else range; after seeding only a close-through break flips
  it. Flip level = pending swing whose close-through flips
  direction (both in a range), sky dotted + FLIP gutter tag,
  % distance in gear/legend/Read plain-words read:
  "Structure: bearish (LH + HL). Flips bullish above $X
  (+Y% from $P). Last break: CHoCH down at $Z on <Detroit
  date>. Structure describes the past; it does not predict."
  Read My Chart cites it (row + 0-point reason) only while on.
  Read-only: no orders, no coins.
- Verified in sandbox at 390px, clicked through: Structure·5
  off → on (LL/LH/HL pills, BOS dashed, CHoCH gold, FLIP
  49,701 tag seen); hand-recomputed from direct Coinbase
  Exchange hourly fetch at N=5 (bearish LH+HL, flip above
  49,701.39, last break CHoCH down 49,089.92 Dec 25, last-8
  labels HL 48,174.48 … HL 48,915.70) and N=3 (bullish LH+HL,
  flip below 48,915.70, CHoCH up 49,520.17 Dec 26, HH
  49,701.39 appears) — screen/gear matched both; changing
  length changed labels/direction/flip. Forming hour excluded
  (799 closed as of Dec 27 12:00 AM ET; labels unchanged while
  forming close moved). Reload persistence on; template
  save (Struct3Test) → toggle off → apply restored on·3;
  Read citation present on, absent off; 1M B ×3 OPEN marker
  cluster renders with Structure on; turn off restores chart.
  Zero console errors, 0px overflow (audit + probe).
- Production untouched: all staging in sandbox/audit session;
  baseline Commissioner/Detroit, wallet 0, ledger 33, BTC qty
  0.02188473, 9 duels, 9 trades; Structure off in production
  (new setting defaults off). Nothing deployed.

## Next Up — Closest Wins (nightly upgrade 3 of 3, Dec 27)

- One Home row under Today in the League: "Next up" + nearest
  goal headline only (+ its % of step left). Sheet lists the
  nearest real unlocks across title shot, Trader Level, season
  milestone, medal tier, division promotion — each exact gap,
  progress bar, % of step left, and its step printed on the row.
  Every number reads the SAME response its home sheet renders
  (getState.titles / getTraderLevel / getSeasonState /
  getPersonalRecords / getDivisionState); no second formula, no
  storage, opening moves no coins/XP. Headline waits until all
  five sources settle so "nearest" is never claimed from a
  partial record; a failed source is named in-sheet, not guessed.
- Closeness = gap ÷ step, smallest first; footer states it
  plainly. Steps: 3-win title shot; current level XP span;
  points between season milestones; medal tier interval (bronze
  from no medal); division 3 finished duels to eligibility, then
  weekly points up to the #2 row (best-5 cap and tie-breaks named
  when they bind). Medal pick = smallest remaining share among
  records with a real gap (none-yet records never compete — no
  gap from an invented zero); Season Points medal skipped while
  the season milestone row stands (same points, no duplicate).
  Longest-run medals state the fresh run that earns the tier,
  never implying a past run extends.
- Absent goals are named under "Not on the list" with the reason
  (belt held / shot earned / top level / season ended or track
  complete / all gold / Diamond top / week closed / on pace to
  promote — hold top-2), earned/on-pace entries still tappable.
  Row taps deep-link: title → Battle title path (Home belt
  strip's doorway); level/season/medal/division → their existing
  sheets nested above Next Up, closing returns to the list.
- Verified in sandbox at 390px, clicked through: Home headline
  "1 more day — Longest play streak bronze medal · 33% left";
  sheet order medal 33% / level 35% / season 90% / title 100% /
  division 100% with bars + steps + footer seen. Every gap
  hand-checked against its source sheet opened same session:
  medal best 2 days, bronze 3, gap 1 (Personal Records "2 days ·
  Bronze 3 · 1 more day"); level 247 XP, 97/150 toward
  Sharpshooter, gap 53 (Trader Levels sheet; 300−247=53, unlock
  Lime Surge frame); season 55 pts, League regular at 100, gap
  45, Day 11/14, 4 left (season sheet "Next: League regular at
  100 pts — 45 to go"); title 0/3, 3 straight vs 2+ rivals or #1
  Power Ranking, Nova (BOT) holds (Battle hero "0 of 3 — Win 3
  more in a row"); division Bronze #1/7, 0 pts, 0 finished, gap
  3 finished (ladder sheet "Quiet week — 0 finished duels (a
  move needs 3)… next up: Silver"). Each row tap landed its
  sheet; each close returned to Next Up (title → Battle, Home
  tab back). Close + reload: headline, wallet 0 free, Level 3 /
  247 XP unchanged. Trade Markers 1M cluster ("3 trades
  clustered", My Trades 3) + Structure·5 chip still present.
  Zero console errors, 0px overflow, no clipped text in sheet.
- Inapplicable-row absence NOT staged live (named unobserved):
  all five goals are genuinely open on the current record, and
  staging an earned shot (3 wagered wins at 0 free coins),
  on-pace division (3 finished duels today), or a finished
  season was not feasible without playing real duels / moving
  the record. Absence reasons are implemented per system above.
- Production untouched: client-only change, all reads existing
  read-only derivations; baseline Commissioner/Detroit, wallet
  0, ledger 33, BTC qty 0.02188473, 9 duels, 9 trades re-checked
  in sandbox before/after. Nothing deployed.

## Dec 28 nightly build (Dec 27 noon picks; Claude bounce blocked at sign-in)

- Upgrade 1 Season 1 Finale + ceremony: finale state in the season
  sheet for the final 48 hours (days_left <= 2 of the stored season
  window; Season 1 Dec 17-30, so Dec 29-30) with a per-second
  countdown to midnight Detroit after end_day, claimed vs
  claimable counts/coins, next-milestone and Veteran-flair gaps,
  plain expiry copy, and a Season 2 preview (Dec 31-Jan 13) that
  starts no rewards before its real start. Seasons now run
  back-to-back (next start = previous end + 1) and unclaimed
  milestones EXPIRE at season end server-side (claimSeasonMilestone
  refuses past end_day; milestone state "expired"); claimed
  coins/flair kept. Close stamps flair/expired counts into the
  archive snapshot; ceremony_seen_at (migration 0039) +
  claimSeasonCeremony make the season-end ceremony exactly-once
  (bookkeeping only, no coins); past-season archive card in the
  season sheet is viewable forever. Verified in-game 390px Dec 28:
  season sheet Day 12/14, 55 pts, 3 days left, finale correctly
  absent, expiry footer present; ceremony/locked-claim refusals
  exact. Finale countdown frame + staged ceremony/archive frames
  NOT observed: finale starts Dec 29 and there is no sandbox
  date-staging action; production/sandbox season dates were not
  mutated. New gap: finale/ceremony/archive/preview frames
  unobserved until Dec 29-31 in the live game.
- Upgrade 2 Head-to-Head Matrix (League): one row ("Head-to-head —
  You lead 1 of 6 rivalries · 2 of 6 rivals met") opens a sheet of
  you vs the 6 BOT rivals (W-L, net coins, streak, last meeting),
  first-meeting rows "No meetings yet", void/live named excluded,
  row tap opens that rival's Tale of the Tape (close returns to
  the matrix). One shared client headToHead() derivation now feeds
  both matrix and Tale. Verified 390px, hand-computed from the 9
  duels: Nova 1W-2L +400 lost-last-2 last Nova won -1.2-+0.1 pts
  Dec 19; HodlQueen 3W-1L +200 won-last-1 last you won 70.8-67.4
  Dec 12; BearTrap no meetings + 1 void excluded; KasKing/
  SteadyEddie/PixelPete no meetings. Nova/HodlQueen/BearTrap taps
  landed on matching Tale figures. No coins/duels moved.
- Upgrade 3 Beat Buy-and-Hold (Home): "Vs holding BTC — Ahead by
  60 coins" row opens a sheet comparing real total coins (free +
  BTC marked at live Coinbase) vs the Season-1-start total
  converted to BTC at the Dec 17 Detroit-midnight Coinbase price
  and held. Server getBuyHoldComparison derives start free coins
  from the ledger (0 free today minus net -95 across 9 entries
  since start = 95), start qty from trades (0.01853361 BTC x
  $44,962.15 = 833), start total 928; both lines charted at each
  Detroit midnight from real Coinbase hourly opens plus the live
  point; verdict, derivation, marking label, and past-does-not-
  predict line printed. Read-only, nothing stored. Verified 390px:
  Ahead by 60 (you 1,056-1,057 vs holding 997 as spot moved),
  chart endpoints match sheet, start price $44,962.15 confirmed by
  direct Coinbase fetch, hold-now 928.3 x live/44962.15 and
  you-now 0.02188473 x live hand-recomputed. No coins moved.
- Step 0 gaps: 31 Order Book live again (bid $48,301.52, ask
  $48,301.53, spread $0.0100) — unavailable/stale state still
  unobserved. 33 Volume Profile POC $48,598.14 / VAH $49,722.63 /
  VAL $48,193.33 (24H, value area 71.3%); sheet still covers the
  chart, gutter-tag pixels unobserved. 25 Power Rankings ranked
  pills: Nova up 1, You up 1, HodlQueen down 2; provisional rows
  show the dash — no ranked dash pill seen, not closed. 3/51/48
  fire toast: price-alert level cannot be pinned near spot in the
  probe (scrub pins center-chart $49,728.74; invoke-sandbox alerts
  do not reach the probe game — separate sandbox copies), drawing
  ray same constraint; trailing-stop fill DID stage in the probe
  sandbox (0.1% trail, stop $48,288.06 ratcheted to $48,314.72,
  filled SELL 0.0219 @ $48,308.62 = 1,057 coins in trade history)
  but the toast auto-dismissed before capture; a second 0.1%
  trail (stop $48,311.22) did not touch in ~90s of polling.
  Toast visual moment still unobserved. 44 Series Review 2-1 +
  no-lap frames not staged: no finished 2-1 series exists and
  staging one means playing a full best-of-3 with an uncontrollable
  outcome. Gaps 6/10 not attempted.
- Production untouched: baseline Commissioner/Detroit, wallet 0,
  ledger 33, BTC 0.02188473, 9 duels, 9 trades, fox/teal/default/
  violet, saved_looks empty — same after (all staging in sandbox
  copies only; the trailing-stop sale and 50-coin rebuy happened
  in the probe sandbox, never production). Nothing deployed.
  Audit: zero console errors, 0px mobile overflow, no clipped
  text at 390px.

## Dec 30 nightly build — upgrade 1: Pattern Rush 60s (Home)

- One Home row ("Pattern Rush" + today's best or "60 seconds ·
  beat your best", +10 XP / Practice chip) opens the rush sheet.
  Rule printed in the sheet and implemented exactly: 12 closed
  hourly candles shown, answer = move from last shown close to
  the close 3 hourly candles later — Up > +0.15%, Down < −0.15%,
  else Sideways. Server deals a shuffled pool (~40 windows from
  four parallel 300-hour Coinbase chunks, windows spaced 30h so
  no shown window can contain another's reveal; top-up chunk if a
  fast reader nears the pool end) into rush_sessions (migration
  0041) and sends only the current 12 shown candles, timestamps
  stripped; each answer returns correctness + that window's 3
  reveal candles with real dates + the next 12 shown. Future
  candles never reach the device pre-tap. Server clock:
  started_at stamped at deal time, answers after expiry + 1.5s
  grace refused (and finish the run), finish exactly-once
  (conditional update), quit scores/earns/updates nothing.
  Practice only, no coins ever; first completed rush per Detroit
  day +10 Trader XP via rush_credits unique day_key, counted in
  computeTraderLevel as "Pattern Rush scored days" (no
  double-count); later rushes labeled practice-only on the row,
  intro, in-run footer, and end screen. Personal/today's best
  derive from completed runs only, persist server-side. Reduced
  motion: reveal is a static swap, verdict in text, clock bar
  transition off.
- Verified in sandbox probe at 390px, clicked through: row →
  intro (rule exact, Scored rush +10 XP) → start (60s, 12
  candles, gold cut, flame 0) → 6 reads, score 2 (reveals seen:
  Correct −2.39% Jan 13 2025 4:00 AM ET $92,978.10→$90,760.43;
  streak flame 2) → late tap after expiry refused, end screen
  2 correct of 6, best streak 2, +10 XP earned, today's/
  personal best 2/2, Run again · practice; Next Up XP gap
  53→43 and Trader Levels 247→257 XP with "Pattern Rush scored
  days +10 XP each · 1 on your record · 10 XP". Second run
  practice-only in footer; quit mid-run closed sheet, bests
  unchanged; reload kept row "Today's best 2 correct" + Practice
  chip and intro bests/last-rush line. Payload check via sandbox
  actions: start returned exactly 12 shown candles, no
  timestamps, no reveal; hand-checked vs direct Coinbase fetch —
  shown window ending Mar 19 2022 close $41,922.53, reveal closes
  $41,887.57 / $41,887.04 / $41,791.78 (Mar 20 2022 07:00–09:00
  UTC), −0.31% = Down, candle-for-candle match. Wallet/position
  untouched in probe (free 0, 0.0219 BTC, bankroll 1,023 at live
  mark). Zero console errors, 0px overflow, no clipped text in
  rush sheet. Natural clock-expiry finish (client timer firing
  at 0 without a tap) not separately observed — the probe page
  timers froze while idle, so expiry was observed via the
  server-refused late tap; the finish action path is the same.
- Step 0 gaps re-attempted in same probe: 54 Season finale
  OBSERVED on final day — Day 14/14, "Final 48 hours — Season 1
  finale" countdown 23h 50m 17s to midnight Detroit after Dec
  30, 55 pts, 2 of 10 milestones claimed, none waiting, next
  League regular 100 pts (45 to go, 25 coins), Veteran flair
  200 (145 short), expiry copy, Season 2 preview Dec 31–Jan 13;
  ceremony did NOT fire before close. 31 Order Book live again
  (bid $48,334.45, ask $48,334.46, spread $0.0100, buys 128.12
  vs sells 126.45 BTC); unavailable state still unobserved. 33
  Volume Profile values observed (24H, 24 closed candles: POC
  $48,071.43, VAH $48,170.89, VAL $47,773.03, value area 71.4%);
  sheet still covers the chart, gutter-tag pixels unobserved.
  25 Power Rankings ranked pills observed (Nova ▲1, You ▲1,
  HodlQueen ▼2); ranked dash pill still unseen (all movements
  nonzero). 3/51/48 fire/fill toast not staged (same constraints
  as Dec 28 — still open). 44 Series Review 2-1/no-lap not
  staged (no finished 2-1 series; duel caps not burned — still
  open).
- Production untouched: all staging/testing in sandbox copies;
  migration 0041 adds two empty tables only. Nothing deployed.

## Chart Note Pins (2026-12-30 nightly upgrade 2 of 3)

- New `chart_notes` table (migration 0042): anchor_t (pinned candle epoch seconds), anchor_price (the close the scrub readout showed), text (player's own words, max 80 chars enforced server-side with the count named on refusal), max 10 notes (11th refused server-side).
- Entry: scrub pin menu "Note" chip beside "+ Alert"; gold pin markers at anchors (rendered only while the anchor is inside the visible window and drawn scale, across 24H/7D/1M); management inside the existing My Levels sheet plus the note sheet (edit/delete).
- Distance % in the note sheet is (anchor − live Coinbase spot) / spot, using the existing `getBtcSpot` read — no new external source. Notes are annotations only: no coins, orders, or scoring path reads them.

## Season 2 Contract — Pick Your 3 Goals (2026-12-30 nightly upgrade 3 of 3)

- New `season_contracts` table (migration 0043): season_id PK, goal_keys JSON (exactly 3, enforced server-side — 2/4/unknown/repeat refused with the count or goal named, nothing saved), saved_at, flair_granted_at. Picks live inside the existing season sheet (no new Home row), reachable during the Season 1 finale / Season 2 preview frames.
- Fixed printed menu with exact targets before picking: Win 5 wagered duels; 10 correct Daily Picks; Close 3 trades green; 7-day play streak; Reach the next Trader Level (printed from the real record — Level 3 Trader 247 XP → Level 4 Sharpshooter at 300 XP, 53 XP gained inside Season 2); Finish a Gauntlet (play a Gauntlet round to a result).
- Lock derives from the stored season window (Season 1 Dec 17–30, 2026 → Season 2 Dec 31, 2026–Jan 13, 2027): picks change freely until Dec 31, 2026 at 12:00 AM Detroit, then lock; post-lock saves refused server-side with the lock reason. Season dates never invented or mutated.
- Progress only from the real in-window record, same derivations: completed wagered duel wins; settled correct Daily Picks on their day_key; Trade Journal FIFO green closes (computeTradeJournal); longest counted-day run (trade/duel days + freeze saves + covered head gap, as Personal Records reads it); Trader Level XP gained in-window (computeTraderLevel with an as-of cutoff — baseline read as of Season 2 day 1, pre-season XP is the starting line and counts 0); completed Gauntlet rounds. Unpicked goals show no progress claim; partial progress stays visible after season end.
- All 3 complete → dated "Contract Kept — Season 2" flair on Profile + one title-history row (event contract_kept), granted exactly once via conditional flair_granted_at stamp. Cosmetic only; no coins move on pick/progress/flair.
- Verified in sandbox probe at 390px, clicked through: Home season row (Day 14/14, finale countdown, Season 2 preview Dec 31–Jan 13) → contract section with all 6 targets + lock date printed; saving 2 picks refused on screen naming the count, saving 4 refused the same; picked 3 (green closes/streak/next level), saved, progress 0 of 3 / 0 of 7 / 0 of 53 XP with "progress starts when Season 2 starts" (existing 5 duel wins, 6 counted streak days, 247 XP count 0); reload kept picks; changed picks before lock (next level → Gauntlet), saved, reload kept new picks (0 of 1 Gauntlet round); Profile showed no Contract Kept flair before 3/3 and wallet stayed 0 free coins. Zero console errors, zero clipped text, 0px overflow.
- Open gaps (not staged, would require mutating season dates or the record): post-lock change refusal at/after Dec 31 12:00 AM Detroit, in-window progress counting during Season 2, and the 3/3 flair + title-history grant. Server paths exist (lock check, in-window derivations, exactly-once stamp) but were not observed live.
- Production untouched: all picks/staging in sandbox only; migration 0043 adds one empty table. Nothing deployed.

## Dec 31 nightly build — combo alerts, coin allocation, Pattern Hunter Archive

- Combo alert (Trade, inside the existing bell sheet, no new chip):
  new `combo_alerts` table (migration 0044). Price level + direction
  AND RSI cross of 30/70 at the RSI period bound at set time (the
  player's live period shown in the set-flow; later chart changes
  never move it). Both conditions must be true at the same
  evaluation — price vs live Coinbase spot, RSI from closed hourly
  candles at the bound period. A combo counts inside BOTH existing
  caps (price max 3 and indicator max 3, no raise; the price/
  indicator/drawing creates count combos too). Rows show both
  conditions, bound period, and honest per-condition met/not-met
  state with live values. `fireComboAlert` re-verifies both
  conditions server-side from fresh Coinbase reads before deleting
  the row (exactly-once claim; deleted combo never fires; not-both
  or feed-down leaves it armed). No order, no coins.
- Where your coins are (Home): tapping the hero coin total opens
  the allocation sheet — free / BTC position (qty, coins at cost,
  live coin value at Coinbase spot, unrealized) / own coins in
  live duels (wager + own bounty escrow). The hero total now
  includes escrow and marks the position at the live spot (same
  `getBtcSpot` read as the watchers; stored price until it lands,
  labeled), position slice rounded to 0.1 coin, so the printed
  slices reconcile exactly to the hero with as-of time printed.
  Slice taps: position → Trade, escrow → Battle, free → Road Back
  under 100 (quests at 100+). Zeros shown as zero.
- Pattern Hunter Archive (inside the existing Hunter sheet, no new
  Home row): last 14 past Detroit days. Played days read stored
  rows exactly (reveal shows the original answer); never-played
  days are generated from that day's seed as of its Detroit close
  and labeled not played, no original invented. Practice only:
  the answer action writes nothing — no coins, XP, streak, quest,
  or season credit — and future candles are withheld until the
  practice answer, same as live Hunter. PRACTICE / ARCHIVE chip on
  every frame; quit mid-round records nothing.
- No new external source: live spot and hourly candles are the
  existing free Coinbase public APIs already documented above.

## Jan 1 2027 nightly build — Year in the League, Donchian Channels, Trader Skills

- One shared read-only server derivation `loadRecordYear` +
  action `getRecordYear` feeds both Year cards and Skills bars.
  It reuses existing formulas only: `derivePersonalRecords`
  verbatim, `computeTradeJournal` FIFO walk (all slices),
  `rushBests`, `computeSeasonPoints` + stored Season 1 row,
  `computeStreak(ctx, false)`, Receipts title-moment filter
  (title ≠ season, event ≠ opened, to/from kind = "you"). It
  never settles picks, never calls `ensureSeasons`, writes
  nothing, pays no coins/XP. No migration.
- Year in the League 2026 (Home row through Jan 31, 2027, then
  archived via gold button on Season 1 archive card): swipeable
  story cards from the real record only, window "since you
  joined · Nov 2026" (joined_day_key 2026-11-13). Cards with no
  real event omitted, never zero-filled: on the real record 7
  cards (duels 5–3, biggest pot 800 / best score 95.0 vs Nova
  BOT, title shot 0–2; streak 2-day Dec 17–18, Perfect-days
  line omitted at 0; Daily Pick 1/1 +10; Pattern Hunter 2/10,
  best day 1/3, Rush line omitted at 0 completed runs; trades
  9, 4 closed, best Coach grade C 47/100 via existing
  coachGrade/receiptTradeGrade; Season 1 55 pts, 2/10 claimed,
  25 kept, 8 expired; title-moments card omitted, none exist).
  Final card shares via existing Share Card copy/device-share;
  nothing auto-posted. Read-only.
- Donchian Channels (Trade, sky MAIN chip DC·N, ships off,
  default period 20, adjustable 5–100, persisted in indicator
  settings JSON so Templates/presets carry it): upper = highest
  high, lower = lowest low, mid = average over prior N CLOSED
  Coinbase hourly candles from the existing 800-candle hourly
  fetch; forming candle excluded, no repaint. Exact-cent gutter
  tags DC HI / DC LO, legend states upper/mid/lower/position/
  width. Gear sheet plain-words read (inside / new N-hour high /
  new low, distance % to each edge, width %) — range facts,
  never a promise. Read My Chart cites it at 0 points only
  while on. Hand-checked vs direct Coinbase fetch: period 20
  upper 51170.28 / lower 48800 / mid 49985.14 / width 4.74%;
  period 10 upper 49656.21 / lower 49020.40 / mid 49338.31 /
  width 1.29% — exact both times; label, reload persistence,
  template save/apply restore, Read citation on/off all
  observed in sandbox probe at 390px.
- Trader Skills (Profile row → sheet): five tappable bars from
  printed real counts with threshold ladders shown — Dueling
  (finished duels 1/5/10/25/50), Chart Reading (Hunter correct
  1/5/10/25/50), Discipline (plan-followed 3/5/10/20/40, locked
  below 3 tagged closes, same gate as Journal), Timing (correct
  picks 1/3/5/10/20), Consistency (best play streak
  2/3/7/14/30). No composite rating, no percentile vs bots, no
  coins/XP. Each bar tap opens its source (Battle / Pattern
  Hunter / Journal / Daily Pick / streak calendar). Discipline
  locked at 0/3 on real record; unlocked at exactly 3 tagged
  closes staged in sandbox only (2 plan-followed of 3).
- Step 0 gaps attempted in sandbox: 54 ceremony fired once
  (55 pts, 2/10, 25 kept, 8 expired), reload no re-fire,
  archive card + Year button opened; 59 Contract locked with
  no picks saved ("no contract to track"), Season 2 at 0 pts —
  in-window counting still unobserved, nothing to count; 31
  Order Book live (best bid ~$49,109.80, best ask $49,109.81,
  spread $0.01), failure state still open; 33 Volume Profile
  values seen (POC $49,179.17, VAH $50,750, VAL $48,800, value
  area 76.6%), gutter tags occluded by sheet, not visually
  confirmed; 25 Power Rankings pills seen (▲1 Nova, ▲1
  Commissioner, ▼2 HodlQueen, provisional dash); 3 combo-alert
  fire toast observed ("Combo alert — BTC $49,087.44 is at or
  below $60,000.00 AND RSI(3) is 27.8, at or below 70…"),
  51 trailing-stop and 48 drawing-cross toasts still open;
  44 Series Review only 0–2 exists, 2–1 still open.
- Production untouched: profile The Commissioner/Detroit,
  wallet 0, ledger 33 rows, BTC 0.02188473, 9 duels, 9 trades,
  DC ships off at period 20. Sandbox-only staging: ceremony
  claimed, DC period 10 then off, template "DC check", 3
  journal tags, one combo alert set and fired. Nothing
  deployed. No new external source: Coinbase hourly candles
  already documented above.
