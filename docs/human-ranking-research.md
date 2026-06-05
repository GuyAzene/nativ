# Human-centric trip ranking — research + redesign direction

> 2026-06-05. Grounds the move away from "robotic" shortest-time ranking toward
> transfer-averse, robust, simple journeys. Pairs with `walk-vs-service-ranking.md`.

## The core finding: we (and OTP2) under-penalize transfers

OTP2 is **transfer-neutral by default** (`transferPenalty: 0`); the only cost of a
transfer at defaults is the wait it adds, weighted equal to in-vehicle time. That
is *exactly* why a 4-transfer route can beat a 1-transfer one on a 2-min saving.
But the choice literature is emphatic: **a transfer is worth ~5–20 minutes of
in-vehicle time**, not just the wait.

| source | transfer ≈ IVT-min |
|---|---|
| Guo & Wilson (MBTA, n=3140, binary logit) | **~9.5** walking-min (range 2.3–21.4, driven by transfer attributes) |
| Alger 1971 | 4.4 (subway-subway) – 49.5 (bus-bus) |
| Wardman/Hine/Stradling 2001 (UK) | 4.5 / 8.3 / 8 |
| CTPS Boston 1997 | 12–15 |

Refs: <https://ocw.mit.edu/courses/1-201j-introduction-to-transportation-systems-fall-2006/71523b04091243dede719c1e3e9fc446_lect9.pdf>

## Transfer disutility is structured, not a flat sum

- **Depends on the connecting line's HEADWAY** and how time splits across
  access/transfer/wait — so weight components separately and add a
  **headway-aware** term (Schakenbos et al. 2016, Transport Policy 46:72-81,
  n>1145). This is the math behind your "board whichever of 24/25/125/126 comes
  first" intuition: a high-frequency first leg makes the trip *robust*.
  <https://www.sciencedirect.com/science/article/abs/pii/S0967070X15300743>
- **U-shaped in transfer time, optimum ≈ 8 min.** Both very tight connections
  (missed-connection risk) and long waits are worse. So **minimal slack must NOT
  be rewarded as strictly faster/better** — and "most riders don't mind waiting
  ~10 min" is confirmed, not a guess.

## The micro-transfer bug is a known OTP issue

OTP issue **#3331** describes our exact pathology — *"walk 120m + ride one stop +
walk 200m"* vs a direct walk. OTP's fix is the filter
`removeTransitWithHigherCostThanBestOnStreetOnly` (default cost `1m + 1.3 t`),
which drops a transit itinerary that barely beats walking — **but only when a
street-only baseline exists** (a `directMode: WALK` search is run).
Caveat for us: that filter compares the **whole** itinerary to the **whole** walk,
so it catches "the entire trip ≈ walking" but NOT an **egress** micro-transfer
(train → 1-min bus → 7-min walk) where walking the *whole* TLV→Haifa trip is 3h.
The egress case needs a **per-leg** post-engine rule.
<https://github.com/opentripplanner/OpenTripPlanner/issues/3331>

## Redesign direction (grounded, replaces the ad-hoc thresholds)

1. **Strong transfer penalty.** Set OTP `transferPenalty` and our post-engine
   per-transfer cost so a transfer ≈ 5–10 in-vehicle minutes (~300–600 s). A
   4-transfer route must then save ~25–40 min to beat a 1-transfer one — it won't.
2. **Headway-aware connection-risk.** Penalize a transfer onto a low-frequency
   line (missed-connection risk grows with the connecting headway); a frequent
   first leg lowers a trip's effective cost. Encodes "robust vs clockwork."
3. **Micro-transfer suppression (per-leg).** Drop a short transit leg whose
   (board + ride + alight overhead) doesn't beat *walking that leg's span* by a
   real margin — replace it with the walk. Kills train→1-min-bus→7-min-walk.
4. **U-shaped transfer time.** Stop treating minimal slack as best; target ~5–10
   min; don't reward sub-safe connections.

## Validation methodology (the part we were missing)

