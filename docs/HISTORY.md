# Nativ — history

A condensed log of the project's evolution. Useful for Claude Code to understand
why things are the way they are without reading the full chat archive.

## Phase 1 (completed)

### Database setup
- Started with `postgis/postgis:16-3.4` image; discovered it's amd64-only and
  was running under QEMU emulation on guy-cloud's ARM CPU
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
- Initial COPY of stop_times took 87 seconds for 12.3M rows on A1 ARM
- Same operation on M4 Pro: 25 seconds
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
- Started as flat directory at `~/nativ/`
- Restructured to monorepo layout with `infra/postgres/`, `apps/`, `packages/`,
  `docs/`
- Added `package.json` and `pnpm-workspace.yaml` for future TS code
- Migrated guy-cloud's data folders into the new structure without losing the
  12M-row database (stopped container, sudo mv, restarted)

### Cross-machine setup
- Cloned to MacBook at `~/Developer/nativ/`
- Discovered BSD/GNU coreutils differences during first run on Mac
- Fixed `refresh.sh` to be platform-agnostic
- Both machines now run identical pipeline; data identical (12,308,863 rows
  on both)

## Phase 2 (completed)

### Setup process
- First brought MOTIS up by hand on Mac to learn the moving parts: pull image,
  download Israel/Palestine OSM extract from Geofabrik, copy GTFS zip from
  `infra/postgres/data/`, generate `config.yml`, `motis import`, run server.
- Re-doing it on guy-cloud immediately surfaced the UID issue (see Bug 3).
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
   On guy-cloud, `motis config` exited 0 but wrote nothing — same command
   on Mac worked perfectly. MOTIS image runs as `motis` (uid 100);
   guy-cloud's `data/` is owned by uid 1002. Container can't write the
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
- M4 Pro: ~30s from clean state to a working server.
- Oracle A1 ARM (guy-cloud): ~5-10 min for the same.
- Routing query: ~60-150ms each, evaluating 1.0M+ trip calls.

### Validation
- Geocode returns Hebrew stop names verbatim (e.g. `ארלוזורוב/בלוך`).
- `/plan` returns real itineraries with realistic walking legs once
  `osr_footpath: true` is set.
- Same `docker-compose.yml` runs on both machines; only `.env` differs.

## Decisions revisited or reversed

- **OTP2 → MOTIS**: Initial plan was OTP2. Guy pushed back asking for the best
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

## In-flight: SIRI-SM access request

Emailed MoT to request API access to the SIRI-SM (Stop Monitoring) feed for
live arrivals, delays, and cancellations. Awaiting response. Integration plan
lives in `docs/ARCHITECTURE.md` ("Forward-looking: SIRI-SM live data"); not
blocking Phase 3 since the schedule-based routing already works and the API
response shape will reserve a `realtime: false` field for later population.

## Phase 3 plan (future)

TypeScript API:
- `apps/api/` with Bun + Hono
- Endpoints: `/stops?bbox=`, `/plan` (proxies MOTIS), `/stops/:id/upcoming`
- Auth via Better Auth
- Talks to Postgres directly for stop/route queries
- Talks to MOTIS for trip planning

## Phase 4 plan (future)

Expo mobile app:
- `apps/mobile/` with Expo + React Native
- Map screen with Google Maps SDK
- Search and stop pages
- Plan screen with from/to inputs
- Convex client for user data (separate from API)
