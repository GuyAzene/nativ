# Nativ — context for Claude Code

You are working on Nativ, a public transport app for Israel. This file gives you the
context needed to be useful immediately. Read it fully before making changes.

## What this is

A Moovit competitor for Israel: cleaner UI, no ads, faster, better routing. Built around
Israel's national GTFS feed published by the Ministry of Transport. Solo developer
project (Guy), still in early infrastructure phase.

## Current status

**Phase 1 — DONE.** Postgres + PostGIS database with the full GTFS feed (~12M
stop_times rows) running both locally on Mac and on guy-cloud (the production
server). Nightly cron refreshes the data. All scripts are path-portable across
macOS and Linux.

**Phase 2 — DONE.** MOTIS routing engine running on both Mac and guy-cloud.
Single idempotent setup script brings the engine up from any state. Routing
queries return real itineraries with realistic walking transfers and Hebrew
stop names preserved end-to-end. ~60-150ms per query.

**Phase 3 — NEXT.** TypeScript API (Bun + Hono) that proxies MOTIS for routing
and Postgres for stop/route queries.

**Phase 4 — Future.** Expo + React Native mobile app with Google Maps SDK.

## Architecture

```
nativ/  (this repo)
├── apps/                    → Phase 3+ code lives here (api, mobile)
├── packages/                → shared TypeScript types (Phase 3+)
├── infra/
│   ├── postgres/            → ✅ DONE — Phase 1 database
│   └── motis/               → ✅ DONE — Phase 2 routing engine
└── docs/
```

Two environments, identical software, different roles:

- **Mac** (`~/Developer/nativ/`) — dev environment, disposable, free to break
- **guy-cloud** (`~/nativ/`) — production, treat as real prod, deploy via git pull only

Code flows Mac → GitHub → guy-cloud. Never edit files directly on guy-cloud.

## Tech stack (committed)

- **Database**: Postgres 16 + PostGIS 3.6, custom Dockerfile from `postgres:16-bookworm`
- **Routing**: MOTIS (C++) — Phase 2
- **API runtime**: Bun
- **API framework**: Hono
- **Workspace tool**: pnpm (workspaces declared in `pnpm-workspace.yaml`)
- **User data**: Convex (managed cloud, separate from GTFS data)
- **Mobile**: Expo + React Native
- **Maps**: Google Maps SDK (mobile SDK is free unlimited; Places API used sparingly with caching)
- **Auth**: Better Auth (Guy has prior experience from Pourlog/HopSession projects)
- **Hosting**: guy-cloud is Oracle Cloud A1 (24GB ARM64), running Docker

## Key infrastructure decisions made

- **Native ARM only.** Both Mac (M4 Pro) and guy-cloud (A1) are ARM64.
  We extended the official `postgres` image with apt-installed PostGIS instead of
  using `postgis/postgis` because that image has no native ARM build (issue #216
  open since 2020). The Dockerfile at `infra/postgres/Dockerfile` is the canonical
  pattern.

- **Bind mounts, not named volumes.** Postgres data lives at `infra/postgres/pgdata/`
  on disk, owned by container uid 999. Gitignored.

- **`.env` per machine, never committed.** `.env.example` is the template that IS
  committed. Each machine has its own local password.

- **Project-level compose name.** `docker-compose.yml` declares `name: nativ-postgres`
  explicitly so the project name doesn't depend on what folder docker compose is
  run from.

- **MoT GTFS feed has 10-day validity.** This is why nightly refresh exists.
  After 10 days, queries with CURRENT_DATE return empty.

## Conventions

- **No em dashes in user-facing text.** Guy hates em dashes (they read AI-generated).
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

## Files in `infra/postgres/`

- `Dockerfile` — extends `postgres:16-bookworm` with PostGIS apt packages
- `docker-compose.yml` — single service, named `nativ-postgres`, container `nativ-pg`
- `init/01-postgis.sql` — runs once on first DB init, creates extensions
- `schema.sql` — six tables matching the actual MoT feed (NOT the GTFS spec docs,
  which described features the feed doesn't yet deliver)
- `import.sql` — bulk-load CSVs into tables, with date conversion for calendar
- `post_import.sql` — adds geom column, spatial index, B-tree indexes, ANALYZE
- `refresh.sh` — full pipeline: download, BOM-strip, import, index. Cross-platform
  (handles BSD/GNU stat and sed differences).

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
- `.env` — gitignored, per-machine. Contains `MOTIS_UID` and `MOTIS_GID`.
- `.gitignore` — excludes `data/`, `*.log`, `.env`
- `data/` — gitignored. Holds OSM extract, GTFS zip, generated config, the
  built routing index, and the runtime database.

No Dockerfile: we use the upstream `ghcr.io/motis-project/motis:latest` image
directly.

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

`infra/postgres/refresh.sh` runs on guy-cloud nightly via cron (23:30 Israel time).
Manual runs anywhere. Takes ~90s on M4 Pro, ~3min on A1.

Crontab on guy-cloud:
```
30 23 * * * /home/guy/nativ/infra/postgres/refresh.sh >> /home/guy/nativ/infra/postgres/refresh-cron.log 2>&1
```

## Things to NOT do

- Don't suggest OTP2 instead of MOTIS. We made that decision deliberately.
- Don't suggest user-friendly ORMs (Prisma, Drizzle) for Phase 2-3. Hand-written
  SQL is fine at this scale and matches our "no premature abstraction" stance.
- Don't suggest Nx for the monorepo. We chose pnpm workspaces.
- Don't introduce new infrastructure components without checking with Guy first.
- Don't directly edit `pgdata/` or anything inside it. Postgres owns those files.
- Don't commit `.env`, `data/`, `pgdata/`, or `*.log`.
- Don't suggest editing `infra/motis/data/config.yml` directly on running systems.
  The `setup.sh` script regenerates it correctly. If config needs to change,
  edit `setup.sh` and re-run.

## How to operate

- Always read `infra/postgres/refresh.log` if anything DB-related fails.
- Use `docker exec -it nativ-pg psql -U nativ -d nativ` to run ad-hoc queries.
- For running services: `cd infra/<service>/ && docker compose up -d --build`.
- For changes to take effect on guy-cloud: `ssh guy-cloud "cd ~/nativ && git pull"`.
- To bring up MOTIS from any state: `cd infra/motis && ./setup.sh`. Read
  `infra/motis/setup.log` if it fails.
- MOTIS API health check:
  `curl -s 'http://localhost:8080/api/v1/geocode?text=Tel%20Aviv'`
