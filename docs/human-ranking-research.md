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
