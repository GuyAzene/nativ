# ETA accuracy, congestion history & SIRI↔GTFS merge — research + code audit

Deliverable for the 2026-06-07 deep-research request. Two inputs merged:
(1) a verified web-research pass (24 sources, 19/25 claims confirmed via 3-vote
adversarial verification), (2) an audit of our own `siri.ts` / `rt_eta.sql`
against the MoT SIRI-SM ICD v2.8 (the attached `SIRI-MOT.md`) + the 3 CEN SIRI
volumes. No code was changed. Nothing here regresses the working overlay; every
recommendation is additive.

---

## TL;DR

1. **Your instinct is correct and it's the production state of the art.** Deriving
   the ETA from the live vehicle *position* + a *segment-runtime model*, and
   *overriding* a noisy schedule-bound agency prediction, is what deployed systems
   do. The accuracy win concentrates exactly in your hard case (busy
   intersection, Fri-noon). [high]
2. **"Pessimistic-but-right" is the correct bias.** Early arrivals hurt riders more
   than late ones — err late. There's an open benchmark to grade ourselves on. [high]
3. **The congestion fix = historical segment runtime by time-of-day/day-of-week,
   stored as a percentile/distribution, not a mean.** This is your "Monday 17:00
   line 72 takes 8 not 3" idea, validated. [high]
4. **Hasadna Stride won't hand us per-segment runtimes** — it only precomputes
   whole-ride duration. We must derive segment medians ourselves from its raw
   `siri_vehicle_locations` (which carry `distance_from_journey_start`). Its
   SIRI→GTFS *fallback* join is a good reference. [high]
