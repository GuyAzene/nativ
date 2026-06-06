# Research prompt — Nativ routing quality vs busnearby / Moovit / Google

> Copy everything below the line into another AI tool. It is self-contained.

---

You are a transit-routing expert. I run **Nativ**, an Israeli journey planner built on
**OpenTripPlanner 2 (OTP2 / RAPTOR)** plus a deterministic post-engine curation layer
in TypeScript, over the Israel national GTFS feed and a Geofabrik
Israel-and-Palestine OSM extract. I benchmark against three production apps:
**busnearby** (which is ITSELF an OTP2 deployment for Israel — same engine as me, so
the cleanest comparison), **Moovit**, and **Google Maps**. I keep producing worse or
thinner results than all three and need you to find the systematic causes and propose
concrete, non-band-aid fixes.

## My architecture
1. OTP2 returns up to 40 itineraries (`searchWindow 2h`).
2. A TypeScript layer (Bun/Hono) curates them into "cards":
   - aggregate by an asymmetric key (board by `parent_station`, alight by `stop_id`);
   - recover high-frequency **parallel-line bundles** OTP's Pareto prunes, via a
     Spiess-Florian "attractive set" computed from GTFS in Postgres (board-the-first-of
     `24/25/125/126 -> 347`); combined wait = `1/Σf` with a CV-corrected
     `E[W]=(H/2)(1+CV²)`;
   - merge parallel destination lines on the egress leg into one card;
   - enrich each card with parallel lines OTP pruned (Postgres lookup);
   - filter: drop pointless 1-stop mid-journey hops, far-future departures (>60min),
     arrival-dominated cards (another arrives >=20min earlier, no more transfers/walk),
     absurd single walks (>23min) when a low-walk alternative exists;
   - rank by generalized cost; cap to ~7.

## My OTP `router-config.json` (key knobs)
```json
{ "routingDefaults": {
  "numItineraries": 40, "searchWindow": "2h",
  "walk": { "speed": 1.25, "reluctance": 2.0, "boardCost": 500 },
  "waitReluctance": 0.95, "transferSlack": "2m", "transferPenalty": 300,
  "transitReluctanceForMode": { "RAIL": 0.8, "SUBWAY": 0.8, "BUS": 1.1 },
  "accessEgress": { "maxDuration": "50m" },
  "itineraryFilters": {
    "transitGeneralizedCostLimit": { "costLimitFunction": "600 + 1.4 x", "intervalRelaxFactor": 0.4 },
    "nonTransitGeneralizedCostLimit": "400 + 1.5 x",
    "removeTransitWithHigherCostThanBestOnStreetOnly": "60 + 1.3 x",
    "groupSimilarityKeepOne": 0.99, "groupSimilarityKeepThree": 0.95,
    "filterItinerariesWithSameFirstOrLastTrip": false } } }
```
## My generalized-cost weights (post-engine ranking)
IN_VEHICLE 1.0, WALK 1.75, INITIAL_WAIT 1.0, TRANSFER_WAIT 0.7 (deliberate inversion:
platform wait for scheduled rail is low-anxiety), escalating transfer penalty
350/900/1700/2600 cumulative, MODE_FACTOR rail 0.85 / bus 1.0.

## The benchmark data (all trips: Sunday 2026-06-07, depart 09:44, Israel time)
Notation: `w8`=walk 8min, `BUS[90]`/`RAI[108]`=transit leg, `x2`=2 transfers.

**T1 Jabotinsky->Haifa port (32.088813,34.779313 -> 32.819187,35.000312)**
- busnearby: `61->w6->RAI[108]->w8` arr **11:24**; also `90->RAI[108]->w8` 11:24; `90->RAI[160]->w8` 11:57
- Moovit: `55/61->RAI[160]->w6` arr **11:43** (leaves 9:59/10:07/10:14); `90->910->1` 12:09
- Nativ: `90->RAI->w8` arr **11:43** (1 card only)

**T1r Haifa port->Jabotinsky**
- busnearby (8 cards): all `w8->RAI[...]->w4->BUS[189|48]->w5`, best arr **11:24**
- Nativ (2 cards): `w8->RAI->BUS[2]` 11:32; `w8->RAI->BUS[48]` 11:46

**T2 Jabotinsky->Reichman university (-> 32.175938,34.837812)**
- busnearby: `66->347->w8` **10:27**; `90->347->w8` 10:39; `90->34` 11:20
- Nativ: `125->347` **10:26**; `90->39` 10:42; `608->347` 10:30; `66->347` 10:45

