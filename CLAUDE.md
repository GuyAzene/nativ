# Nativ — context for Claude Code

You are working on Nativ, a public transport app for Israel. This file gives you the
context needed to be useful immediately. Read it fully before making changes.

## What this is

A Moovit competitor for Israel: cleaner UI, no ads, faster, better routing. Built around
Israel's national GTFS feed published by the Ministry of Transport. A solo-developer
project, still in early infrastructure phase.

## Current status

> **DIRECTION (2026-06): full OTP2 + native Swift + direct SIRI.** OTP2 is THE
> router (`POST /plan`). MOTIS is deprecated, frozen, comparison-only
> (`POST /plan/motis`) and out of the app path + refresh automation. The mobile
> client is native SwiftUI (`apps/ios`); the Expo app (`apps/mobile`) is
> archived. Realtime is queried from MoT SIRI **directly by the API** — the old
> SIRI→GTFS-RT bridge has been RETIRED. Treat MOTIS/Expo as legacy: do not build
> on them.

**Phase 1 — DONE.** Postgres + PostGIS database with the full GTFS feed (~12M
stop_times rows). Nightly cron refreshes the data and rebuilds the OTP2 graph.
Cross-platform (macOS + Linux).

**Phase 2 — DONE (OTP2).** OpenTripPlanner 2 is the routing engine. Idempotent
`infra/otp2/setup.sh` builds the graph from the current feed. MOTIS
(`infra/motis`) still builds and serves but is comparison-only and no longer
rebuilt by the refresh pipeline.

**Phase 3 — DONE.** TypeScript API (Bun + Hono + Zod). `POST /plan` is OTP2
(GraphQL) with a deterministic post-engine curation pass (Spiess-Florian
common-lines bundling + parallel-line enrichment + ranking); `POST /plan/motis`
keeps the legacy MOTIS pipeline for comparison. `GET /stops/:id/upcoming` and
`GET /lines/*` carry the realtime overlay. The API queries MoT SIRI directly
(live departures + live vehicle positions) and computes position-based ETAs
(`rt_board_eta`). Better Auth + Convex still to come.

**Phase 4 — IN PROGRESS.** Native SwiftUI iOS app (`apps/ios`): a Foundation-only
`NativCore` SwiftPM package (DTOs, scoring, time, headsign, polyline, API
client) verified via `swift run NativCoreCheck`, plus the SwiftUI app built in
Xcode (iOS 26, MapKit). Consumes the same PlanV2 / stops / lines JSON. The Expo
client is archived.

## Architecture

```
nativ/  (this repo)
├── Makefile                 → unified ops shortcuts (status, logs, refresh, ...)
├── apps/
│   ├── api/                 → ✅ TS API (Bun + Hono + Zod): OTP2 + Postgres + direct SIRI
│   ├── ios/                 → 🚧 native SwiftUI app (NativCore pkg + Xcode app)
│   └── mobile/              → 🗄️ ARCHIVED Expo/RN client (superseded by apps/ios)
├── infra/
│   ├── postgres/            → ✅ database + GTFS load/refresh (rebuilds OTP2 graph)
│   ├── otp2/                → ✅ OpenTripPlanner 2 — THE router
│   ├── motis/               → 🗄️ DEPRECATED, frozen comparison engine only
│   ├── siri/                → vendored MoT TLS cert + reference scripts (bridge retired)
│   └── api/                 → ✅ API deploy config
└── docs/
```

The live services share an external Docker network `nativ-network` and talk by
service name (`postgres`, `otp2`, `api`). The `motis` container also runs on the
network but only serves the comparison route. Realtime needs no extra service:
the API calls MoT SIRI itself.

The stack runs entirely on one machine. A separate deploy host is optional;
when used, it runs identical software in a different role:

- **local** — dev environment, disposable, free to break
- **deploy-host** (optional) — production, treat as real prod, deploy via git pull only

When a deploy host is used, code flows local → GitHub → deploy-host; never edit
files directly on the deploy host.

## Tech stack (committed)