5. **Two real bugs in our current code** (found in the audit, not the web search):
   our position-ETA **freezes the countdown** when SIRI goes quiet (the "stuck on
   Now"), and we **use the ICD's fallback trip-join key, not the canonical one**
   (we throw `DatedVehicleJourneyRef` away). Both are fixable additively.

---

## Q1+Q2 — Is position + historical segment-runtime the real production technique? YES

- **Live full-network proof.** TheTransitClock (open source) ran Kalman-filter
  arrival predictions live on Metro Transit Minneapolis–St. Paul — **>900 buses,
  167 routes, a month** — beat the schedule-based method in use, and the agency
  adopted it. [high] (Networks & Spatial Economics, DOI 10.1007/s11067-021-09541-w)
- **The win is in the hard cases.** Verbatim: *"the Kalman Filter was found to
  provide more accurate and stable predictions, especially in times and places
  that are difficult to predict with conventional methods."* That is the
  busy-intersection / Friday-noon scenario. [high]
- **State of the art = offline pattern model + online correction.** A 2025 model
  (LABK) cascades LSTM+Attention (historical) with an *online* Kalman filter that
  continuously corrects, +23.2% accuracy, specifically by stopping error from
  compounding downstream along the route. [high] (Elsevier S0957417425012448)
- **Segment-level, not a single pushed number.** Google Maps models the network as
  a graph of road segments grouped into "Supersegments" and predicts per-segment
  times. Different domain (car traffic) but the principle — *model your own
  segment runtime, don't trust one opaque number* — is the same. [medium]
- **Don't trust the agency prediction blindly** — exactly our `rt_board_eta`
  stance. The verified convergence: model segment runtime yourself + correct online.

**Verdict (a):** our position-ETA approach matches production practice. The
missing half is the "historical" part — `seg_runtime` is the right idea, it's just
still empty.

### Pessimistic-but-right (your "should be 8, not 3")
- Transit App's open **ETA-Accuracy-Benchmark** uses *asymmetric, distance-bucketed*
  tolerance: at 0–3 min out, "accurate" = no earlier than 30 s before / no later
  than 1.5 min after; the window widens far out. Early is penalized harder. [high]
  (github.com/TransitApp/ETA-Accuracy-Benchmark)
- Rationale verbatim: *"early arrivals are worse for riders than late arrivals.
  When a transit vehicle arrives earlier than predicted, many riders will miss the
  trip despite getting to the stop when the arrival is predicted."* [medium]
- **Dwell time is stochastic, model it as a distribution.** CMU/TRB (Isukapati 2017):
  *"an effective predictive dwell time distribution model must treat independent
  variables as random or stochastic regressors"*; *"fifteen-minute interval dwell
  time CDFs of peak hour demonstrate the highly stochastic nature of dwell times."*
  → a single mean segment runtime is wrong at peak; store a **percentile** (e.g. p70)
  by time bucket. [high] (ri.cmu.edu/publications/analysis-of-trends-in-transit-bus-dwell-time-data)

**Verdict (Q2):** fold congestion in as **per-segment observed runtime, bucketed by
time-of-day × day-of-week, stored as a pessimistic percentile** — not a flat
schedule remainder, not a mean. This is precisely the `seg_runtime` design; the
upgrade is (i) fill it, (ii) use a percentile not the median, (iii) keep the online
position correction we already have.

---

## Q3 — Hasadna Open Bus Stride: what to actually mine

**Key (negative) finding:** the Stride ETL (`add_ride_durations.py`) computes only
whole-ride `duration_minutes = (last − first recorded_at_time)/60`. It does **not**
compute per-segment or per-stop runtimes and does **not** use
`distance_from_journey_start`. [high] So there is no ready-made segment-runtime
table to pull.

**What we do instead** — derive segment runtimes from the raw rows:
- Endpoint convention is `/<resource>/list` (e.g. `/siri_vehicle_locations/list`,
  `/siri_rides/list`, `/gtfs_rides/list`, `/gtfs_stops/list`). [high]
- `siri_vehicle_locations` carries **`distance_from_journey_start`** — the field
  that lets you slice a ride into per-segment runtimes (compute the time each ride
  crosses each stop's cumulative distance, diff consecutive stops → segment runtime,
  pool by time bucket → median/percentile). [high]
- Stride's **SIRI→GTFS fallback join is a reusable reference** (`update_rides_gtfs.py`):
  after the journey-ref join, fall back to `operator_ref + line_ref +
  scheduled_start_time` window tried at **1 → 3 → 5 min**, gated to still-unmatched
  rows, with `gtfs_route.date` = service day. [high] This is the production analogue
  of our fallback.

**Caveats (verify before building):**
- The claim that a generic `stride.get/iterate(limit=1000)` helper lets you page
  *arbitrary* endpoints was **refuted (0-3)** — check the current client's
  pagination/limits.
- The claim that Stride's *primary* tier reconstructs the GTFS journey-ref via
  `split_part('-')` as a MoT analogue was **refuted (0-3)** — only the *fallback*
  structure transfers, not Stride's primary reconstruction.
- Repos are live `main`; re-verify field names + paths before coding.

**Verdict (b):** mine **`/siri_vehicle_locations/list`** (filtered by line + date,
using `distance_from_journey_start`) to bootstrap observed per-segment medians now,
before our own `veh_obs` matures. Use Stride only to *bootstrap*; switch to our own
archive once it's dense. (We already mine Stride for headway-CV — same access path.)

---

## Q4 — "Now" staleness / pessimistic ETA

**Web anchors:**
- GTFS-RT best practice: vehicle/trip realtime data **should not be older than 90 s**
  (producer-side ceiling; use as a generous consumer floor). [medium]
- OneBusAway exposes **two** staleness signals — `lastUpdateTime` *and* a distinct
  `lastLocationUpdateTime` — so a consumer can tell when the **position specifically**
  went stale even if other data is fresh. [high]
- SIRI `RecordedAtTime` = "the timestamp of the last real-time update from the
  particular vehicle" → `now − RecordedAtTime` **is** the staleness measure. [high]
- Policy: distinguish **position-stale** (hold/age, don't show a confident "Now")
  from **no-realtime-at-all** (fall back to schedule, grey). [high]

**Code-audit finding (this is the actual bug you saw):**
- Our departed-bus ETA in `rt_eta.sql` is `eta = now + remaining-distance-time from
  the last known position`. When SIRI stops updating, the position is frozen, so
  "remaining" is fixed, so **`eta` tracks `now` and the countdown sticks forever**
  at "Now"/"3 min". We capture `RecordedAtTime` but only use it as a dedup
  tiebreak — we **never age out** on it. → that's "been on Now for a minute".
- The **"non-live now / 1 min" flicker** = the live↔schedule flip at close range:
  when the bus momentarily reports *without* `VehicleLocation` (`siri.ts:138-140`,
  common right at a pole) or `rt_board_eta` returns null, we fall back to the agency
  `ExpectedArrivalTime` as a **grey** row — so you see a non-live "now"/"1 min"
  exactly when it's closest.

**Verdict (c):** add a freshness gate on `now − RecordedAtTime`:
- fresh (e.g. ≤ ~60–90 s): trust the position-ETA (green, as today);
- position-stale: either **age it** (advance the assumed position by elapsed time ×
  recent speed — pessimistic) or **decay to grey** with a "last seen Ns ago" hint —
  do **not** keep a confident "Now";
- no realtime: schedule (grey), as today.
The exact threshold near a stop is a tuning call (likely tighter than 90 s).

---

## Q5 — SIRI↔GTFS merge correctness

**ICD (authoritative, from `SIRI-MOT.md` §4.4, §10.5):** the trip join is
`FramedVehicleJourneyRef.DatedVehicleJourneyRef` → **`TripIdToDate.txt`** →
`trips.trip_id`. `DirectionRef` 1/2/3 → `direction_id` 0/1/2 (offset by 1).
`OriginAimedDepartureTime` "should match DepartureTime at TripIdToDate.txt for the
relevant TripId" — i.e. it's the *fallback*, not the primary. MTA's production SIRI
confirms `FramedVehicleJourneyRef` is the canonical trip-join container. [medium]

**What we actually do (`siri.ts:131-161`):**
- We read `DatedVehicleJourneyRef` **only** to filter ghosts (`=== "0"`), then
  **discard it**, and join on `(LineRef == route_id, OriginAimedDepartureTime sliced
  to "HH:MM", board stop)` — i.e. the ICD's **fallback key**, used as primary.
- Risks of the HH:MM fallback: minute-collisions (two runs of a route in the same
  minute), lost seconds, and `OriginAimedDepartureTime` reliability is not
  guaranteed (open-bus warns the same).

**Gaps & upgrades:**
1. **Add a `TripIdToDate.txt` loader** → resolve `DatedVehicleJourneyRef` to the
   exact `trip_id` deterministically; keep the `(route_id, OADT-window)` join as the
   *fallback* only (Stride's 1/3/5-min widening is the reference). This makes "every
   non-ghost visit pairs to exactly one GTFS trip" provable, not probabilistic.
   *Open question:* confirm `TripIdToDate.txt` exists + refreshes on MoT's cadence so
   the loader stays valid across the 10-day GTFS window.
2. **Capture `MonitoredCall.DistanceFromStop`.** MoT redefines it (ICD §10.6) as the
   **cumulative metres travelled from journey start** (= `LinkDistance`), i.e. an
   exact along-shape position. We don't read it — we snap noisy GPS lat/lon to the
   shape instead. Using `DistanceFromStop` directly is a cleaner position signal
   (busnearby uses it). Capture it; prefer it over the haversine/ST_Distance snap
   when present.
3. **`RecordedAtTime` freshness** (see Q4) — already captured, not yet gated.

**Verdict (d):** yes, add the `TripIdToDate.txt` loader (exact join, fallback
preserved); capture `DistanceFromStop` and `RecordedAtTime`-age. All additive.

### ⚠️ Correction to the pasted "definitive guide"
That guide proposes an `rt_stop_estimates` table fed by `OnwardCalls.ExpectedArrivalTime`
with `COALESCE(rt.expected_arrival, schedule)` — i.e. **trust the agency prediction**.
That **contradicts** your validated position-first stance and the research (the
agency `ExpectedArrivalTime` is the schedule-bound number we deliberately override).
Keep **position-ETA primary**; use `OnwardCalls`/`ExpectedArrivalTime` only as a
*secondary* signal (sanity bound / rail fallback / when no GPS). The guide's
*TripIdToDate.txt loader* and *per-stop schedule-fallback* parts are sound and align.

---

## Recommended build order (all additive, no regression)

1. **Staleness gate** (cheapest, highest UX win): age-out `rt_board_eta` on
   `now − RecordedAtTime`; kill the frozen "Now". Fixes the bug you saw.
2. **`TripIdToDate.txt` loader** → exact trip join; demote HH:MM to fallback.
3. **Capture `DistanceFromStop`** → better position than GPS-snap.
4. **`seg_runtime` percentile**: switch the historical override from median to a
   pessimistic percentile (p70-ish) by time-of-day × DOW; bootstrap the table from
   Hasadna `/siri_vehicle_locations/list` (`distance_from_journey_start`) until our
   `veh_obs` is dense.

## Open questions
- Exact age-out threshold near a stop (tighter than 90 s?); position-stale-hold vs
  no-realtime-fallback boundary.
- Stride `siri_vehicle_locations` volume / retention / rate limits — feasible to
  page per-ride at scale, or bootstrap-only?
- Confirm MoT `TripIdToDate.txt` existence + refresh cadence.
- Full per-segment distribution vs robust-median + peak multiplier — break-even.

## Primary sources
TheTransitClock/Metro Transit (10.1007/s11067-021-09541-w) · LABK Kalman
(S0957417425012448) · spatial-Kalman (IEEE 8691701) · CMU dwell
(ri.cmu.edu) · Transit ETA-Accuracy-Benchmark (github.com/TransitApp) · Swiftly
ghost-buses (goswift.ly) · GTFS-RT best practices (gtfs.org) · OneBusAway trip-status
(developer.onebusaway.org) · MTA SIRI (bustime.mta.info) · Hasadna Stride
ETL/client/API/DATA_MODEL (github.com/hasadna, open-bus-stride-api.hasadna.org.il/docs)
· MoT SIRI-SM ICD v2.8 (`SIRI-MOT.md`).
