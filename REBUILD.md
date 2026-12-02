# The December 2026 rebuild

Branch `GuyAzene/nativ-rebuild`. The goal settled on: remove dead weight,
make the code readable, and keep routing exactly as it was. Nothing new was
built; everything deferred is one line in [docs/BACKLOG.md](docs/BACKLOG.md),
and version upgrades wait on branch `GuyAzene/nativ-upgrades`.

## Before and after

Tracked files and lines, `main` against this branch:

| Area | Files before | Files after | Lines before | Lines after |
|---|---|---|---|---|
| root files | 10 | 6 | 11,904 | 231 |
| apps/api | 23 | 38 | 5,237 | 3,803 |
| apps/ios | 53 | 52 | 5,427 | 5,472 |
| apps/convex | 12 | 0 | 453 | 0 |
| docs | 16 | 5 | 3,069 | 459 |
| infra/postgres | 28 | 23 | 2,690 | 2,030 |
| infra/otp2 | 9 | 8 | 298 | 407 |
| infra/dokploy | 6 | 5 | 262 | 139 |
| infra/api, infra/cloudflared, infra/*.sh | 11 | 10 | 338 | 398 |
| infra/diagrams, infra/gtfs-enrich, infra/reliability | 13 | 0 | 1,263 | 0 |
| quality (new) | 0 | 21 | 0 | 2,240 |
| .github | 1 | 1 | 62 | 62 |
| **Total** | **182** | **169** | **31,003** | **15,241** |

- The root drop is the pnpm workspace (an 11,100-line lockfile) that only
  the Convex scaffold used.
- `apps/api` has more files and fewer lines: the 2,003-line `/plan` handler
  plus its helpers (3,449 lines in 6 files) became `apps/api/src/plan/`, 17
  files and 1,928 lines, one step or rule family per file.
- `apps/ios` grew by a test fixture (a saved `/plan` response) and lost
  unused code; NativCore builds and `swift run NativCoreCheck` passes. The
  app target needs Xcode, which this machine lacks, so it was not built.
- `quality/` is new: the harness that checks the 27 test trips against
  Moovit and Google, with the baseline and this branch's captures.

## What was deleted, and why

| What | Why |
|---|---|
| `apps/convex`, root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.infisical.json.example` | Accounts were never built; nothing used the scaffold or the workspace. Recoverable from git. |
| `routes/plan-otp.ts`, `routes/plan/{aggregate,bundle,enrich,otp-aggregate}.ts`, `headway.ts` | Rewritten as `apps/api/src/plan/` (same behaviour, see below); the MOTIS-era leftovers inside them went with them. |
| 13 docs (history, research, corpus studies, system map, runbook, Dokploy notes, diagram prompt) and 4 folder READMEs | Investigation logs, mostly out of date. Replaced by README, ARCHITECTURE, ROUTING, OPERATIONS, SECRETS and BACKLOG. |
| `infra/diagrams` (d2 sources and SVGs) | Out of date with the system; ARCHITECTURE.md has the table they drew. |
| `infra/postgres/refresh.sh`, `tlv-refresh.sh`, `import.sql`, `post_import.sql`, four `tlv-*.sql`, `shapes_post.sql`, `dest_lines.sql`, `bundle_trip.sql`, `veh_obs_maintain.sql`, `infra/otp2/refresh.sh`, `setup.sh`, `infra/dokploy/rebuild-otp.sh` | Two loaders and three graph scripts became one loader (`load-feed.sh` + `sql/`) and one builder (`build-graph.sh`), both on the shared logged steps of `infra/lib.sh`. |
| `infra/gtfs-enrich` (Python pole clustering) | Replaced by one SQL file, `stop_clusters.sql`, run inside the same load. |
| `line_reliability.sql`, `infra/reliability/stride-cv.ts` | A hand-filled table of per-line variability keyed by line number (which many routes share). One variability for every line instead. |
| `eta_benchmark.sql` | A developer diagnostic that ran every night. |
| `stop_aliases` and the Tel Aviv feed in the OTP graph | Main's graph never had the Tel Aviv feed; it stays out (BACKLOG). |
| `api-deploy` in `nativ-ops.sh` | On the server it would start a second API stack beside Dokploy's; it is `make api-deploy`, local only. |
| iOS `Geocode.swift`, `two-tap-picker-research.md`, unused TripCard projections and helpers | The server geocoder is gone (MapKit search on the device); the rest had no reader. |
| Unused SQL output and declarations (headway quartiles, `n_points`, 12 variables in `rt_eta.sql`, `psql_cmd`) | Nothing read them. |

Comments that read like a research log (CP2, Stage 0, research6, the
retired SIRI bridge, MOTIS) were rewritten to say what the code does, and
every em dash went.

## Routing: what is the same and what is not

On the 27 test trips the 108 cards the server sends, in its order, match
main on lines, stops and minute timings. Main's live API (`nativ-api`) and
this branch answered the same trips on the same OTP, 27 of 27 identical,
and again after a full reload of the test database. The quality counts are
unchanged: 39 of 52 agreed routes, 46 of 108 nonsense cards, p50 0.3 s.

Exceptions and limits:

- **Headways.** 9 of 202 per-line headways differ, on 8 cards across 5
  trips (Dizengoff-Azrieli, Haifa-Nahariya, Nazareth-Haifa, Azrieli-BGU,
  Eilat-TLV). This branch looks up a headway for every line it shows; main
  left lines outside its headway map empty. The app does not show them today.
- **Score and phone order.** The captures do not record `score`,
  `group_key` or `effective_headway_seconds`, and the phone sorts by score
  (`ResultsViewModel.swift`), so phone order is unverified. Direct cards of
  3 min or less now get the short-ride penalty main's direct cost lacked.
- **JSON.** Full JSON equality was not checked. Known wire changes:
  `pipeline` is `"otp2"` (was `"v2"`), each card has a new `kind`, and main's
  `diagnostics`, `variants`, `score_breakdown` and `tier` are no longer sent.
  `Plan.swift` decodes none of them.
- **Weekends.** The test trips are a Thursday. The Tel Aviv weekend lines
  are now loaded into Postgres (main's loader loaded none), so on Fridays and
  Saturdays `/plan` can show a one-seat ride on one. Main's own code on this
  branch's database does the same (Reichman to Jabotinsky, Friday 20:30: one
  direct 953 card; main's live API shows none). The difference is the data.
- **Line variability.** Main read per-line variability from
  `line_reliability` when the table had rows; this branch uses 0.4 for
  every line. Main's local database gave the same cards on all 27 trips, so
  it had no effect there. If production's table has rows, production card
  order can differ.
- **Main quirk kept.** Weekend headways and bundles still find nothing
  (`fri`/`sat` against `friday`/`saturday`), as on main (BACKLOG).
- **Main bug not carried.** Main compared "sane" itineraries with candidate
  itineraries by mismatched index; it never fired on the 27 trips, and the
  rebuild indexes one list.

## Versions, schema, logging

- **Versions** are as on main: Postgres 16 with PostGIS 3, OTP 2.6.0, the
  same Bun and npm packages. Postgres 19 and OTP 2.10 are on
  `GuyAzene/nativ-upgrades`.
- **MoT feed.** `gtfs_load.sql` loads every file by column name and warns
  about any column added or missing, so feed changes show up in the nightly
  summary instead of loading into wrong columns. `sanitize_gtfs.py` fixes
  what OTP's parser rejects (empty `agency_url`, `route_type` 8, stations
  used as stops, old `translations.txt`).
- **Logging.** The API writes one line per request, with each `/plan`
  step's time and card counts. The ops scripts run named steps through
  `infra/lib.sh`; the nightly ends with every warning from every step and
  one done or FAILED line.
- **Memory.** The OTP 2.6 graph build needs a 10 GB heap (11.2 GB peak,
  about 150 s; 8 GB runs out). On the 12 GB host OTP is stopped while it
  builds, as before. Figures in docs/OPERATIONS.md.

## Test stack used here (stopped)

- Postgres: container `nativ-rb-pg16` (port 5442, 3 GB limit, volume
  `nativ-rb_pgdata16`), throwaway password in `data/test-stack/pg.env`.
  Start it with `docker start nativ-rb-pg16`; reload it with
  `PG_CONTAINER=nativ-rb-pg16 SKIP_DOWNLOAD=1 ./infra/postgres/load-feed.sh`.
- API: from `apps/api`, with the variables of `data/test-stack/pg.env`
  exported, `PGHOST=127.0.0.1 PGPORT=5442 PGDATABASE=nativ PGUSER=nativ
  OTP2_URL=http://localhost:8082 PORT=3100 bun src/index.ts`. It reads the
  baseline OTP on 8082 and does not change it.
- Volume `nativ-rb_pgdata19` holds the Postgres 19 trial for the upgrades
  branch.
