# Nativ — history

A condensed log of the project's evolution. Useful for Claude Code to understand
why things are the way they are without reading the full chat archive.

## Phase 1 (completed)

### Database setup
- Started with `postgis/postgis:16-3.4` image; discovered it's amd64-only and
  was running under QEMU emulation on deploy-host's ARM CPU
- Switched to extending official `postgres:16-bookworm` (multi-arch) with apt
  PostGIS install
- Final image: built locally as `nativ-postgres-postgres`, native ARM64,
  PostgreSQL 16.13 + PostGIS 3.6

### Schema
- Original schema based on Dec 2025 MoT GTFS docs
- Discovered actual feed differs significantly from docs (calendar.txt instead
  of calendar_dates.txt, missing many "newer" optional columns, zone_id in
  different position)
- Schema rewritten to match what's actually delivered, not what's documented
- Result: 6 tables (agency, routes, stops, calendar, trips, stop_times), simpler
  than docs implied

### Bulk load
- Initial COPY of stop_times took 87 seconds for 12.3M rows on a small ARM server
- Same operation on a laptop: 25 seconds
- BOM stripping required (MoT files have UTF-8 BOM)
- BOM strip approach: `sed` portable across BSD/GNU
- Calendar dates required staging table because YYYYMMDD format isn't auto-parsed

### Refresh automation
- Wrote `refresh.sh` that does the full pipeline idempotently
- Made it path-portable using `${BASH_SOURCE[0]}` resolution
- Discovered macOS BSD vs Linux GNU differences in `stat` and `sed`
- Final script has helper functions `file_size()` and `sed_inplace()` that
  detect platform and use correct flags

### Repo structure
- Started as flat directory at `/path/to/nativ/`
- Restructured to monorepo layout with `infra/postgres/`, `apps/`, `packages/`,
  `docs/`
- Added `package.json` and `pnpm-workspace.yaml` for future TS code
- Migrated deploy-host's data folders into the new structure without losing the
  12M-row database (stopped container, sudo mv, restarted)

### Cross-machine setup
- Cloned to MacBook at `/path/to/nativ/`
- Discovered BSD/GNU coreutils differences during first run on Mac
- Fixed `refresh.sh` to be platform-agnostic
- Both machines now run identical pipeline; data identical (12,308,863 rows
  on both)

## Phase 2 (completed)

### Setup process
- First brought MOTIS up by hand on Mac to learn the moving parts: pull image,
  download Israel/Palestine OSM extract from Geofabrik, copy GTFS zip from
  `infra/postgres/data/`, generate `config.yml`, `motis import`, run server.
- Re-doing it on deploy-host immediately surfaced the UID issue (see Bug 3).
- Captured the whole flow as `infra/motis/setup.sh`, idempotent and
  cross-platform (BSD/GNU helpers reused from `refresh.sh` patterns).
- No custom Dockerfile: `ghcr.io/motis-project/motis:latest` is the upstream
  image we use directly.

### Bugs hit (and what `setup.sh` does about them)

1. **Image has no ENTRYPOINT and binary not on PATH.**
   `exec: "config": executable file not found in $PATH`. Image is minimal:
   `/motis` (116MB binary), `/tiles-profiles/`, `/ui/`, `/data/`. Nothing
   on PATH. Fix: `entrypoint: ["/motis"]` in `docker-compose.yml`, so all
   CMD args become motis subcommand args.

2. **Generated config uses a relative tile profile path.**
   `[VERIFY FAIL] tiles profile tiles-profiles/full.lua does not exist`
   during `motis import`. `motis config` writes paths assuming the
   local-install layout (binary and profiles in same dir). In Docker the
   binary is `/motis`, profiles are `/tiles-profiles/`, working_dir is
   `/data`, so the relative path resolves to a missing path. Fix: `sed`
   the path to absolute `/tiles-profiles/full.lua`.