- **Database**: Postgres 16 + PostGIS 3.6, custom Dockerfile from `postgres:16-bookworm`
- **Routing**: OpenTripPlanner 2 (OTP2). MOTIS is deprecated/frozen (comparison only)
- **API runtime**: Bun
- **API framework**: Hono
- **Realtime**: MoT SIRI-SM 2.8, queried directly by the API (no bridge)
- **Workspace tool**: pnpm (workspaces declared in `pnpm-workspace.yaml`)
- **User data**: Convex (managed cloud, separate from GTFS data)
- **Mobile**: native SwiftUI (iOS 26) + MapKit. Expo/RN (`apps/mobile`) is archived
- **Maps**: Apple MapKit (native, free) on iOS
- **Hosting**: Docker on any ARM64 (or x86) host; the reference deploy host is a
  24 GB ARM64 cloud VM

## Key infrastructure decisions made

- **Native ARM (and x86).** The reference machines are both ARM64.
  We extended the official `postgres` image with apt-installed PostGIS instead of
  using `postgis/postgis` because that image has no native ARM build (issue #216
  open since 2020). The Dockerfile at `infra/postgres/Dockerfile` is the canonical
  pattern.

- **Bind mounts, not named volumes.** Postgres data lives at `infra/postgres/pgdata/`
  on disk, owned by container uid 999. Gitignored.

- **`.env` per machine, never committed.** `.env.example` is the template that IS
  committed. `.env` files hold per-machine config (`PGHOST`/`PGPORT`/`PGDATABASE`/
  `PGUSER`, `API_HOST_BIND`, `MOTIS_UID/GID`) and, by default, the DB password.

- **Secrets: `.env` by default, optional secret manager.** Out of the box the
  one project secret (the DB password) lives in the per-machine `.env`. The stack
  is secret-manager-agnostic: `infra/secrets-run.sh` is a no-op pass-through
  unless a secret manager is configured, and the Makefile's `up`/`restart`/
  `api-deploy` route through it. `db.ts` reads `POSTGRES_PASSWORD` (falling back
  to `PGPASSWORD`). This repo's reference setup uses **Infisical** as an optional
  manager: install the `infisical` CLI and create `infra/.infisical-auth.env`
  (gitignored; machine-identity `INFISICAL_CLIENT_ID`/`SECRET`/`PROJECT_ID`, plus
  `INFISICAL_ENV`), and `secrets-run.sh` injects from the Infisical project
  instead of `.env`. When using Infisical, each env must hold that machine's
  actual DB password (a mismatch shows as
  `password authentication failed for user "nativ"`). The SIRI realtime creds
  (`MOT_SIRI_BASE_URL`/`MOT_SIRI_KEY`) are handled the same optional way.
  Never read a `.infisical-auth.env` or `*.env.bak` — they hold real credentials.

- **Project-level compose name.** `docker-compose.yml` declares `name: nativ-postgres`
  explicitly so the project name doesn't depend on what folder docker compose is
  run from.

- **MoT GTFS feed has 10-day validity.** This is why nightly refresh exists.
  After 10 days, queries with CURRENT_DATE return empty.

## Conventions

- **No em dashes in user-facing text.** They read AI-generated.
  Use commas, periods, or parentheses instead.
- **Hebrew preserved verbatim.** Stop names, route names, etc. stay in Hebrew unless
  there's a translation table to use.
- **Dates as text in stop_times.** GTFS allows times like `25:30:00` for the 28-hour
  service day. We store as `text` not `time`.
- **Foreign keys on real relationships only.** `trips.route_id → routes`,
  `trips.service_id → calendar`, but NOT `stop_times.trip_id → trips` (would slow
  the bulk load with no integrity benefit at our scale).
- **Idempotent scripts.** `schema.sql` uses `DROP IF EXISTS`, `post_import.sql` uses
  `IF NOT EXISTS`. Re-running anything is always safe.

## Score weights (mobile)

`apps/mobile/lib/api.ts` carries the generalized-cost weights used to rank
itineraries before display. Calibrated to production OTP2 deployments
(HSL Helsinki, Entur, Trimet), not the academic Wardman defaults.

- `IN_VEHICLE = 1.0`, `WALK = 1.75`, `INITIAL_WAIT = 1.0`, `TRANSFER_WAIT = 0.7`,
  `TRANSFER_PENALTY = 0`
- `MODE_FACTOR`: `RAIL`/`REGIONAL_RAIL`/`SUBWAY` = 0.85, `TRAM`/`LIGHT_RAIL` = 0.95,
  `BUS` = 1.0
- `WALK_CIRCUITY = 1.4` (Boscoe 2012 mean network-to-Euclidean ratio)

