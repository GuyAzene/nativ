# Routing pipeline (OTP2 + post-engine curation)

End-to-end of how `POST /plan` turns an origin/destination/time into the handful
of journey cards the app shows. Three big phases:

1. **Graph build** — what GTFS/OSM goes into OTP2, how we sanitize it, the OTP2 knobs.
2. **Engine query** — what we ask OTP2, what it returns.
3. **Post-engine curation** — everything `apps/api/src/routes/plan-otp.ts` does to
   OTP2's raw itineraries: parent backfill → aggregate → bundle → enrich → score
   → dedupe/filter → rank.

```
MoT GTFS + Geofabrik OSM ──sanitize──> OTP2 graph build (infra/otp2)
                                            │
app  ──POST /plan──>  plan-otp.ts  ──GraphQL──>  OTP2 serve  ──itineraries──┐
                          │  <────────────────────────────────────────────┘
                          ├─ backfill parent_station + route meta  (Postgres)
                          ├─ aggregateOtp           → cards (one slot per leg)
                          ├─ recover_corridor_bundles + Spiess-Florian → bundle cards
                          ├─ headway / CV lookup     (route_headway, line_reliability)
                          ├─ score  (otpGc / bundleGc: GC weights + convex walk)
                          ├─ enrich  (findEnrichmentLines: parallel lines per slot)
                          ├─ dedupe (per-line, per-dest) → filter → far-future cutoff
                          └─ rank by GC, cap  → PlanV2 { cards, itineraries }
```

OTP2 is the one and only routing engine; `POST /plan` is it. (An earlier MOTIS
engine + `POST /plan/motis` comparison route have been removed.)

---

## Phase 1 — Graph build  (`infra/otp2/setup.sh`, idempotent)

### Inputs
- **OSM:** `israel-and-palestine-latest.osm.pbf` (Geofabrik), copied (not
  symlinked) so the container bind-mount resolves. OTP2 builds its own OSM
  street graph + walk transfers.
- **GTFS:** the national MoT feed `israel-public-transportation.zip`, feedId
  **`IL`** (the `gtfs-enrich` pass adds synthetic `parent_station` +
  `transfers.txt` so OTP clusters co-located poles).

### GTFS sanitizer (the MoT feed needs cleanup before OTP2's parser accepts it)
`setup.sh` runs a small Python pass before the build:
- backfill empty `agency_url` (required field; MoT leaves some blank)
- drop `translations.txt` + `fare_attributes.txt` + `fare_rules.txt`
  (old-format / unparseable / unused)