3. **Container UID ≠ host UID on Linux (the big one).**
   On deploy-host, `motis config` exited 0 but wrote nothing — same command
   on Mac worked perfectly. MOTIS image runs as `motis` (uid 100);
   deploy-host's `data/` is owned by uid 1002. Container can't write the
   mount, fails silently. Mac's Docker Desktop hides this via VirtioFS.
   Fix: per-machine `.env` with `MOTIS_UID` / `MOTIS_GID`, consumed by
   `user: "${MOTIS_UID:-0}:${MOTIS_GID:-0}"` in `docker-compose.yml`.
   `setup.sh` writes `.env` from `id -u` / `id -g` on first run.
   Lesson: any community image with bind-mounted volumes will hit this.

4. **`motis config` silently keeps existing config.yml.**
   Re-running `motis config foo bar` when `config.yml` already exists
   exits 0 with no output and the file unchanged. Fix: `setup.sh` removes
   the file before regenerating, but only when it actually needs to.

5. **Bundled UI not served by default.**
   `http://localhost:8080/` returned 404 after import. Auto-generated
   config has no `server:` section. Even when configured, `web_folder`
   is interpreted relative to working dir (`/data`), but the UI files
   are at `/ui`. Fix: append a `server:` block to config and symlink
   `/ui` into `/data/ui` inside the container after startup.

### Performance
- a laptop: ~30s from clean state to a working server.
- A small ARM server: ~5-10 min for the same.
- Routing query: ~60-150ms each, evaluating 1.0M+ trip calls.

### Validation
- Geocode returns Hebrew stop names verbatim (e.g. `ארלוזורוב/בלוך`).
- `/plan` returns real itineraries with realistic walking legs once
  `osr_footpath: true` is set.
- Same `docker-compose.yml` runs on both machines; only `.env` differs.

## Decisions revisited or reversed

- **OTP2 → MOTIS**: Initial plan was OTP2. the maintainer pushed back asking for the best
  available routing engine. After research, switched to MOTIS for better memory
  profile, faster builds, and more rigorous algorithm implementation.

- **Polyrepo → Monorepo**: Considered split repos for infra/api/mobile.
  Rejected because solo dev means cross-cutting changes are common and polyrepo
  overhead wasn't justified.

- **Nx → plain pnpm workspaces**: Nx considered for monorepo tooling.
  Rejected as overkill for ~5 packages.