`INITIAL_WAIT > TRANSFER_WAIT` is the deliberate inversion of classic Wardman.
Israeli rail is scheduled, predictable, and the platform displays the next
departure, so platform dwell isn't anxious; pre-trip wait is. HSL's production
analogue is `walkBoardCost = 540s` flat; the 1.0 / 0.7 split encodes the same
spirit. The full survey (Skånetrafiken 0.175 → Entur 1.0) and citation are
in the comment block above `SCORE_WEIGHTS` in `lib/api.ts`.

## Verification protocol for routing-quality changes

Every SQL shape change or filter addition follows this protocol. Skipping
caused a 36s p50 blowout once; the protocol is now codified.

1. Local deploy first (`make api-deploy` locally, never on the deploy host directly).
2. Run all three reference ODs through `/plan` with `time = 2026-05-05T09:00:00.000Z`
   (Tue 12:00 IDT):
   - **OD1**: from `(32.142688, 34.836188)` to `(32.014688, 34.774563)` —
     Ramat Gan → southern TLV. Exercises hub-synth + adjacent-stop dedupe.
   - **OD2**: from `(32.066688, 34.825312)` to `(31.788187, 35.202562)` —
     Ramat Gan → Jerusalem. Exercises bus→train line preservation. The
     `61 → REGIONAL_RAIL` card should remain visible (rank ~5).
   - **OD3**: from `(32.0853, 34.7818)` to `(32.1133, 34.8044)` —
     TLV center → north (~3.5km). Exercises walk-baseline filter and
     direct-vs-transfer filter.
3. Post visible 7 (or fewer) and p50 timing for each OD in chat.
4. Hard mobile timeout is 10s; budget p50 < 5s on deploy-host, p95 < 8s.
5. No deploy-host deploy until explicit approval after the chat post.

`docs/RUNBOOK.md` has the curl commands and aggregation script.

## Files in `infra/postgres/`

