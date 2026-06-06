# Routing quality: 3-app corpus + root-cause research (2026-06-07)

> Formalizes the recurring complaints into a reproducible corpus measured against
> THREE reference apps, root-causes each divergence, and lists the open problems.
> All trips: **Sunday 2026-06-07, depart 09:44** (Israel time).
>
> Reference apps and how to pull them:
> - **busnearby** (`api.busnearby.co.il`) — THE key reference: it is itself an
>   **OTP deployment** for Israel, so it is apples-to-apples with us (same engine,
>   different config + OSM build). Pull via the documented endpoint:
>   `https://api.busnearby.co.il/directions?fromPlace=%3A%3A{FLAT}%2C{FLON}&toPlace=%3A%3A{TLAT}%2C{TLON}&date=2026-06-07&time=09%3A44&arriveBy=false&locale=he&wheelchair=false&mode=WALK%2CTRANSIT&showIntermediateStops=false&numItineraries=8&maxWalkDistance=1207&optimize=QUICK&ignoreRealtimeUpdates=false`
>   (raw JSON saved under `infra/investigations/2026-06-07-three-app-corpus/raw/`).
> - **Moovit** — proprietary engine, no open API; captured from app screenshots.
> - **Google Maps** — proprietary engine; captured from screenshots / UI.

## Chain notation
`w8` = walk 8 min · `BUS[90]` / `RAI[108]` = a transit leg on that line. `->` between
legs. `x2` = 2 transfers. Times are local (Israel).

---

## The corpus (cards from every app)

### T1 — Jabotinsky -> Haifa Hanamal  `(32.088813,34.779313) -> (32.819187,35.000312)`
**busnearby (8):**
- `61 -> w6 -> RAI[108] -> w8`  09:46->**11:24** (best)
- `90 -> w6 -> RAI[108] -> w8`  09:53->11:24
- `90 -> w6 -> RAI[160] -> w8`  10:06->11:57
- `56 -> w1 -> RAI[160] -> w8`  09:55->11:57
- `608->826->947 -> BUS[1] -> w2`  09:44->11:35 (x3, all-bus)
**Moovit (screenshot):**
- `55/61 -> RAI[160 Nahariya] -> w6`  09:58->**11:43**  (leaves 9:59, 10:07, 10:14)
- `90 -> 910 -> 1 -> walk`  10:02->12:09  (all-bus)
**Nativ AFTER fix:**
- `90 -> w9 -> RAI -> w8`  10:01->**11:43**  ← matches Moovit's arrival exactly
**Nativ BEFORE fix (what the rider complained about):**
- `90 -> RAI -> w2 -> BUS[1] -> w7`  ->11:50  (the bogus `1/2` egress bus, +26 min vs busnearby)

### T1r — Haifa Hanamal -> Jabotinsky
**busnearby (8):** all `w8 -> RAI[...] -> w4 -> BUS[189|48] -> w5`, best ->**11:24**
**Nativ AFTER fix:**
- `w8 -> RAI -> w5 -> BUS[2] -> w6`  ->11:32
- `w8 -> RAI -> w5 -> BUS[48] -> w5`  ->11:46
**Nativ BEFORE fix:** `BUS[17] -> RAI -> BUS[2]` (bogus `17` ACCESS bus instead of walking to the station)

### T2 — Jabotinsky -> Reichman  `-> (32.175938,34.837812)`
**busnearby (8):** `66->347 ->w8` 09:45->**10:27** · `90->347 ->w8` 09:53->10:39 · `90->34` 10:32->11:20 · `608->501->19`, `24->501->19` (x2)
**Nativ:** `125->347` 09:44->**10:26** · `90->39` 10:42 · `608->347` 10:30 · `66->347` 10:45
- ✗ **missing `90->347`** (we show `90->39`); our `66->347` lands late (10:45 vs 10:27)

### T2r — Reichman -> Jabotinsky
**busnearby (8):** `347->125`, `531->48`, `347->608`, `347->126`, `33->48`, `34->501->125`, ...
**Nativ:** only **2** cards: `347->24`, `347->608`
- ✗ much thinner than busnearby (missing `347->125`, `347->126`, `531->48`)

### T3 — RamatGan -> South-TLV  `(32.142688,34.836188) -> (32.014688,34.774563)`
**busnearby (7):** `47->176` 11:09 · `524->178`/`47->178` 11:20 · `48->242->16` 09:36->**10:35 (fastest)**
**Nativ:** `47->176` 09:56->**10:57 (earlier than busnearby here)** · `47->271` · `531->89`
- ✓ our `47->176` beats busnearby's; ✗ we miss the fast `48->242->16` (10:35)

---

## Root causes

