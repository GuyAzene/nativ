# Nativ — architecture

This document explains *why* the architecture looks the way it does. CLAUDE.md
covers the *what* for daily reference; this is the deeper context.

## Goals

1. **Match Moovit's routing quality.** Moovit's edge isn't algorithmic; it's data
   quality, walking graph augmentation, result ranking heuristics, and 14 years
   of crowdsourced corrections. Nativ won't beat Moovit on day one. The
   architecture is designed to let us close that gap incrementally rather than
   needing a rewrite when we do.

2. **No ads.** Architectural implication: we don't need analytics SDKs or ad
   networks. Convex for user state (their free tier is generous), Google Maps
   SDK is free for mobile rendering, Places API is the only meaningful third-party
   cost and we cache aggressively.

3. **Solo-dev sustainable.** No Kubernetes, no CI/CD pipelines yet, no separate
   staging environment. Mac as dev, deploy-host as prod, git as the bridge.
   Upgrades to operational sophistication happen when there's a real problem
   they solve, not preemptively.

## The two-layer data model

Nativ has two fundamentally different data domains that get stored differently:

**GTFS data** (read-heavy, large, replaced wholesale every night):
- Lives in Postgres + PostGIS on deploy-host
- Reproducible from the MoT feed in ~3 minutes
- Never user-mutable
- Refresh is destructive (DROP/CREATE/COPY), fine because nothing depends on
  per-row stability across refreshes

**User data** (write-heavy, small, never replaced):
- Lives in Convex
- User accounts, saved trips, search history, settings
- This is the data we never want to lose
- Reactive sync to client is the right primitive