- `Dockerfile` — extends `postgres:16-bookworm` with PostGIS apt packages
- `docker-compose.yml` — single service, named `nativ-postgres`, container `nativ-pg`
- `init/01-postgis.sql` — runs once on first DB init, creates extensions
- `schema.sql` — six tables matching the actual MoT feed (NOT the GTFS spec docs,
  which described features the feed doesn't yet deliver)
- `import.sql` — bulk-load CSVs into tables, with date conversion for calendar
- `post_import.sql` — adds geom column, spatial index, B-tree indexes, ANALYZE
- `refresh.sh` — full pipeline: download, BOM-strip, import, index. Cross-platform
  (handles BSD/GNU stat and sed differences). Chains the TLV feed refresh
  (non-fatal) then the MOTIS refresh.
- `tlv-schema.sql` / `tlv-import.sql` / `tlv-post-import.sql` / `tlv-refresh.sh`
  / `tlv-merge.sql` — the Tel Aviv Busofash (weekend Shabbat-service) GTFS feed.
  Separate publisher (HopOn Mobility for the TLV municipality), Fri/Sat +
  holidays only, tiny (~37 routes, ~1k stops, ~1.8k trips, ~75k stop_times).
  Loaded in two stages: first into an isolated `tlv` schema (staging, where the
  feed-local ID gotchas are handled), then MERGED into the national `public`
  tables by `tlv-merge.sql` so it routes and enriches exactly like the national
  feed (the decision: treat TLV as national, one source of truth). Stop
  reconciliation keys on `stop_code` (MoT national station number) + nearest
  national pole within 100m: ~986 of 1027 TLV stops are joint and reuse the
  national `stop_id`; 41 are new and added to `public` (tagged
  `zone_id='__tlv_added__'` for idempotent cleanup). stop_id alone is unsafe (57
  collide with a national id at a different location); national stop_code is not
  unique (one code can map to ~40 poles) so geometry disambiguates. No
  route_id/service_id/agency_id collisions exist (verified 0), so those append
  directly; trip_ids are UUIDs. Import gotchas (in `tlv-import.sql`): stop_times
  column order differs and carries an extra `location_id` (raw temp then
  projected), trips.txt has stray unquoted `"` (QUOTE E'\b'), dates are
  YYYYMMDD. The merge is idempotent and runs in `refresh.sh` before the headway
  matview so TLV routes get headway. MOTIS routes it jointly via a second
  dataset (see `infra/motis/build-tlv-feed.sh`). GTFS-RT exists
  (api.busnear.by, 10s, in-service only) but is intentionally NOT wired yet:
  the plan is to wait for the national MoT realtime feed and build the RT layer
  once for both. Caveat: the TLV snapshot's calendar window is short and has
  expired before (ends 2026-05-31 in the first pull); with MOTIS
  `first_day: TODAY`, TLV only routes when the current feed has future Fri/Sat
  service days.

## Files in `infra/motis/`

- `docker-compose.yml` — single service from `ghcr.io/motis-project/motis:latest`,
  `entrypoint: ["/motis"]` (image has none and the binary isn't on PATH), and
  `user: "${MOTIS_UID:-0}:${MOTIS_GID:-0}"` so the container can write to the
  bind-mounted `data/` on Linux hosts where host UID ≠ container UID
- `setup.sh` — idempotent, cross-platform (macOS BSD + Linux GNU). From a clean
  state: writes `.env` from `id -u`/`id -g`, downloads the Israel/Palestine OSM
  extract from Geofabrik, copies the GTFS zip from `infra/postgres/data/`,
  generates `config.yml` and applies three required fixes (absolute tile profile
  path, `osr_footpath: true`, append a `server:` stanza), runs `motis import`,
  starts the server, symlinks `/ui` into `/data/ui`, restarts, and health-checks
  via curl. Re-runs skip whatever is already done.
- `build-tlv-feed.sh` — generates `tlv-busofash.zip` (a second GTFS dataset)
  from the reconciled Postgres data, using canonical national stop ids. `setup.sh`
  registers it as a second dataset and sets `merge_dupes_inter_src: true` so
  MOTIS joins co-located stops across the two feeds into one station; `refresh.sh`
  rebuilds it each cycle (non-fatal). This is what makes a single search return
  national + Busofash itineraries together.
- `.env` — gitignored, per-machine. Contains `MOTIS_UID` and `MOTIS_GID`.
- `.gitignore` — excludes `data/`, `*.log`, `.env`
- `data/` — gitignored. Holds OSM extract, GTFS zip(s), generated config, the
  built routing index, and the runtime database.

No Dockerfile: we use the upstream `ghcr.io/motis-project/motis:latest` image
directly.

## Files in `apps/api/`

- `Dockerfile` — `oven/bun:1.2-alpine`. Bun 1.2 is a hard floor: `bun:sql`
  (the Postgres client we use) was added in 1.2.
- `.dockerignore` — keeps `node_modules`, `.env`, etc. out of the image
- `.env` / `.env.example` — discrete `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/
  `PGPASSWORD` plus `MOTIS_URL`. Not `DATABASE_URL` — random base64 passwords
  break URL parsing.
- `package.json`, `tsconfig.json` — Bun + TypeScript
- `src/index.ts` — bootstrap, mounts the route modules
- `src/db.ts` — `bun:sql` client, takes the discrete env vars as an options
  object
- `src/motis.ts` — MOTIS HTTP client (`motisPlan`, `motisGeocode`)
- `src/motis-helpers.ts` — `extractStopId` and similar small helpers
- `src/schemas.ts` — shared Zod schemas (e.g. `coordSchema`)
- `src/routes/health.ts` — `GET /health` (no backend)
- `src/routes/stops.ts` — `GET /`, `GET /:id`, `GET /:id/upcoming`
  (Postgres + PostGIS spatial query and the calendar/dow join)
- `src/routes/plan.ts` — `POST /` (MOTIS proxy, alternate-line enrichment,
  earlier-trip / bus→train / common-transfer-point synthesizers, then a
  curation chain that ports OTP2's `ItineraryListFilterChainBuilder`:
  `StrictDominanceFilter` → `TransitWorseThanWalkFilter` →
  `DirectVsTransferFilter`)

Conventions inside the API: every endpoint validates input with Zod, uses
parameterized SQL via tagged template literals (`bun:sql`), and returns
snake_case JSON with a `realtime: false` field everywhere live data will
eventually slot in. Every transit leg in `/plan` carries `trip_id` (threaded
from MOTIS, retained through every synthesizer) so downstream filters can
group by physical run, not by `route_short_name` (the bus-32 case: 24
unrelated routes share short_name "32" across 11 agencies).

## Files in `infra/api/`

- `docker-compose.yml` — runs the image built from `apps/api/`, joins the
  external `nativ-network`, exposes the port via
  `${API_HOST_BIND:-127.0.0.1}:3000:3000` (Mac stays loopback,
  deploy-host sets `API_HOST_BIND=0.0.0.0` so a private network clients can reach it)
- `.env` — gitignored, per-machine. Holds `API_HOST_BIND` and the discrete
  `PG*` vars passed into the container
- `.gitignore` — excludes `.env`

## What the MoT feed actually contains

Six tables imported, stored counts:
- `agency` (37) — operators
- `routes` (~7.6k) — directional variants of bus lines
- `stops` (~35k) — physical bus stops and stations, with PostGIS geom
- `calendar` (~35k) — weekly service patterns with date validity
- `trips` (~173k) — individual scheduled departures
- `stop_times` (~12M) — every stop event of every trip

Files NOT imported yet: `shapes.txt` (route geometries, needed for MOTIS),
`fare_attributes.txt`, `fare_rules.txt`, `translations.txt` (EN/AR names).
These get added when their consumer arrives.

## Refresh pipeline

`infra/postgres/refresh.sh` runs on deploy-host nightly via cron (23:30 Israel
time). It loads the fresh GTFS feed, applies all the SQL sidecars (shapes,
headway, corridor_bundles, dest_lines, line_reliability, seg_runtime, veh_obs,
TLV merge), and then CHAINS the **OTP2 graph rebuild** (`infra/otp2/refresh.sh`)
against the same feed, so routing never serves a stale graph. Manual runs
anywhere. Postgres ~90s laptop / ~3min small ARM; OTP2 rebuild a few minutes.

MOTIS is **not** rebuilt by the pipeline anymore (it is comparison-only). Refresh
its index manually with `make motis-refresh` on the rare occasion it's needed.

Crontab on deploy-host:
```
30 23 * * * /path/to/nativ/infra/postgres/refresh.sh >> /path/to/nativ/infra/postgres/refresh-cron.log 2>&1
```

Why chained, not two crons: a gap between a feed import and the engine rebuild is
a silent-degradation window (the engine emits trip_ids the fresh `trips` table
lacks, and headway/risk enrichment quietly degrades). Chaining makes it atomic.
Without it the engine also starts serving empty itineraries ~10 days out, when
the GTFS validity window expires in the built graph.

## Realtime (SIRI, direct from the API)

The API queries MoT **SIRI-SM 2.8 directly** — there is no separate bridge
service. Two access patterns in `apps/api/src/siri.ts`:

- **Departures board** (`GET /stops/:id/upcoming`): a per-stop `StopMonitoring`
  query on demand (cheap, complete), cached ~10s. The live overlay joins SIRI
  arrivals to the static schedule on `(lineRef==route_id, originDeparture)` — the
  durable trip identity — and replaces the agency ETA with a position-based one
  for buses (`rt_board_eta`: vehicle GPS snapped to its shape).
- **Live vehicle map** (`GET /lines/vehicles`): filtered out of the full-system
  snapshot. A single background poller (`startSiriPoller`, `SIRI_POLL_INTERVAL_MS`,
  default 15s) keeps that snapshot warm so a line view is served instantly and is
  never staler than the poll interval. MoT regenerates the snapshot ~30s, so 15s
  always holds the freshest available data; we can't beat the source's cadence.

**Freshness ceiling is the feed itself.** The win is removing every avoidable
hop: direct fetch, warm cache, no bridge. When the board says "now," the
position ETA means the vehicle's GPS is at/just-before the stop.

**Historic accuracy loop.** Each warm-snapshot refresh also archives live
positions into `veh_obs` (`ARCHIVE_POSITIONS=true`). The nightly `seg_runtime`
rollup turns that into observed per-segment travel times that sharpen
`rt_board_eta` over time. This archiving used to live in the bridge; it now lives
in the API (the bridge is gone), so the historic pipeline keeps feeding even
though the bridge was retired. Needs the API env to carry `MOT_SIRI_BASE_URL` /
`MOT_SIRI_KEY` (IP-locked host only) and the PG vars (it already has them).
The MoT TLS chain is incomplete; the API vendors the intermediate at
`apps/api/certs/` (`NODE_EXTRA_CA_CERTS`).

## Things to NOT do

- Don't build new features on MOTIS. OTP2 is THE router (`POST /plan`); MOTIS is
  frozen, comparison-only (`POST /plan/motis`). New routing/realtime work targets
  OTP2 + the direct-SIRI API. (This reverses the earlier "MOTIS not OTP2" stance.)
- Don't build on the Expo app (`apps/mobile`) — it's archived. The client is the
  native SwiftUI app in `apps/ios`. Keep the PlanV2 / stops / lines JSON stable so
  the Swift port stays a straight consume.
- Don't re-introduce the SIRI→GTFS-RT bridge for app data. The API queries SIRI
  directly (see "Realtime"). The bridge is retired.
- Don't suggest user-friendly ORMs (Prisma, Drizzle) for Phase 2-3. Hand-written
  SQL is fine at this scale and matches our "no premature abstraction" stance.
- Don't suggest Nx for the monorepo. We chose pnpm workspaces.
- Don't introduce new infrastructure components without checking with the maintainer first.
- Don't directly edit `pgdata/` or anything inside it. Postgres owns those files.
- Don't commit `.env`, `data/`, `pgdata/`, or `*.log`.
- Don't suggest editing `infra/motis/data/config.yml` directly on running systems.
  The `setup.sh` script regenerates it correctly. If config needs to change,
  edit `setup.sh` and re-run.
- Don't downgrade Bun below 1.2 in `apps/api/Dockerfile`. `bun:sql` (our
  Postgres client) was added in 1.2; older versions break the API at startup.
- Don't introduce a `DATABASE_URL` for the API. Random base64 passwords contain
  characters that break URL parsing. The API uses discrete `PGHOST`/`PGPORT`/
  `PGDATABASE`/`PGUSER` env vars plus the password, consumed by `Bun.SQL` as an
  options object. `db.ts` reads the password from `POSTGRES_PASSWORD` (the
  Infisical secret name) and falls back to `PGPASSWORD`.
- Don't put real secrets in `.env` files or commit them. Infisical is the source
  of truth (see "Infisical is the source of truth for secrets" above). To run a
  service that needs a secret, wrap the command in `infra/secrets-run.sh`
  (the Makefile already does for postgres + api). Never `cat`/`read` an
  `infra/siri/.infisical-auth.env` or `*.env.bak` — they hold real credentials.
- Don't put new services on host port 3000 on deploy-host. It's reserved for
  `nativ-api`. (Open WebUI lost a fight here.)
- Don't re-investigate OTP2's `filterItinerariesWithSameFirstOrLastTrip`
  (a.k.a. SameTripFirstOrLastFilter). It was ported, verified locally,
  rejected. It conflicts with our common-transfer-point synth and bus→train
  multi-feeder synth: drops the deliberately-emitted option-spread cards.
  Entur and HSL also disable this filter for the same structural reason.
  See `docs/HISTORY.md` and `docs/ARCHITECTURE.md` ("Result-list curation").
- Don't ship a SQL shape change without timing it. The 2026-05-04 36s p50
  blowout came from a CTE-inlining plan that EXPLAIN ANALYZE caught
  immediately. Run `EXPLAIN (ANALYZE, BUFFERS)` on any new query, and
  re-run the three reference ODs (see Verification protocol above) before
  pushing.

## How to operate

Day-to-day operations go through the root `Makefile`. Same targets work on
Mac and deploy-host since the infra paths are identical:

- `make status` — show all running nativ containers
- `make logs` — tail logs from all services
- `make up` / `make down` / `make restart` — control everything
- `make db-refresh` — run the Postgres GTFS refresh
- `make motis-refresh` — rebuild the MOTIS routing index
- `make api-deploy` — rebuild and restart the API container
- `make shell-pg` — `psql` into Postgres
- `make shell-api` — `sh` into the API container
- `make help` — list all targets

Other:
- Read `infra/postgres/refresh.log` / `infra/motis/refresh.log` /
  `apps/api/` container logs if anything fails.
- For changes to take effect on deploy-host: `ssh deploy-host "cd /path/to/nativ && git pull"`,
  then the relevant `make` target (`api-deploy` for API code, `db-refresh` for
  schema/import changes, etc.).
- MOTIS API health check:
  `curl -s 'http://localhost:8080/api/v1/geocode?text=Tel%20Aviv'`
- TS API health check:
  `curl -s http://localhost:3000/health` (locally) or
  `curl -s http://deploy-host:3000/health` (over a private network).
