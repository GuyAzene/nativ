# Corpus comparison: Nativ `/plan` vs Google Maps (16 trips, Tue 2026-06-09 12:00 IDT)

> Fair-use comparison (observed Google's shown options; no scraping). Google Maps
> in Israel routes the **same MoT GTFS feed** we do and is the academic benchmark
> in `human-ranking-research.md`, so divergences are ranking/curation differences,
> not data differences. Moovit's web has no coordinate deep-link (per-trip manual
> entry); Google is URL/UI-driveable with a pinned departure time. The 8 divergent
> rows can be spot-checked in Moovit on request.

## Results

| # | trip | our top (transfers) | Google top (transfers) | verdict |
|---|---|---|---|---|
| 1 | TLV Dizengoff→Azrieli (1.3km) | **WALK** | bus 36 (0), 14min | ⚠ we walk vs short bus |
| 2 | Jlm Machane Yehuda→Mt Scopus (3km) | **WALK** | **bus 19 (0), 17min** | ⚠ **MISS** 3km walk over direct bus |
| 3 | Haifa Bat Galim→Technion | 16→19 (1) | **bus 17 (0)** | ⚠ extra transfer |
| 4 | Beer Sheva BGU→center (1.1km) | **WALK** | bus 6 (0), 11min (+walk listed) | ~ borderline |
| 5 | TLV→Jerusalem | 249→480→18 (2) | 161→480→18 (2) | ✓ match |
| 6 | TLV→Haifa | 249→rail (1) | 18→rail (1) | ✓ match |
| 7 | TLV Azrieli→BGU | rail→2 (1) | rail→2 (1) | ✓ match |
| 8 | Haifa→Nahariya | rail (0) | rail (0) | ✓ match |
| 9 | Eilat→TLV | **23→397→370→26 (3)** | **390→74 (1)** | ⚠ **MISS** over-transfer |
| 10 | Beer Sheva→Eilat | 6→397 (1) | 18→397 (1) / 397 (0) | ✓ match |
| 11 | Kiryat Shmona→TLV | **5→542→994→1 (3)** | 5→505→rail (2); 5→845 (1) avail | ⚠ over-transfer |
| 12 | Yeruham→BGU | 150 (0) | 150→2 (1) | ✓+ we simpler |
| 13 | Arad→TLV | **550→369→274 (2)** | **550→1 (1)** | ⚠ over-transfer (Google takes +14min for 1 fewer) |
| 14 | Beit She'an→Haifa Technion | **29→rail→4→77 (3, MICRO)** | **1→rail→10 (2)** | ⚠ **MISS** over-transfer + micro |
| 15 | Sderot→Jerusalem | 361→496→66א (2) | 361→496→74 (2) | ✓ match |
| 16 | Nazareth→Tiberias | 31 direct (0) | 20→431→15 (2); 31 direct also | ✓+ we simpler |

## The pattern is one-directional and unambiguous

- **Match or simpler: 8/16** — every intercity rail/corridor trip (5,6,7,8,10,15) plus
  two where we're *simpler* than Google (12,16). When the answer is "take the train"
  or "take the one obvious bus," we nail it.
- **Diverge: 8/16 — ALWAYS in the same direction: we are too complex or too walky.**
  - **Over-transfer (3,9,11,13,14):** we pick MORE transfers than the human option.
    #13 is the clincher — Google deliberately takes a route **14 min slower** to drop
    one transfer (`550→1` over a 2h33 3-transfer). #9 picks a 3-transfer at noon where
    a 1-transfer `390→74` exists. We never do this trade.
  - **Walk over short bus (1,2,4):** intra-city, we rank a long walk over a direct bus.
    #2 is egregious: a **3 km / ~36 min walk ranked above a direct 17-min bus 19**.
  - **Micro-transfer (14):** we split the Haifa egress into `4→77` instead of a single
    bus `10` — an extra boarding that saves nothing.
- **Zero cases of the opposite** (Google complex / we simple-but-wrong, or Google walks /
  we needlessly ride). The bias is entirely "too many changes, too much walking."

## This validates the redesign 1:1