- **`postgis/postgis` → custom Dockerfile**: First tried official PostGIS image.
  ARM support still missing as of 2026 (issue #216 open). Built our own from
  official postgres image + apt PostGIS instead.

- **Skip MOTIS bundled web UI → enable it**: Initially planned to skip the
  bundled UI on the assumption it was extra surface for no benefit. Changed
  course once we figured out the symlink (`/ui` → `/data/ui`) and
  relative-path quirk: enabling it is essentially free and gives us a
  no-cost dev tool for sanity-checking routing results.

- **K8s / orchestration considered → rejected**: At one point operational
  visibility felt rough enough to think about k3s or Nomad. The actual
  problem was "I can't remember which folder runs which `docker compose`",
  not "I need a control plane." Solved by a root `Makefile` that wraps the
  common operations and `docker ps --filter` for status. Orchestration
  would have added a control plane, a vocabulary, and a failure mode
  without solving the actual issue.

## Phase 3 (in progress)

### Step 1-4: TS API skeleton
- Scaffolded `apps/api/` as Bun + Hono + Zod. Initial monolith was a single
  `src/index.ts`; broke it into per-domain route modules
  (`src/routes/{health,stops,plan}.ts`) once it became clear there'd be more
  than one or two endpoints. Shared bits (`db.ts`, `motis.ts`,
  `motis-helpers.ts`, `schemas.ts`) live next to the route modules.
- Five endpoints landed: `/health`, `/stops`, `/stops/:id`,
  `/stops/:id/upcoming`, `POST /plan`. The `/upcoming` endpoint is the
  interesting one — it's the calendar/dow join from `RUNBOOK.md` lifted
  into a parameterized SQL string.
- All responses include `realtime: false`. Schema-stable surface for when
  SIRI lands; mobile reads the field today and only the value flips later.

### Step 5: Containerized API and shared Docker network
- Wrote `apps/api/Dockerfile` (`oven/bun:1.2-alpine`) and
  `infra/api/docker-compose.yml`.
- Created an external network `nativ-network`; postgres, motis, and api
  all join it. API now talks to `postgres:5432` and `motis:8080` directly,
  no host hop. Cleaner config, lower latency, and Postgres/MOTIS no longer
  need host ports exposed at all.
- Deployed to deploy-host, reachable via a private network at `http://deploy-host:3000`.

### Bugs hit during Phase 3 deployment

1. **Open WebUI was on port 3000**, conflicting with the API on deploy-host.
   Stopped Open WebUI; port 3000 is now reserved for `nativ-api`.
2. **Bun 1.1 doesn't have `bun:sql`** — added in 1.2. Dockerfile pinned to
   `oven/bun:1.2-alpine`. Don't downgrade.
3. **Random base64 passwords broke `DATABASE_URL` parsing.** Special chars
   confused URL parsing. Switched from URL to discrete `PGHOST`/`PGPORT`/
   `PGDATABASE`/`PGUSER`/`PGPASSWORD` env vars. `db.ts` uses `Bun.SQL` with
   an options object, not a URL.
4. **Container bound to `127.0.0.1` wasn't reachable via a private network.** Made
   the host bind configurable via `API_HOST_BIND`. Mac stays on `127.0.0.1`,
   deploy-host sets `0.0.0.0`. Same env-driven pattern as `MOTIS_UID`.
5. **`motis config` silently keeps existing `config.yml`** (carryover from
   Phase 2). `setup.sh` already handles this; `refresh.sh` intentionally
   removes the index dir but not the config.

### Phase 2 retroactive fix: MOTIS nightly refresh
- Phase 2 left a real gap: MOTIS was built once and frozen, while Postgres
  refreshed nightly. After ~10 days the GTFS validity window in the static
  index would expire and MOTIS would silently start serving empty
  itineraries. Caught when reasoning about cron symmetry with Postgres.
- Wrote `infra/motis/refresh.sh` mirroring the Postgres refresh pattern
  (verify prereqs, copy fresh GTFS, remove old index, `motis import`,
  restart container, re-symlink UI, health-check). Cron at 23:45 Israel
  time, 15 min after the Postgres refresh at 23:30.
- Refresh times: ~30s on a laptop, ~78s on a small ARM server. Both well under 5 min.

### Operational tooling: root Makefile
- Lost track of which folder runs which `docker compose`. Added a root
  `Makefile` wrapping the common operations (`status`, `logs`, `up`,
  `down`, `restart`, `db-refresh`, `motis-refresh`, `api-deploy`,
  `shell-pg`, `shell-api`, `help`). Same targets work on Mac and
  deploy-host since infra paths are identical.
- This is operational tooling, not orchestration. No service discovery,
  no rolling deploys, no health checks beyond what `docker compose` and
  `curl` already give us. The Makefile is a memo to future-me, nothing more.

### Routing-quality run (2026-05-04)

Spent a session turning a vague "routes are questionable" complaint into a
full OTP2-shaped post-routing curation chain. Started with one specific
bad OD (Ramat Gan → Jerusalem, `61 → train` not surfacing), ended with the
chain and a research-backed framework. Deployed on deploy-host as commit
[9980e0a](https://github.com/GuyAzene/nativ/commit/9980e0a).

Ten fixes in order:

1. **Pickup/drop-off filtering** ([3a0a3a4](https://github.com/GuyAzene/nativ/commit/3a0a3a4))
   across all SQL helpers in `plan.ts` and `/upcoming` in `stops.ts`. ~14% of
   `stop_times` rows network-wide carry non-zero `pickup_type` or
   `drop_off_type`. Without filtering, drop-off-only stops surfaced as
   boarding options. `COALESCE(pickup_type, 0) = 0` at boarding,
   `COALESCE(drop_off_type, 0) = 0` at alighting, everywhere.

2. **Sort-tab set stability** ([38b1b47](https://github.com/GuyAzene/nativ/commit/38b1b47))
   in `apps/mobile/app/results.tsx`. Pipeline split into stable selection
   (memoized on `[itineraries, raw.time]`) and per-tab ordering (memoized
   on `[selection, sortMode]`). Switching Best/Fastest tabs no longer
   resamples the candidate set, just reorders.

3. **Weight flip** ([045dc00](https://github.com/GuyAzene/nativ/commit/045dc00))
   in `lib/api.ts`: `INITIAL_WAIT = 1.0`, `TRANSFER_WAIT = 0.7` (was
   0.95 / 1.0). Inverts classic Wardman: pre-trip wait costs more than
   transfer dwell. HSL's `walkBoardCost = 540s` is the production analogue.
   See `lib/api.ts` comment block for the surveyed `waitReluctance` range
   (Skånetrafiken 0.175 → Entur 1.0) and the Israel-specific framing
   (scheduled rail, predictable platforms).

4. **Bus→train line-preservation pivot** ([062b4c7](https://github.com/GuyAzene/nativ/commit/062b4c7),
   reverted by [557ee33](https://github.com/GuyAzene/nativ/commit/557ee33),
   reshipped as [a3ad246](https://github.com/GuyAzene/nativ/commit/a3ad246)).
   RAPTOR Pareto-prunes earlier-dep buses when a later bus catches the
   same train, so MOTIS only surfaces one feeder per train. The
   synthesizer enumerates per-line server-side: for every (corridor,
   train_trip) cell, emit the latest viable trip of every bus line that
   reaches the rail boarding stop in time. `61 → REGIONAL_RAIL` now ranks
   ~5 on the test OD. The first attempt's SQL took 36s due to CTE
   inlining; final version is two-stage (canonical_pair CTE then per-pair
   parallel queries with `Promise.all`), p50 4.0s on deploy-host.

5. **Lesson codified**: every SQL shape change requires a timing check.
   The 36s plan looked fine until `EXPLAIN ANALYZE` showed a nested-loop
   that scanned all 12k active service_ids per stop_times row. Now
   protocolized in `CLAUDE.md` and `docs/RUNBOOK.md`.

6. **Distance-merge dedupe** ([cf54c8c](https://github.com/GuyAzene/nativ/commit/cf54c8c))
   post-aggregate pass in `results.tsx`. Collapses cards with same line
   shape + same end stop where alight-cluster distance is within 500m.
   Tested 0.003° grid signature first; rejected because the relevant Tel
   Aviv stop clusters straddle grid boundaries (the שד' רוקח cluster:
   13219, 13258, 13348 are 178-475m apart, on different sides of any
   reasonable grid). Distance-based pairwise merge handles the case
   robustly at our cardinality.

7. **Common-transfer-point synthesizer** ([99d46a6](https://github.com/GuyAzene/nativ/commit/99d46a6),
   completed by [db9e024](https://github.com/GuyAzene/nativ/commit/db9e024)).
   For walk→bus→walk→bus→walk MOTIS itineraries, finds shared transfer
   points where multiple second-leg lines converge, emits one card with
   all viable connectors as alternates. First implementation grouped by
   `route_short_name` and inherited stale `alternate_lines` from exemplar
   legs, producing unreadable 6-line first-leg unions like
   "149/123/253/282/532/575". Fix in db9e024 threaded `tripId` through
   `ShapedItinerary['legs']` from MOTIS shaping and every synth's leg
   construction; switched grouping to `firstLineLeg.trip_id`; cleared
   `alternate_lines` on synth-modified legs (so handler enrichment
   re-fetches for the new pair); added `FIRST_LEG_UNION_CAP = 3` defense.
   Same-trip means interchangeable; same-name does not (the bus-32
   issue: 24 unrelated routes share short_name "32" across 11 agencies).

8. **`StrictDominanceFilter`** ([842f077](https://github.com/GuyAzene/nativ/commit/842f077))
   ports OTP2's set-superset semantics globally. Drops Y when there
   exists X with same first-leg `trip_id`, `connectors ⊇`, and weakly
   better arrival/transfers/walk. Same commit removed the per-synth
   `commonTransferReplacedKeys` machinery (a special-case 3-min-tolerance
   form of the same rule). One global filter, one rule. Net negative LOC.

9. **`TransitWorseThanWalkFilter`** ([272c42f](https://github.com/GuyAzene/nativ/commit/272c42f))
   ports OTP2's `removeTransitWithHigherCostThanBestOnStreetOnly`. Drops
   transit cards whose duration exceeds `1.30 × walk_baseline + 60s`.
   MOTIS V1 doesn't return walk-only itineraries at default mode set, so
   the walk baseline is computed locally from haversine × `WALK_CIRCUITY`
   ÷ `WALK_SPEED_MPS`. No-op on long ODs (correct), fires on short urban
   ODs (sanity-checked with a 600m probe).

10. **`DirectVsTransferFilter`** ([9980e0a](https://github.com/GuyAzene/nativ/commit/9980e0a))
    drops transfer cards whose savings vs best 0-transfer are below
    `max(5 min, 15% of direct duration)`. Relative-not-absolute per
    Trimet's OTP2 issue #3309 framing. On the TLV-center → north 3.5km
    test OD, dropped 24 transfer cards and produced a visible-3 result
    (three direct options). Three correct options beats seven where four
    are dominated noise (Hick-Hyman framing).

#### Filter rejected after local verification

**SameTripFirstOrLastFilter** (OTP2's `filterItinerariesWithSameFirstOrLastTrip`).
Verified locally, never deployed. Drops the slower of any two itineraries
sharing first or last `trip_id`, which conflicts with our deliberate
option-spread synthesis: the common-transfer-point synth shares
first-leg `trip_id` with the corresponding MOTIS-direct card, and the
bus→train multi-feeder cards share last-leg `trip_id` with each other.
Filter would drop the synth in the first case and N-1 of N feeders in
the second. Entur and HSL also disable this filter for the same reason.
Don't re-investigate; `StrictDominanceFilter` covers what OTP2 was
protecting against without the option-spread collateral.

#### Held for follow-up

- **`SelfTransferFilter`** (research artifact's Rule 2) — detect
  `(route_X, ..., route_X)` patterns. No published transit analogue;
  closest is Abraham et al. 2013's local-optimality. False-positive risk
  on legitimate express-after-local patterns. Held until visible-7 is
  quieter, debug-mode-first when revisited.
- **`TransitGeneralizedCostLimit`** (OTP2's `"15m + 1.50 t"` cost
  envelope with `intervalRelaxFactor = 0.4`) — held pending the headway
  brief. Cost-relative thresholds against frequency-blind scoring would
  need re-tuning once headway lands in cost.
- **Headway brief** — Welding-style
  `effective_initial_wait = clamp(actual_wait, headway/2, k × headway)`,
  `k ≈ 1.5`. Per-route headway materialized view refreshed nightly is
  the data dependency.
- **Time-of-day-blind alternates** — `fetchAlternateLines` returns lines
  that physically serve a segment without filtering by which actually
  run in the rider's window. Documented in session memory.

#### Lessons codified

- SQL shape changes require an `EXPLAIN ANALYZE` and a timing pass on
  the three reference ODs before pushing.
- OTP2 filter ports must be locally verified before adopting. Entur and
  HSL disable some OTP2 defaults for our exact same structural reasons
  (synth pipelines that emit deliberate option-spread).
- `trip_id` is the right grouping primitive for "same physical service".
  `route_short_name` conflates unrelated routes across agencies.
- When verification reveals incompatibility with our pipeline, document
  the rejection in `HISTORY.md` so future-us doesn't re-investigate.
- Visible-3 is a feature, not a bug. Fewer correct options beats more
  options where some are dominated.

## v2 calibration ship (2026-05-06)

Six commits between `207bbe6` and `0344093` calibrated v2 against the
rider model, plus three follow-up real-device fixes between `0344093`
and `4ac2f3a`.

Calibration:
- `5113077` — chained MOTIS refresh into postgres refresh + sync sentinel
- `671d9d3` — same-line headway aggregation uses min, not harmonic mean
- `1aab15e` — score against slot effective_headway, not leg headway
- `35ca1b7` — headway floor on transfer_wait (ratio = 0.5)
- `78d031b` — tier-1 demote for 2-xfer cards when 1-xfer alternatives exist
- `0344093` — strict-dominance subset check by route identity (not boarding_parent)

Real-device follow-up (3 bugs surfaced from rider testing of the calibration ship):
- `a54c6d4` — Bug 3: dominance strict arrival advantage when lines equal.
  The `0344093` tolerance was symmetric (gate + advantage check), dead-zoning
  equal-line cards with sub-tolerance arrival differences. Tolerance kept in
  the gate; advantage check now strict.
- `ca53c07` — Bug 1: re-anchor terminal walk on single-transit synth.
  `synthesizeEarlierItineraries` had no branch for post-first-walk legs
  when there's no second transit leg, leaving phantom 3+ hour gaps on
  0-transfer cards. Fix mirrors the post-second-leg branch.
- `4ac2f3a` — Bug 2: preserve full post-rail tail in bus→train synth.
  `synthesizeAlternateBusToTrainItineraries` was capturing only `legs[i+1]`
  as the post-rail walk; for inter-city 7-leg `WBWRWBW` exemplars this
  dropped the post-rail BUS, producing structurally truncated cards
  dismissed as proximity_violation. Fix uses `postRailTail = legs.slice(i+1)`
  and shifts uniformly. Known debt: stale `trip_id` on synthesized
  post-rail BUS leg (Option 2 follow-up if intermediate-stops display
  feedback flags it).

Investigation reports under `infra/investigations/2026-05-06-*`.

Lessons:
- Real-device testing surfaces classes of bugs that local OD verification
  doesn't (the synth phantom gaps, missed inter-city train cards). Surface
  preservation across canonical OD1/OD2/OD3 is the discipline that makes
  iterative fix-shipping safe.
- The bug 1 fix (terminal walk re-anchor) is display-only — phantom-gap
  cards had correct scores because score sums `leg.duration_seconds`, not
  span. Score and display agreed on the broken span pre-fix; fixing
  display didn't shuffle ranks.
- Schema confirmed: API request body uses `time` field, not `depart_after`.
  Mobile correctly sends `time`. Investigation initially used
  `depart_after` and saw silent drops (Zod strips unknown fields).

## In-flight: SIRI-SM access request

Emailed MoT to request API access to the SIRI-SM (Stop Monitoring) feed for
live arrivals, delays, and cancellations. Awaiting response. Integration plan
lives in `docs/ARCHITECTURE.md` ("Forward-looking: SIRI-SM live data"); not
blocking Phase 3 since the schedule-based routing already works and the API
response shape will reserve a `realtime: false` field for later population.

## Phase 3 plan (next)

Steps 1-5 are done (TS API + Docker network + nightly MOTIS refresh +
Makefile). Remaining:

- **Step 6: Better Auth.** Wire auth into the API. the maintainer has prior experience
  from Pourlog/HopSession.
- **Step 7: Convex.** Stand up Convex for user data (saved trips, search
  history, settings). Mobile will read it directly; the API only touches
  Convex when it needs server-authoritative writes.

## Phase 4 plan (future)

Expo mobile app:
- `apps/mobile/` with Expo + React Native
- Map screen with Google Maps SDK
- Search and stop pages
- Plan screen with from/to inputs
- Convex client for user data (separate from API)
