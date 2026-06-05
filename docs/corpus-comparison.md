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
