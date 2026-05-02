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

## Phase 2 plan (next)

MOTIS routing engine setup:
1. `infra/motis/` directory with Dockerfile and docker-compose.yml
2. Download Israel OSM extract from Geofabrik
3. Configure MOTIS with GTFS zip + OSM file
4. Build the routing index
5. Run MOTIS server, validate with REST API queries
6. Wire into eventual TS API (Phase 3)

Key technical details from research:
- MOTIS expects GTFS zip (we already have it from Phase 1)
- Needs OSM .pbf file for walking/cycling network
- Uses traffic day bitsets for memory efficiency (~1-2GB for Israel)
- Exposes REST API with OpenAPI spec
- Single C++ binary, Docker container available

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