- remap `route_type 8 → 3` (sherut; 8 isn't a valid GTFS route_type)
- flatten `location_type` to 0 (MoT marks stations `location_type=1` but with no
  child platforms, which OTP rejects)

> The graph is rebuilt nightly, chained from the Postgres refresh. If the OTP
> rebuild fails, routing keeps serving the previous graph (a silent-degradation
> window — keep an eye on `infra/otp2/refresh.log`). The OSM `cp` is guarded
> against the macOS "identical file" exit-1 that used to abort the rebuild.

### OTP2 knobs  (`infra/otp2/config/router-config.json` → `routingDefaults`)
| knob | value | why |
|---|---|---|
| `numItineraries` | 40 (config) / **24** (query override) | engine breadth; query asks for 24 |
| `searchWindow` | `2h` | how far forward to look for departures |
| `walk.speed` | 1.25 m/s | ~4.5 km/h |
| `walk.reluctance` | 2.0 | walking ~2x as onerous as transit in OTP's own GC |
| `walk.boardCost` | 120 | fixed cost to board (discourages trivial hops) |
| `waitReluctance` | 0.95 | platform wait slightly < walk |
| `transferSlack` | `2m` | min buffer to make a transfer |
| `boardSlackForMode` | BUS 30s, RAIL 60s, SUBWAY 45s | mode-specific board buffer |
| `transferPenalty` | 300 | per-transfer penalty inside OTP |
| `transitReluctanceForMode` | RAIL/SUBWAY 0.8, TRAM 0.9 | **favor rail** (cheaper than bus) |
| `accessEgress.maxDuration` | `50m` | cap access/egress walking |
| `transferOptimization` | on | spread/secure transfer wait times |
| `itineraryFilters.transitGeneralizedCostLimit` | `600 + 1.4 x` | prune itineraries far worse than the best |
| `itineraryFilters.filterItinerariesWithSameFirstOrLastTrip` | **false** | deliberately OFF — it dropped our option-spread cards (see HISTORY) |
| `removeItinerariesWithSameRoutesAndStops` | true | drop exact dups |

`build-config.json` just wires the one OSM source + the one `IL` GTFS feed.

---

## Phase 2 — Engine query  (`apps/api/src/otp.ts`, `otpPlan`)

We POST a GraphQL `plan(...)` to `…/otp/routers/default/index/graphql`:

```graphql
plan(
  from: { lat, lon } to: { lat, lon }
  date: "YYYY-MM-DD" time: "HH:MM:SS"   # converted to Asia/Jerusalem wall-clock
  numItineraries: 24
  transportModes: [{ mode: WALK }, { mode: TRANSIT }]
  arriveBy: false
) { itineraries {
  duration startTime endTime numberOfTransfers
  legs { mode startTime endTime duration distance
         route { gtfsId shortName longName }
         trip  { gtfsId tripHeadsign }
         from { name lat lon stop { gtfsId } }
         to   { name lat lon stop { gtfsId } }
         legGeometry { points length } } } }
```

### What OTP returns
- **Itineraries**: `duration`, `startTime`/`endTime` (epoch **ms**),
  `numberOfTransfers`, and ordered `legs`.
- **Legs**: `mode` (WALK/BUS/RAIL/…), times, `distance`, `route` + `trip`,
  `from`/`to` (name, coords, `stop.gtfsId`), and `legGeometry` (encoded
  polyline — GTFS shape for transit, OSM path for walk; drawn on the map).
- **IDs** are `IL:<id>`; `stripFeedId` drops the prefix so they equal our
  national `route_id` / `stop_id` / `trip_id` directly.

OTP ranks + prunes internally (its own generalized cost + `itineraryFilters`),
then we throw away that ordering and re-curate (below) — OTP gives us a good,
de-duplicated candidate SET; we decide what to show and in what order.

---

## Phase 3 — Post-engine curation  (`apps/api/src/routes/plan-otp.ts`)

### 3.1 Normalize → `EnrichedItinerary`
Map OTP legs into the `EnrichedItinerary` shape (epoch-ms → ISO, strip feed
ids). Then **backfill from Postgres** per leg endpoint:
`COALESCE(parent_station, stop_id)`, clean stop name/code, and per-route
`agency_id` + `route_type` (drive operator colours). This is where every leg
gets the `parent_station` the rest of the pipeline keys on.

### 3.2 Aggregate → cards  (`aggregateOtp`, `otp-aggregate.ts`)
One **card** per distinct journey shape; one **transit_slot** per transit leg.
Per-leg key is **asymmetric**: `board = parent_station` (unions parallel lines /
co-located poles) but `alight = stop_id` (keeps distinct drop-offs separate).
`group_key` = `MODE:board>alight | MODE:board>alight | …`. Slots carry
`from_parent` / `to_parent` (`parent_station ?? stop_id`).

### 3.3 Corridor-bundle recovery  (Spiess-Florian, `bundle.ts` + `recover_corridor_bundles`)
OTP/RAPTOR keeps only the time-fastest single line per leg and prunes its
frequent parallels — so "25 → 347" really means "24/25/125/126 → 347". For the
destination lines OTP actually used, the SQL function `recover_corridor_bundles`
finds frequent **boardings near the origin that feed those dest lines**, and the
greedy **Spiess-Florian attractive set** (`bundle.ts`) builds a bundle card whose
first-leg wait is the **combined-frequency** expected wait
`E[W] = α_eff / Σ(1/hᵢ)`, `α_eff = 0.5(1 + CV²)` (default CV 0.4). A bundle of
N frequent lines has a much shorter expected wait than any single line — that's
the "board whichever of 24/25/125/126 comes first" card.

### 3.4 Headway / reliability
Batched lookups: `route_headway` matview (median headway per route × day-bucket ×
hour) → `hwOf`; `line_reliability` table (headway CV from the SIRI/veh_obs
archive) → `cvOf` (falls back to CV 0.4).

### 3.5 Scoring — the generalized cost (GC)
Both OTP cards (`otpGc`) and bundle cards (`bundleGc`) are scored in **one
unified space** so they compete fairly. The terms:

```
GC = firstWait                      # combined-frequency expected wait (SUSTAINED)
   + gapPenalty                     # W_WAIT · max(0, realWait − firstWait)
   + inVehicle
   + W_WALK · walk                  # all walk legs, linear
   + accessWalkConvex               # K · max(0, accessWalk − FREE)²   (see below)
   + W_WAIT · otherWait             # transfer/other waits
   + TRANSFER_PENALTY · transfers
```

| weight | value | meaning |
|---|---|---|
| `IN_VEHICLE` | 1.0 | baseline |
| `W_WALK` | 1.75 | walk vs in-vehicle (Wardman urban band ~1.45–1.59; ours a touch above) |
| `W_WAIT` | 1.0 | transfer/initial wait |
| `TRANSFER_PENALTY` | 300 s | per boarding |
| `DEFAULT_HEADWAY` | 900 s | when `route_headway` has no sample |
| **`ACCESS_FREE_SEC`** | 240 | free access-walk band (~4 min / 320 m) |
| **`ACCESS_CONVEX_K`** | 0.008 | convex penalty: `K·(accessWalk−FREE)²` |

- **`firstWait` is SUSTAINED** (combined-frequency), not the next-departure gap.
- **`gapPenalty`** adds back the *transient* reality: if the soonest real
  departure is far beyond the headway-implied wait (a service gap / not-running-
  yet), penalize it — else a frequent-on-paper line that doesn't run for 2 h
  ranks like it leaves now.
- **`accessWalkConvex`** makes a long walk to the FIRST boarding hurt faster
  than linearly, so a far boarding must earn a proportionally larger benefit to
  outrank a near one. This is what keeps "walk 600 m to merge 2 lines for one
  earlier bus when a good line is 1 min away" from out-ranking the close line —
  without a hard cutoff that would break remote riders. Research + calibration in
  `docs/walk-vs-service-ranking.md` (Wardman walk≈1.45×, Rose et al. ~25 m extra
  walk per minute of headway saved).

### 3.6 Enrichment — parallel lines per slot  (`enrich.ts`, `findEnrichmentLines`)
For **every** bus slot, query Postgres for all lines serving the SAME
`(boarding_parent → alighting_parent)` corridor with active service in the next
hour, and union the missing `route_short_name`s into the slot (`source:
"enriched"`). **Strict on both endpoints** (true substitutability): adds
`24/125/126` behind `25`; does NOT fold a different-corridor `172` onto a
`25/125` card; does NOT fold different alightings (66 vs 90). Boarding/alighting
selection matches `parent_station = X OR stop_id = X`, so lines at a **leaf**
transfer stop with no `parent_station` (e.g. `34/39` at "מחלף הסירה", stop
14394) aren't silently dropped.

### 3.7 Dedupe / filter / cutoff
- **Per-line dedupe, scoped per destination:** a boarding line shows on its
  lowest-GC card only (a bundle can own a line over a single-line card and vice
  versa). Different destinations keep the line (`90→347` and `90→34/39` both stay).
- **Filters:** drop slots with no named line; drop a 0-transfer "direct" that's
  only reachable by an absurd walk (>12 min one leg / >20 min total).
- **Far-future cutoff:** when near-term options exist, drop cards that don't
  leave for >60 min after the soonest (kills 2 h-out ghosts; relative, so a
  genuinely sparse OD keeps its cards).

### 3.8 Rank + cap
Single sort by GC (OTP cards and bundles together), capped to `OTP_MAX_CARDS`
(a Moovit-sized handful). Curation chain ported from OTP2's
`ItineraryListFilterChainBuilder` lives alongside (StrictDominance, etc.;
`docs/ARCHITECTURE.md` "Result-list curation"). Note
`SameTripFirstOrLastFilter` is deliberately **disabled** — it dropped our
hub-synth / multi-feeder option spread (same conclusion Entur/HSL reached).

### 3.9 Response (PlanV2)
`{ realtime, pipeline, count, cards, itineraries, diagnostics }`:
- **`cards[]`** — what the list renders: `transit_slots[].lines[]` (with
  `source` + `truncated_count` "+N"), `is_bundle`, `score`, `mode_pattern`,
  `representative_idx`, `variants`.
- **`itineraries[]`** — full leg geometry the map draws; `representative_idx`
  points into it (bundle cards index a synthesized itinerary appended after the
  OTP ones).

---

## Realtime (separate from `/plan`)
`/plan` is schedule-based. The live overlay is its own path: `GET
/stops/:id/upcoming` (per-stop SIRI StopMonitoring + position ETA) and `GET
/lines/vehicles` (warm full-system SIRI snapshot). See the "Realtime (SIRI,
direct)" section of `CLAUDE.md`.

---

## Tuning + verification
- **Score weights** for the OTP path live inline in `plan-otp.ts` (the table
  above). The display weights are in `apps/api/src/routes/plan-otp.ts`
  (`SCORE_WEIGHTS`, the Wardman-calibrated block).
- **OTP engine knobs** are in `infra/otp2/config/router-config.json`; change
  there and rebuild the graph (`setup.sh`), never edit the running container's
  generated config.
- **Verification protocol** (mandatory for any SQL/scoring/filter change):
  deploy locally, run the 3 reference ODs + any failing ODs at a fixed time,
  post the visible cards + p50 timing in chat, get approval before deploying to the production host.
  Details in `docs/RUNBOOK.md`. Budget p50 < 5 s, p95 < 8 s.