Splitting these is critical. Convex would be wrong for GTFS (millions of rows,
spatial queries, full-text search). Postgres would be wrong for user data
(don't want to manage migrations on user-mutable schemas while solo).

## MOTIS (deployed) — and why not OTP2

MOTIS is now running on both Mac and deploy-host. Same `docker-compose.yml`,
different `.env`. Israel-wide GTFS + OSM index built and serving routing
queries in ~60-150ms each, evaluating 1.0M+ trip calls per query.

Both engines implement RAPTOR. Both eat GTFS + OSM. The difference:

- MOTIS is C++, single binary, ~1-2 GB RAM for an Israel-sized graph
- OTP2 is Java, ~4-8 GB RAM for the same graph
- MOTIS graph builds in ~30s on a laptop and ~5-10 min on a small ARM server;
  OTP2 takes ~10 min and ~30+ min respectively
- MOTIS has more rigorous algorithm research backing it (the team publishes papers)
- MOTIS powers Transitous (transitous.org), the most ambitious open-source
  transit routing project today
- OTP2 has 10x the Stack Overflow content

For our 24 GB shared deploy-host box, MOTIS's lower memory is meaningful. OTP would
work but would cost us headroom for everything else (Postgres, n8n, Open WebUI,
Vaultwarden, eventually the API container).

## TS API (deployed)

The Bun + Hono + Zod API is now running on both Mac and deploy-host. Five
endpoints today:

- `GET /health` — no backend, container liveness
- `GET /stops?lat=&lon=&radius=&limit=` — Postgres + PostGIS spatial query
- `GET /stops/:id` — single stop by id
- `GET /stops/:id/upcoming?minutes=&limit=` — calendar/dow join, schedule-only
- `POST /plan` — proxies MOTIS, transforms response shape

Deliberate choices that show up in the code:

- **`bun:sql` over an ORM.** Tagged template literals are good enough at our
  query complexity, parameterization is automatic, and we avoid pulling in
  Prisma/Drizzle for a five-endpoint surface.
- **Zod at the edge.** Every endpoint validates input with a Zod schema; the
  rest of the code can assume well-typed values. Shared schemas
  (`coordSchema`, etc.) live in `src/schemas.ts`.
- **Per-domain route modules.** `src/routes/health.ts`, `stops.ts`, `plan.ts`.
  No "controllers" or "services" layer — just route handlers calling Postgres
  or MOTIS directly. Easy to introduce abstractions when there are six route
  modules; premature with three.
- **`realtime: false` on every relevant response.** Schema-stable surface for
  when SIRI lands; mobile and any future client read the field today and only
  the value flips later.

## Result-list curation chain (`/plan`)

MOTIS V1 returns Pareto-optimal itineraries on `(arrival, transfers, dep_time)`.
For our card-list UI that produces too many near-duplicates and too many
dominated alternatives. The `/plan` handler in `apps/api/src/routes/plan.ts`
runs an OTP2-shaped post-routing pipeline that synthesizes additional
options the Pareto front prunes, then strips dominated cards.

The order mirrors OTP2's `ItineraryListFilterChainBuilder`:

1. **Parallel MOTIS calls** (`maxTransfers=2` and `maxTransfers=0`), merged
   and deduplicated by `(startTime, firstTransitLine, fromStopId)`. The
   second call is a workaround for MOTIS V1's filter-chain dropping direct
   options when a faster transfer combo exists for the same shape. Entur's
   OTP2 fix is `GroupByAllSameStations` / `OtherThanSameLegsMaxGeneralizedCostFilter`;
   we don't have those, so we just ask MOTIS for the direct option separately.
2. **Shape itineraries** to snake_case + normalized stop IDs + threaded
   `trip_id`. `trip_id` is the GTFS physical run identifier; we use it
   throughout for grouping (same-trip = interchangeable; same-name = not
   necessarily; the bus-32 issue: 24 unrelated routes share short_name "32"
   across 11 agencies).
3. **Per-leg alternates** via `fetchAlternateLines`: for each transit leg's
   `(from_stop, to_stop)` pair, list every line that runs that exact segment
   on the active service date. Used to display "47/48 → 178/89" instead of
   four nearly-identical cards.
4. **Earliest-trip synthesizer**: for each MOTIS itinerary, find an earlier
   trip on the same line if one exists in window (works around Pareto's
   dep-latest tiebreak when the earlier trip would have been dominated by
   a competing line on the same arrival).
5. **Bus→train line-preservation synthesizer**: per (rail corridor, train
   trip, candidate bus line), emit the dep-latest viable bus that catches
   that train. RAPTOR's Pareto on `(arrival, transfers, dep_time)` keeps
   only one bus line per (arrival, transfers) cell, so siblings that all
   feed the same train get pruned. This synthesizer re-discovers them.
6. **Common-transfer-point synthesizer**: for any first-leg trip with ≥2
   distinct second-line options, find a downstream stop on the first-leg
   trip where multiple connector lines converge, emit one card "first → 
   connector_alternates at hub". Groups candidates by `firstLineLeg.trip_id`
   (not `route_short_name`) to prevent same-name-different-trip collisions.
   The synth's modified first leg explicitly clears `alternate_lines` so
   the handler's enrichment step re-fetches alts for the new
   `(from, transfer_stop)` pair, otherwise stale alts from the exemplar's
   original pair leak through. `FIRST_LEG_UNION_CAP=3` is a defense-in-depth
   on the first-leg alts list.
7. **Clean-name override**: replace MOTIS's polluted display names with
   `stops.stop_name` from Postgres for every leg endpoint with a resolved
   stop_id. MOTIS injects municipality prefixes the GTFS feed doesn't carry.
8. **Intermediate-stops** lookup with ±120s tolerance for matching MOTIS's
   minute-rounded leg times against second-precision `stop_times`.
9. **`StrictDominanceFilter`** (this session). Drops card Y when there
   exists card X with: same first-leg `trip_id` AND
   `X.connectors ⊇ Y.connectors` AND `X.arrival ≤ Y.arrival` AND
   `X.transfers ≤ Y.transfers` AND `X.walk ≤ Y.walk` AND at least one
   strict. Pure logic, no thresholds. trip_id-strict on purpose: two
   physical departures of the same line at 12:01 and 12:21 are independent
   options for a rider who can't leave at 12:01.
10. **`TransitWorseThanWalkFilter`** (this session). Port of OTP2's
    `removeTransitWithHigherCostThanBestOnStreetOnly`. Drops transit cards
    whose duration exceeds `1.30 × walk_baseline + 60s`. MOTIS V1 doesn't
    return walk-only itineraries at default mode set, so the walk baseline
    is computed from haversine × `WALK_CIRCUITY` ÷ `WALK_SPEED_MPS`. No-op
    on long ODs (correct), fires on short urban ODs where 800m of walking
    beats waiting 15 minutes for a bus.
11. **`DirectVsTransferFilter`** (this session). Drops transfer-using cards
    whose savings vs the best 0-transfer option are below
    `max(5 min, 15% of direct duration)`. Relative-not-absolute per Trimet's
    OTP2 issue #3309 framing: a fixed-minute threshold breaks for both
    very-short trips (10 min IS the whole trip) and very-long trips
    (10 min saved on a 4-hour intercity ride is irrelevant). On
    short urban ODs this can produce visible-3 instead of visible-7,
    which is correct: three direct options beats seven where four are
    dominated noise (Hick-Hyman framing).
12. Return to mobile.

The synthesizers in steps 4-6 add cards the Pareto front prunes; the filters
in steps 9-11 strip cards that the rider can't distinguish from better
options. Both directions are needed: pure Pareto under-emits hub-flexible
cards; pure post-filter without synthesis would still leave Pareto's
single-bus-per-train-cell suppression unfixed.

## Mobile-side aggregation

`apps/mobile/app/results.tsx` runs a second curation pass on top of the
server's output:

1. 60-min depart-delay cutoff and 90-min duration cap.
2. Group by transit-leg signature (`mode|from_stop|to_stop`, walks excluded).
   Within each group, the earliest-start itinerary becomes the
   representative; per-leg `linesByLeg` accumulates all primaries +
   alternates seen across the merged group.
3. **Distance-merge post-pass** (this session): collapse aggregated cards
   where leg structure matches, lines overlap on every transit leg, and
   transit-leg endpoints are within 500m. The signature-only merge in
   step 2 keys on stop_id; itineraries that differ only by which member
   of a tight stop cluster each leg uses end up in different signature
   buckets. A 0.003° grid signature was tried first and rejected because
   the relevant Tel Aviv stop clusters straddle grid boundaries
   (e.g. שד' רוקח 13219/13258/13348 are 178-475m apart but on different
   sides of any reasonable grid). Distance-based pairwise merge is
   robust at our cardinality (≤15 groups).
4. **Selection split** (this session): pipeline split into stable selection
   (memoized on `[itineraries, raw.time]`) and per-tab ordering (memoized
   on `[selection, sortMode]`). Switching Best/Fastest/Fewest/Less-walking
   reorders the same cards instead of resampling. Without the split,
   `sortByMode` ran ahead of `diversityFilter` and the diversity filter's
   "first encountered" iterated different shapes per tab.
5. Sort by mode (Best uses `scoreItinerary`).
6. Jaccard 0.68 diversity filter, top 7 shapes.
7. `ensureRailInVisible` safety net so a rail option is in the visible set
   even if scoring doesn't surface it on its own.
8. Cross-leg alternate-line de-dupe: a line that's a primary on one leg
   gets stripped from alternates on every other leg (the rider isn't
   transferring X→X mid-trip).

## Scoring weights and framing

`apps/mobile/lib/api.ts` exports `scoreItinerary` (generalized cost in
seconds-equivalent, lower is better). Weights are calibrated to production
OTP2 deployments rather than the academic Wardman defaults.

- `WALK = 1.75` matches HSL and Trimet (OTP2 default 4.0 is for regional
  Norway-style networks; 1.75 is the urban-cluster setting).
- `INITIAL_WAIT = 1.0`, `TRANSFER_WAIT = 0.7`. The inversion of classic
  Wardman ("anxious mid-trip wait") is deliberate: Israeli rail is
  scheduled, predictable, and the platform shows the next departure;
  platform dwell isn't anxious. Pre-trip wait carries the cost. HSL's
  production analogue is `walkBoardCost = 540s` flat, which encodes the
  same idea more elaborately. Surveyed `waitReluctance` range is
  Skånetrafiken 0.175 → Entur 1.0; full citation in the comment block
  above `SCORE_WEIGHTS`.
- `TRANSFER_PENALTY = 0` matches every operational OTP2 deployment
  surveyed (HSL, Entur, Trimet). The previous 360s flat was a
  self-inflicted bias against any transfer-using route.
- `MODE_FACTOR.RAIL = 0.85` matches HSL (0.95) and Entur
  (`transitReluctanceForMode RAIL = 0.85`). 0.85 is the median.
- `WALK_CIRCUITY = 1.4` is Boscoe et al. 2012's mean network-to-Euclidean
  ratio for walking distances.

The script that mirrors mobile aggregation server-side for verification
lives at `/tmp/aggregate2.mjs` (not in repo); see `docs/RUNBOOK.md`.

## Filters investigated and rejected

**SameTripFirstOrLastFilter** (OTP2's `filterItinerariesWithSameFirstOrLastTrip`).
Drops the slower of any two itineraries sharing a first-leg or last-leg
`trip_id`. Locally verified, rejected, not deployed.

It conflicts with two of our deliberate design choices:

1. The common-transfer-point synth emits a card sharing a first-leg
   `trip_id` with the corresponding MOTIS-direct card (rider boards the
   same physical bus, alights at different downstream stops). The synth
   card is always slower (transfer stop is deeper into the bus's path).
   The filter drops the synth, destroying the option-spread the synth
   exists to surface.
2. The bus→train multi-feeder synth emits one card per first-leg line
   that catches a given train; all such cards share last-leg `trip_id`.
   The filter keeps only the duration-cheapest feeder and drops the rest,
   killing the rider's "you can take any of these buses" decision.

OTP2 ships this filter OFF by default. Entur and HSL leave it off for the
same structural reason. `StrictDominanceFilter` covers the case OTP2 was
protecting against (same trip with weaker connector set); we don't need
the broader form.

## Filters held for follow-up

- **`SelfTransferFilter`** (research artifact's Rule 2). Detects
  `(route_X, ..., route_X)` patterns where the rider transfers off line X
  to a different line and back, which is almost always nonsense unless
  the middle leg is a faster express. No published transit analogue;
  closest formal statement is Abraham et al. 2013's local-optimality
  condition for road alternatives. Held because false-positive risk on
  legitimate express-after-local patterns is real and easier to validate
  against a quieter visible-7 list. Debug-mode-first when revisited.
- **`TransitGeneralizedCostLimit`** (OTP2's cost envelope `"15m + 1.50 t"`
  with `intervalRelaxFactor = 0.4`). Held pending the headway brief.
  Cost-relative thresholds against frequency-blind scoring will need
  re-tuning once headway lands in the cost function; doing it now is
  wasted work.
- **Headway brief**. Welding-style
  `effective_initial_wait = clamp(actual_wait, headway/2, k × headway)`,
  `k ≈ 1.5`, to address niche-route lucky-alignment ranking. Per-route
  headway materialized view refreshed nightly is the data dependency.
- **Time-of-day-blind alternates**. `fetchAlternateLines` returns lines
  that physically serve a segment without filtering by which lines
  actually run in the rider's window. Surfaces as MOTIS-direct cards
  with 5-6 alternates that are mostly non-running. Documented in memory
  for next session.

## Container networking

All three services (`postgres`, `motis`, `api`) join an external Docker
network named `nativ-network`. They reach each other by service name:
the API talks to `postgres:5432` and `motis:8080` directly, no host hop.

Why this beats the obvious alternative (publish ports, talk via the host):

- **Lower latency.** Container-to-container is one network hop; via the host
  it's two, plus the host's userland-proxy overhead per packet.
- **Cleaner config.** `MOTIS_URL=http://motis:8080` in `infra/api/.env` reads
  the same on Mac and deploy-host. No `host.docker.internal` vs Linux gymnastics.
- **Security.** Postgres and MOTIS bind only to `127.0.0.1` on the host (or
  not at all), so nothing on the LAN can reach them. The API is the single
  ingress, gated by `API_HOST_BIND`.
- **Forward-compatible.** When we eventually split services across machines,
  the seam is the network name, not a pile of `localhost`s scattered through
  config.

The network is `external: true` in each compose file, created once per
machine (`docker network create nativ-network`). Each service joins
independently, so any one can be brought up/down without touching the others.

## Cross-platform Docker user mapping (and bind addresses)

Two patterns generalize from MOTIS and the API:

**UID mapping.** Any container with bind-mounted volumes hits container-UID ≠
host-UID on Linux: the container silently fails to write. The MOTIS image
runs as `motis` (uid 100); deploy-host's `data/` is uid 1002. On Mac, Docker
Desktop's VirtioFS sharing papers over the mismatch, so the bug is invisible
in dev.

The fix is a per-machine `.env` that maps container user to host user,
gitignored, generated on first run by `setup.sh` from `id -u` / `id -g`:

```yaml
user: "${MOTIS_UID:-0}:${MOTIS_GID:-0}"
```

(Postgres dodged this because we extend an official image where the data
dir has uid 999 with its own ownership rules.)

**Configurable bind address.** Any container that should be reachable over
a private network needs its host port bind to be configurable, not hard-coded to
`127.0.0.1`. The API does this via:

```yaml
ports:
  - "${API_HOST_BIND:-127.0.0.1}:3000:3000"
```

Mac leaves it loopback. deploy-host sets `API_HOST_BIND=0.0.0.0` so a private network
clients can hit the API. Postgres and MOTIS stay loopback-only on deploy-host
because the API is the only thing that should reach them from outside the
Docker network.

Both patterns are the same shape: a per-machine `.env` value drives a
docker-compose interpolation, with a safe default in the compose file so
new contributors aren't broken on first run.

## Why not Navitia

Multi-service architecture (Jormungandr + Kraken + Tyr + Mimirsbrunn). Operational
complexity not justified at our scale.

## Deploy model

- **Mac**: source-edits live here, runs local Postgres for development
- **GitHub**: source of truth for "what is the current code"
- **deploy-host**: pulls from GitHub, runs production containers

Deploy = `git push` (Mac) + `git pull` (deploy-host) + `docker compose up -d --build`
on whatever changed. No CI, no registry, no orchestration. This is intentional and
scales fine for solo dev / no users.

When to upgrade this model:
- First real user → consider monitoring (Sentry, Better Stack)
- Frequent deploy mistakes → consider GitHub Actions auto-pull
- Multiple developers → consider container registry + image tags

## Why pnpm workspaces (not Nx, not Bun)

- Nx: too heavy for 4-5 packages, opinions cost more than they save
- Bun workspaces: good but Expo + React Native have known resolver issues with Bun;
  not worth fighting
- pnpm: 15 lines of config, works perfectly with Expo, biggest community

We use Bun as the API *runtime* (fast, good DX). Different concern from package
management.

## State diagram (current + future)

```
Mobile (Expo)              [Phase 4, future]
    ↓
TS API (Bun + Hono + Zod) ← Convex (user state)   [API: live; Convex: Phase 3.7]
    ↓                       ↓
MOTIS routing            (mobile will read Convex directly too)
    ↓
Postgres + PostGIS (GTFS data)
    ↑
Nightly cron pulls MoT GTFS feed → also rebuilds MOTIS index 15 min later
```

Live today: Postgres, MOTIS, and the TS API, all on `nativ-network`. The TS
API is reachable on deploy-host via a private network at `http://deploy-host:3000`.

Future: the mobile app will talk to Convex *directly* for user state (saves
a hop), and to the TS API for everything that needs server-side compute
(routing, search, geocoding). The TS API will also talk to Google Places.

## Forward-looking: SIRI-SM live data

API access to MoT's SIRI-SM feed (Service Interface for Real-time Information —
Stop Monitoring) has been requested. Awaiting response.

When it arrives:
- Add `infra/siri-bridge/` — a SIRI-to-GTFS-RT translator service (something
  like `siri-gtfs-rt-bridge`), running as its own container.
- Add an `rt:` section to MOTIS config pointing at the bridge URL.
- MOTIS pulls GTFS-RT on a configured interval (default ~60s).
- Live arrivals, delays, cancellations integrated into routing automatically.

Until then:
- All routing is schedule-based only.
- TS API response shapes (Phase 3) should include a `realtime: false` field
  everywhere live data will eventually apply, so adding live data later is
  a value change, not a schema change.
- Mobile app shouldn't promise "real-time arrivals" yet.

## Open questions / future decisions

- **Realtime**: SIRI-SM API access requested from MoT, awaiting response.
  See "Forward-looking: SIRI-SM live data" above for the integration plan.
- **Atomic refresh**: Both Postgres and MOTIS have nightly downtime windows
  now. Postgres: ~30-90s while the schema gets dropped/reloaded; MOTIS: ~30s
  on Mac, ~78s on a small ARM server, while the container restarts to pick up the rebuilt
  index. Upgrade paths: staging-schema swap for Postgres
  (load into a sibling schema, then `ALTER SCHEMA ... RENAME` atomically);
  blue-green for MOTIS (build a fresh index in a sidecar container, then
  swap which one the API points at). Worth doing once we have real users
  noticing the gap.
- **Translations**: `translations.txt` not yet imported. Add when mobile UI
  needs EN/AR names.
- **Walking graph quality**: Raw OSM is decent for Israel but missing some
  pedestrian shortcuts. May need crowd-sourced augmentation eventually.
- **Result ranking**: MOTIS gives us itineraries; ranking the top 3-5 is on us.
  This is where "matching Moovit" gets fought.