**T2r Reichman->Jabotinsky**
- busnearby (8): `347->125`, `531->48`, `347->608`, `347->126`, `33->48`, ...
- Nativ (2 only): `347->24`, `347->608`

**T3 RamatGan->South-TLV (32.142688,34.836188 -> 32.014688,34.774563)**
- busnearby: `47->176` 11:09; `524->178` 11:20; `48->242->16` **10:35 (fastest)**
- Nativ: `47->176` **10:57**; `47->271`; `531->89`

## Confirmed root cause already fixed (for context)
The Haifa `1/2` egress bus was a **graph gap**: walking the 454m from the Haifa Center
rail platform to the port routes 4694m/67min in my OSM (missing railway crossing),
exceeding `accessEgress.maxDuration 50m`, so OTP was forced to add a 1-stop bus.
busnearby's OSM has the crossing. I patched it post-engine (rewrite a <=5min RAIL-
adjacent head/tail bus within 750m straight-line of the endpoint into a walk).

## The open problems I need you to solve
1. **Train-departure coverage.** busnearby's `61->RAI[108]` leaves 09:46 and catches an
   11:16 train (arr 11:24); my OTP's earliest `61->train` leaves 10:29 and I land on
   11:43. Same engine. Why does my OTP not surface the earlier departure spread — is it
   `searchWindow` anchoring, `numItineraries`, `groupSimilarityKeepOne/Three`, or
   RAPTOR round/transfer limits? What exact config makes OTP return a fuller set of
   departure times for the SAME route chain?
2. **Variety/coverage.** I return 1-4 cards where busnearby returns 7-8, missing useful
   distinct boardings (`347->125`, `347->126`, `531->48`, `48->242->16`, `90->347`). Is
   this OTP-side (filters/grouping) or my curation (I drop arrival-dominated cards at a
   20-min margin, a transfer-tier gate, chain dedup)? How do production OTP deployments
   (HSL, Entur, Digitransit/busnearby) balance de-duplication against coverage?
3. **Interlined / single-feeder transfers.** busnearby shows `90 BUS[347]` with NO walk
   between (same-vehicle interline) arriving 10:39; my OTP gives `90->347` only at 11:00.
   Does OTP need `blockBasedInterlining` / specific GTFS block handling, and how do I
   surface a strong single feeder to a far destination that Pareto pruning delayed?
4. **Humanizing.** When is a later-departing one-ride train (a few minutes of platform
   wait) correctly preferred over a denser, sooner bus chain? Give me the gc/utility
   formulation the big apps effectively use — I have INITIAL_WAIT 1.0 > TRANSFER_WAIT
   0.7 and rail MODE_FACTOR 0.85.
5. **Sparse-OD curation balance.** On T2r I egress-merge bundle cards but NOT plain
   OTP cards, so `347->24` and `347->608` stay as 2 thin cards instead of one
   `347->24/125/126/608`. Where lines share a boarding stop + transfer, should I merge
   them into one richer card (my product philosophy) even though busnearby shows them
   separately? How do I keep that from over-merging genuinely different-stop lines?

## Already tested and RULED OUT (don't repeat these)
- Confirmed our feed has **no `block_id`** and **no `transfers.txt`**, so OTP2's
  default-on `blockBasedInterlining` is moot — `90->347` interline is structurally
  impossible for us. `transitGroupPriority` is Transmodel-API-only (we use GTFS `/plan`).
- `transferPenalty 300 -> 0`: zero effect on output (we also triple-penalize via boardCost
  + a post-engine escalating penalty).
- `transitGeneralizedCostLimit 600+1.4x -> 900+1.7x`, `intervalRelaxFactor 0.4 -> 0.6`:
  raw OTP pool UNCHANGED — the missing options are not cost-pruned, OTP never generates them.
- `searchWindow` is wide (raw pool spans ~2h); `numItineraries` is a post-crop, not a widener.
So the remaining gap appears **feed/graph-data bound**, not an OTP config knob.

Please give: (a) the best way to **synthesize `block_id` and/or in-seat `transfers.txt`**
from a GTFS feed that lacks them (heuristics for same-vehicle continuation detection, and
the risk of false interlines); (b) whether OTP2 cursor **paging** (`planConnection`
first/after) is the right way to get a fuller departure spread and how to integrate it;
(c) the principled curation rule that keeps variety while killing junk; (d) the humanized
ranking formulation (rail wait vs transfer penalty). Cite OTP2 docs / GTFS spec /
Digitransit / HSL / Entur where possible.