Stop tuning against one OD. Build a **reference corpus** of real trips, pull
**Moovit + busnearby** results for each (fair-use *comparison*, not scraping —
look at what they show, don't ingest their data), and measure our output against
theirs:
- **Transfer-count parity** — do we show the same #transfers Moovit's top options do?
- **Micro-transfer absence** — zero "1-min ride sandwiched in walks."
- **Top-option agreement** — does our #1 match one of their top 2–3?
- **Robustness** — do we avoid fragile low-headway connections they avoid?

Tune the four levers above to MAXIMIZE corpus agreement, not to fix a single query.

---

# Three-research synthesis (2026-06-05)

Ran the same prompt through three independent agents (one GitHub-only, one
literature-first, one production-config-first). They **converge**, and together
they give production-grounded numbers + a concrete curation formula. This section
is the actionable spec; the sources are Entur `otp2int`, HSL/Digitransit, TriMet,
and the choice literature above.

## Production `router-config.json` values (the "allowed envelope")

| param | HSL (dense) | Entur (regional) | TriMet | **ours now** | takeaway |
|---|---|---|---|---|---|
| `walk.boardCost` | 120 | **600** | 600 | **120** ⚠ | **our biggest gap.** 600s ≈ 10-min boarding cost is what makes RAPTOR *intrinsically* prefer fewer transfers. We're at 2 min. |
| `transferPenalty` | 0 | 0 | 0 | 300 | prod carries aversion via boardCost, not this. Ours is fine. |
| `waitReluctance` | 0.95 | 1.0 | 1.0 | **0.95** ✓ | <1.0 = "platform wait is tolerable." Matches our domain + the "don't mind waiting 10 min" finding. **Do NOT raise to 1.5** (one agent suggested it; conflicts with the U-shape + our rail-platform reality). |
| `transferSlack` | 1m30s | 2m | 2m | **2m** ✓ | fine. |
| `transitReluctanceForMode` | BUS 1.2 / RAIL 0.95 | — | — | RAIL 0.8 ✓ | we favor rail harder than HSL. Good. Could add BUS 1.1. |
| `transitGeneralizedCostLimit` | 600+1.5x | 900+1.5x | 15m+1.5x | **600+1.4x** ✓ | already tight like prod. Good. |
| `nonTransitGeneralizedCostLimit` | 400+1.5x | — | 400+1.5x | **3600+2.0x** ⚠ | ours is loose; tighten toward `400+1.5x`. |
| `removeTransitWithHigherCostThanBestOnStreetOnly` | — | — | **60+1.3x** | **MISSING** ⚠ | the canonical micro-transfer filter (OTP #3331). We don't have it. Add `60+1.3x`; our `maxDirectStreetDurationForMode WALK 2h` already runs the street baseline it needs. |
| `extraStopBoardAlightCostsFactor` | — | 8.0 | 8.0 | **2.5** | raise toward 8.0 (stronger preference for good transfer stops; needs GTFS transfer priorities, which the MoT feed may lack — verify). |
| `minSafeWaitTimeFactor` | 5.0 | 5.0 | 5.0 | **5.0** ✓ | good. |

## Post-engine curation formula (all three propose the same shape)

`score = otp_gc + transfer_penalty + fragility + micro_leg + complexity − bundle_bonus`

- **Escalating transfer penalty** (not flat): `0 / +120 / +300 / +600 / +900` for
  0/1/2/3/4+. We currently use flat `300 × transfers` (= 0/300/600/900). Close, but
  make it escalate so the *first* transfer is cheap and the *fourth* is brutal.
- **Fragility (headway-aware connection risk) — WE DON'T HAVE THIS.** Per transfer:
  `fragility = miss_prob(safe_slack) × min(connecting_headway, 45min)`, with
  `safe_slack = scheduled_slack − walk_between − board/alight_slack`,
  `min_safe = max(transferSlack, 3min)`, and piecewise miss-prob
  `0.05 / 0.20 / 0.45 / 0.75` at slack ratios `≥2× / 1.5–2× / 1–1.5× / <1×`.
  → a tight handoff onto an hourly line becomes a huge regret; a tight handoff onto
  a 5-min corridor stays cheap. This is the math for "robust frequent leg." Mirrors
  `melbourne-cartogram` (adds target-route headway to transfer edges).
- **Micro-leg (per-leg micro-transfer) — WE DON'T HAVE THIS.** If a transit leg's
  in-vehicle time ≤ 3 min AND walking it adds ≤ max(90s, 8% of trip), add
  `180 − in_vehicle_sec` (1-min ride → +120, 3-min → +0). Soft, relative — kills the
  Haifa egress 1-min-ride without deleting genuinely-needed short legs in sparse areas.
- **Bundle bonus — WE ALREADY HAVE THIS** (Spiess-Florian `1/Σ(1/hᵢ)`). All three
  independently re-derived it. Keep.
- **Near-tie "band of indifference" dominance** (we have only partial dominance):
  A wins over B if A is ≤2 min slower with ≥1 fewer transfer; or ≤4 min slower with
  ≥2 fewer; or within 8% with better fragility; or a frequency bundle vs a brittle
  same-legs chain unless >3 min slower.

## What we already do right (do NOT regress)
Spiess-Florian bundles · rail mode bias (RAIL 0.8) · wait inversion / `waitReluctance 0.95` ·
per-mode board/alight slack · tight `transitGeneralizedCostLimit` · CV reliability term ·
convex access-walk penalty · 6-card cap (≈ "3 primary + drawer").

## The five concrete gaps (ranked)
1. **Engine `walk.boardCost` 120 → ~450–600** — the single biggest fix; RAPTOR-intrinsic transfer aversion.
2. **Add `removeTransitWithHigherCostThanBestOnStreetOnly: "60 + 1.3x"`** — engine micro-transfer filter.
3. **Post-engine fragility cost** (headway-aware connection risk) — the "robust vs clockwork" term.
4. **Post-engine per-leg micro-leg cost** — the egress 1-min-ride bug.
5. **Escalating transfer penalty + near-tie dominance band** — stop a 4-transfer beating a 1-transfer on seconds.

Order to tune (per the GitHub-only agent, matches OTP's own dev history): micro-leg
suppression → escalating transfer penalty in the near-tie band → fragility → bundle
grouping. Fixes the most visible UX failures first without overfitting sparse ODs.