### [FIXED] #1 — Graph-gap egress/access bus (the `1/2` to Haifa)
Walking the 454m straight line from the Haifa Center rail platform (stop 37380) to
the port destination routes **4694m / 67min in our graph** — the railway crossing is
missing from our OSM extract. 67min > OTP's `accessEgress.maxDuration` (50m), so OTP
**cannot** egress on foot and is FORCED to bolt on a 1-stop `BUS[1]`. Proven:
- raw OTP returns **0** walk-egress itineraries even at `walkReluctance:0.5` /
  `walkBoardCost:1200` (so it is not a ranking issue);
- `RAIL+WALK`-only mode returns **0** itineraries (OTP literally can't finish on foot);
- walk from stop 37380 -> dest = 67min/4694m; from points 150m W/SW of dest = 6min.
busnearby's OSM has the crossing, so it walks 8 min. **Fix (commit bdb91a8):** rewrite a
short (<=5 min) bus on the head/tail of a trip into a straight-line walk when the
adjacent leg is RAIL and the rail stop is within 750m straight-line of the endpoint.
RAIL-gating keeps it a graph-gap correction, not a blanket bus-collapse (REF3 25->289
bus->bus transfer untouched). Result: T1 now `90->train->walk8` (11:43, matches Moovit).

### [OPEN] #2 — Train-departure coverage: we catch a LATER train
T1: busnearby's `61->RAI[108]` leaves **09:46** and arrives 11:24; our earliest
`61->train` in raw OTP leaves **10:29**, and our chosen `90->train` arrives 11:43.
We do not surface the earlier 61->train connection that hits the 11:16 train. Suspects:
OTP `searchWindow` (2h) anchoring, `numItineraries` returning only ~16 distinct, and
`groupSimilarityKeepOne/Three` (0.99/0.95) collapsing departure variants. busnearby
asks for `numItineraries:8` but returns a fuller departure spread.

### [OPEN] #3 — Coverage/variety: we show 1-4 cards, busnearby shows 7-8
T1r and T2r we return **2** cards vs busnearby's 8; T1 we return **1**. Distinct,
useful boardings are missing (`347->125`, `347->126`, `531->48`, `48->242->16`,
`90->347`). Our raw OTP pool is already thin (~10-16 itineraries) AND our curation
(arrival-dominance >=20min, transfer-tier gate, chain dedup) trims further. The
balance is wrong on sparse/intercity ODs: tuned to kill junk, it also kills variety.

### [OPEN] #4 — Pruned single-feeder transfers (`90->347`)
`90->347` IS in our raw OTP (arrives 11:00) but our arrival-dominance drops it because
`125->347` arrives 10:26 (>20 min earlier). busnearby's `90->347` arrives **10:39**
(only 12 min back, so it survives there). Two layered problems: (a) OTP hands us a
**worse** `90->347` trip (11:00 vs 10:39) — likely an interline/connection difference
(busnearby shows `90 BUS[347]` with no walk between = interlined same-vehicle); (b) our
dominance then kills it. The corridor-bundle recovery only rescues MULTI-line bundles
(`24/25/125/126->347`), not strong single feeders that OTP delayed/pruned.

### [NOT A BUG] #5 — "Enrichment flicker" was a stale-container artifact
An apparent flicker (`32/65->400` vs `65->400`) turned out to be measurement against a
half-redeployed container. With a settled container, 6 identical queries return the
SAME cards every time — enrichment IS deterministic. **Lesson for the test harness:
always wait for `make api-deploy` to fully settle before measuring; several "regressions"
chased this session were stale-container reads, not code.**

---

## Deep research: OTP2 config knobs TESTED and what they ruled out

Researched against OTP2 docs + the production `router-config.json` of HSL/Digitransit
(busnearby's lineage), Entur, and Skånetrafiken, then tested empirically on our system.

**Confirmed feed-data gaps (the real root of #2/#3/#4):**
- Our GTFS feed has **no `block_id`** (`trips.txt` header lacks it) and **no
  `transfers.txt`**. So OTP2's default-on `blockBasedInterlining` has nothing to act on:
  busnearby's `90 BUS[347]` (same vehicle, zero-transfer, arr 10:39) is an **interline**
  we structurally cannot produce — we model it as a separate transfer that arrives 11:00
  and loses. Source: OTP2 BuildConfiguration (`blockBasedInterlining` default true,
  `maxInterlineDistance` 200m); PR #4264 (re-added block interlining in 2.2).
- `transitGroupPriority` (OTP2's "give trains a mutual advantage" feature) is
  **Transmodel-API only** — unavailable on our GTFS `/plan`. Confirms our prior finding;
  the post-engine bundle layer is the correct GTFS-side substitute.

**Config knobs tested on our system and RULED OUT as the variety fix:**
- `transferPenalty: 300 -> 0` (no production OTP — HSL/Entur/Skånetrafiken — uses a
  nonzero `transferPenalty`; we triple-penalize via OTP 300 + boardCost 500 + our
  post-engine `[350,550,800,900]`). Result: **zero change** to any test OD's cards. It is
  a correctness cleanup, not a coverage lever. (Kept baseline 300 pending a broader test.)
- `transitGeneralizedCostLimit "600 + 1.4x" -> "900 + 1.7x"`, `intervalRelaxFactor
  0.4 -> 0.6` (Entur uses 0.75). Result: **raw OTP pool unchanged** (T2r stayed 7
  itineraries, T2 stayed 10). The missing options (`347->125` early, `347->126`,
  `531->48`) are **not** being cost-pruned — OTP simply never generates them.
- `searchWindow` is NOT the limiter: our raw pool for T2r spans 10:30->12:34 (~2h), so
  the window is wide; the thinness is in what RAPTOR enumerates, not the time range.
- `numItineraries` is a post-search CROP in OTP2, not a search widener (docs); raising
  40->more does nothing. busnearby's fuller spread comes from cursor **paging**
  (`planConnection first/after`), not a big `numItineraries`.

**Conclusion:** the Haifa `1/2` bus was a fixable graph gap (done). The *remaining*
gaps — missing `90->347` interline, thinner pool, catching a later train — are
**feed/graph-data bound, not OTP config**. busnearby out-covers us because its data is
richer (block_id / transfers.txt / OSM), which its same OTP engine then exploits. The
real remaining levers, in order of effort:
1. **Synthesize `block_id` and/or in-seat `transfers.txt`** from the feed (detect
   same-vehicle continuations: trip A's last stop == trip B's first stop, contiguous
   times, same operator/shape lineage) and inject before the OTP build. Default
   `blockBasedInterlining` then makes `90->347`-style through-services zero-transfer.
2. **Implement `planConnection` cursor paging** in the API for a "more departures"
   spread instead of one `numItineraries` crop.
3. Add `block_id` to `schema.sql`/`import.sql` so we can detect continuations in Postgres.

## Our current config + processing (for reference)

**OTP `router-config.json`:** `walk{speed 1.25, reluctance 2.0, boardCost 500}`,
`waitReluctance 0.95`, `transferSlack 2m`, `transferPenalty 300`,
`transitReluctanceForMode{RAIL 0.8, BUS 1.1}`, `accessEgress.maxDuration 50m`,
`numItineraries 40`, `searchWindow 2h`. Filters: `transitGeneralizedCostLimit
"600 + 1.4x"`, `nonTransitGeneralizedCostLimit "400 + 1.5x"`,
`removeTransitWithHigherCostThanBestOnStreetOnly "60 + 1.3x"`,
`groupSimilarityKeepOne 0.99`, `groupSimilarityKeepThree 0.95`,
`filterItinerariesWithSameFirstOrLastTrip false`.

**Post-engine curation (`apps/api/src/routes/plan-otp.ts`):** graph-gap micro-leg
correction (new) -> `aggregateOtp` (asymmetric board-by-parent / alight-by-stop key,
transfer-tier gate now gc-aware) -> corridor-bundle recovery (Spiess-Florian attractive
set, `recover_corridor_bundles` + `build_bundle_trip`) -> egress-leg bundle merge ->
parallel-line enrichment -> filters: degenerate, mid-micro (middle-leg only),
far-future departure cutoff (>60min), arrival-dominance (>=20min margin), absurd-walk
dominance (>23min single walk), chain dedup -> gc rank -> near-tie simplicity band ->
cap to ~7.

**Score weights:** IN_VEHICLE 1.0, WALK 1.75, INITIAL_WAIT 1.0, TRANSFER_WAIT 0.7,
escalating transfer penalty 350/900/1700/2600, MODE_FACTOR rail 0.85 / bus 1.0.

---

## What "good" looks like (humanizing — from the reference apps)
- A short final/first hop to a station is a **walk**, not a 1-stop bus (all 3 apps).
- **Waiting at a train station is fine**: busnearby/Moovit happily show a train that
  leaves later and arrives a touch later but is one clean ride — riders accept a few
  minutes of platform wait for a comfortable, reliable train over a denser bus chain.
  Our gc must not over-punish initial wait for rail (we already invert INITIAL_WAIT >
  TRANSFER_WAIT; the open question is departure-spread coverage, not the weight).
- **Bundling is our value-add**: where lines share a boarding stop + destination
  (`24/25/125/126->347`, `25->347`+`125->347`), one card with more options is STRONGER,
  not redundant. Keep bundling; just don't over-merge different-stop lines (busnearby
  shows `289`/`24`/`25` separately because they board at different stops).