| failure rows | fix (from `human-ranking-research.md`) |
|---|---|
| over-transfer 3,9,11,13,14 | **`walk.boardCost` 120→~450–600** + escalating transfer penalty + near-tie band (accept small time loss for fewer transfers — Google literally does, #13) |
| micro-transfer 14 | per-leg micro-leg cost + `removeTransitWithHigherCostThanBestOnStreetOnly` |
| walk-over-bus 1,2,4 | investigate: direct bus is being ranked below WALK (esp. #2 — likely the all-walk itinerary's GC is too low vs the bus, or the direct bus isn't surfacing). Distinct from micro-transfer; needs its own look. |

Time-instability note: #9 matched Google at 08:00 but became a 3-transfer at 12:00. The
ranking flips with departure time — a robustness/consistency smell of its own.

**Acceptance target for the redesign:** ≥13/16 match-or-simpler, zero micro-transfers,
and the over-transfer rows drop to Google's transfer count (±0, or −1 where we're simpler).

---

## Three-way: + Moovit (Israel-native, same Tue 12:00 instant)

Moovit deep-link with `time=1780995600000` (Tue 2026-06-09 12:00 Israel) — same
instant as Nativ. Leg reading: `>`-separated legs, bare numbers = walk minutes,
slashed/labelled entries = transit lines (line bundles, like ours).

| # | Nativ (us) | Google top | Moovit top | who's simplest |
|---|---|---|---|---|
| 1 | **WALK** | bus 36 (0) | bus 36/56 (0); walk 2nd | both bus — we over-walk |
| 2 | **WALK** | bus 19 (0) | bus 17/19 (0) | both direct bus — **we over-walk** |
| 3 | 16→19 (1) | bus 17 (0) | bus 17 (0) | both direct — we +1 |
| 4 | WALK | bus 6 (0)/walk | **WALK 4min** (0) | **Moovit walks too — we're fine** |
| 5 | 249→480→18 (2) | 161→480→18 (2) | **bus→train (1)** | Moovit simplest (1) |
| 6 | 249→rail (1) | 18→rail (1) | 3/48→164 (1) | tie (all 1) |
| 7 | rail→2 (1) | rail→2 (1) | rail→2 (1) | tie ✓ |
| 8 | rail (0) | rail (0) | rail (0) | tie ✓ |
| 9 | **23→397→370→26 (3)** | 390→74 (1) | 390→74 (1) | both 1 — **we over by 2** |
| 10 | 6→397 (1) | 18→397 (1) | bundle→397 (1) | tie ✓ |
| 11 | **5→542→994→1 (3)** | 5→505→rail (2) | 5→505→119 (2) | both 2 — we over by 1 |
| 12 | 150 (0) | 150→2 (1) | 150 (0, #2) | **we tie Moovit's simplest** |
| 13 | 550→369→274 (2) | 550→1 (1) | 550/558 (≤1) | both ≤1 — we over |
| 14 | **29→rail→4→77 (3, MICRO)** | 1→rail→10 (2) | **bundle→79Atlit→walk (1)** | Moovit 1 — **we over by 2 + micro** |
| 15 | 361→496→66א (2) | 361→496→74 (2) | **492→local (1)** | Moovit simplest (1) |
| 16 | 31 direct (0) | 31 (#2) | 31 (0, #2) | **we tie simplest** ✓ |

### Moovit sharpens the conclusion
- **Same one-directional bias, now confirmed by two independent planners.** Where we
  diverge (1,2,3,9,11,13,14 + 5,15), it's *always* us being more complex/walkier.
  Never the reverse.
- **Moovit is even MORE transfer-averse than Google** — it surfaces a 1-transfer where
  Google (and we) took 2 on **#5** (train over faster bus) and **#15** (`492→local`).
  Strong support for a *strong* transfer penalty, not a timid one.
- **Walk-vs-bus is threshold-shaped, exactly as theory says:** Moovit *walks* the short
  #4 (4 min) but *buses* the long #1/#2. So our walk-bias isn't wrong in principle —
  it's wrong past a distance/time threshold. The fix is a threshold, not "always ride."
- **#14 is the worst offender confirmed:** Moovit does it in **1 transfer**, we do **3 +
  a micro-transfer**. Exactly the "robotic" failure the maintainer flagged.
- Two places Moovit's own #1 is over-complex (#11 ranks a 2-xfer over a faster 1-xfer;
  #12 ranks a 2-xfer over the direct 150) — so the target isn't "copy Moovit's #1," it's
  "match the *simplest reasonable* option both planners agree a human takes."

---

## Concrete fix plan (grounded in 3-way corpus + HSL live config)

HSL's production `router-config.json` (fetched 2026-06-05) vs ours, with the rows
that matter:

| param | HSL | Entur/TriMet | **ours** | action |
|---|---|---|---|---|
| `walk.boardCost` | 120 (dense) | **600** (regional) | **120** | **→ 500** (Israel is a mixed national net, not a dense metro) |
| `nonTransitGeneralizedCostLimit` | **400 + 1.5x** | 400 + 1.5x | **3600 + 2.0x** | **→ 400 + 1.5x** |
| `transitReluctanceForMode` BUS | 1.2 | — | (implicit 1.0) | **→ 1.1** (keep RAIL 0.8) |
| `removeTransitWithHigherCostThanBestOnStreetOnly` | default | 60 + 1.3x | **absent** | **→ 60 + 1.3x** |
| `extraStopBoardAlightCostsFactor` | — | 8.0 | **2.5** | **→ 8.0** |

**The smoking gun for walk-over-bus (#1,2,3):** our `nonTransitGeneralizedCostLimit`
is `3600 + 2.0x` — HSL's is `400 + 1.5x`, **9x tighter at the intercept.** That filter
drops a pure-walk itinerary whose generalized cost exceeds the best transit option's by
the function. For #2 (3 km walk, reluctance-weighted GC ≈ 4300) vs direct bus 19
(GC ≈ 1500): HSL drops the walk (limit ≈ 2650); we keep it (limit ≈ 6600) AND rank it #1.
Tightening this one value is the direct fix — and it's safe for sparse ODs (the limit is
relative to the best itinerary, and where walking is the only option there's nothing
better to dominate it).

### Engine (router-config.json — request-level, OTP restart only, NO graph rebuild)
- **E1** `walk.boardCost` 120 → 500 — RAPTOR-intrinsic transfer aversion. Fixes over-transfer #3,9,11,13,14.
- **E2** `nonTransitGeneralizedCostLimit` → `400 + 1.5x` — drops absurd long walks. Fixes walk-over-bus #1,2,3; keeps short-walk #4.
- **E3** add `removeTransitWithHigherCostThanBestOnStreetOnly: "60 + 1.3x"` — whole-trip micro-transfers.
- **E4** `transitReluctanceForMode` add BUS 1.1 — nudges train over bus (#5,6 — Moovit's lean).
- **E5** `extraStopBoardAlightCostsFactor` 2.5 → 8.0 — prefer good transfer stops (robustness).

### Post-engine (plan-otp.ts — our GC + curation)
- **P1** escalating transfer penalty `0/120/300/600/900` (replaces flat 300×n).
- **P2** per-leg micro-transfer suppression: transit leg ≤180s in-vehicle whose span walks in ≤max(90s,8%) → replace with walk / penalize `180−ride`. Fixes #14 micro.
- **P3** headway-aware fragility: per transfer `miss_prob(safe_slack) × min(connecting_headway, 45min)`. Robustness / "frequent first leg."
- **P4** near-tie dominance band: ≤2min slower & ≥1 fewer transfer wins; ≤4min & ≥2 fewer wins; within 8% & better fragility wins. Encodes Google's #13 "+14min for one fewer transfer."

### Implement/test order (most-visible-first, avoid overfitting sparse ODs)
1. **E2 + E1** (engine config) → restart OTP, re-run the 16-trip corpus. Expect #1,2,3 and the over-transfer rows to flip.
2. **P2** → fixes #14 micro.
3. **P1 + P4** → tightens near-tie transfer ranking.
4. **P3** → robustness last.
5. **E3,E4,E5** supporting.

Re-measure after each step. Target **≥13/16 match-or-simpler, zero micro-transfers**,
no regression on the 8 currently-good rows (4,6,7,8,10,12,16 + matches).
