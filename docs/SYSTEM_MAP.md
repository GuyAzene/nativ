# Nativ — System Map (source of truth)

A full description of every data source, container, datastore object, API endpoint,
pre/post-process, and scheduled routine. Layered top (external inputs) → bottom
(clients). Secrets are referred to by env-var NAME only.

> **Visual map:** `infra/diagrams/` (rendered with `make diagrams`) —
> [topology](../infra/diagrams/topology.svg) · [dataflow](../infra/diagrams/dataflow.svg) ·
> [pipeline](../infra/diagrams/pipeline.svg) · [secrets](../infra/diagrams/secrets.svg).
> This prose doc and the diagrams describe the same system; keep both in step.
>
> _Verified against commit `cbf5e1a` (2026-06-08)._

---

## 0. One-paragraph overview

Nativ ingests Israel's national GTFS feed (Ministry of Transport), the Tel Aviv
Busofash weekend GTFS feed, a Geofabrik OSM extract, and the MoT SIRI-SM realtime
feed. A nightly pipeline loads/derives everything into **Postgres + PostGIS** and
rebuilds the **OTP2** routing engine (the one and only router; an earlier MOTIS
engine has been fully removed). A **Bun/Hono TypeScript API**
sits in front: it answers stop/departure queries from Postgres (+ a live SIRI
overlay) and journey queries by calling OTP2 and running a long
curation/scoring/bundle pipeline. The API is published at `https://api.nativ-app.com`
via a Cloudflare tunnel. The **native SwiftUI iOS app** is the client; it calls
`POST /plan` (OTP2), reads nearby stops + live departures, and does its own
address search via Apple MapKit.

---

## 1. External data sources ("what we get from whom")

| # | Source | URL / endpoint (name) | What | Cadence | Consumed by |
|---|--------|----------------------|------|---------|-------------|
| 1 | **MoT national GTFS** | `https://gtfs.mot.gov.il/gtfsfiles/israel-public-transportation.zip` | National schedule: agency, routes, stops, calendar, trips, stop_times, shapes (~12M stop_times). 10-day validity. | Nightly download | Postgres import + OTP2 |
| 2 | **TLV Busofash GTFS** | `https://opendatasource.tel-aviv.gov.il/.../gtfs.zip` | Tel Aviv weekend (Fri/Sat + holidays) Shabbat service, ~37 routes / ~1k stops. Publisher: HopOn for TLV municipality. | Nightly (non-fatal) | Postgres `tlv` schema → merged into public (so OTP2 routes it jointly) |
| 3 | **Geofabrik OSM** | `https://download.geofabrik.de/asia/israel-and-palestine-latest.osm.pbf` (~121 MB) | Street network for realistic walking/transfers. | On setup / refresh | OTP2 graph build |
| 4 | **MoT SIRI-SM realtime** | `MOT_SIRI_BASE_URL` + `MOT_SIRI_KEY` (IP-locked) | Live vehicle positions + ETAs (StopMonitoring + AllActiveTrips). | Queried directly by the API; snapshot poll ~15s (`SIRI_POLL_INTERVAL_MS`) | **`apps/api/src/siri.ts`** (the SIRI→GTFS-RT bridge is RETIRED) → live overlay on `/stops/:id/upcoming` + `/lines/vehicles` + `veh_obs` archive |
| 5 | **Hasadna Open Bus Stride** | Stride historical SIRI archive API | Historical vehicle crossings → per-line headway CV backfill. | Manual / periodic | `infra/reliability/stride-cv.ts` → `line_reliability` |
| 6 | **Apple MapKit** | `MKLocalSearchCompleter` / `MKLocalSearch` (on-device) | Address/POI geocoding for the app's search. Not a server source. | Per keystroke (client) | iOS app only |

---

## 2. Containers (Docker, all on external network `nativ-network`)

| Container | Image | Service base (single source) | Port (host:container) | Role | Required? |
|-----------|-------|------------------------------|----------------------|------|-----------|
| `nativ-pg` | `postgres:16-bookworm` + PostGIS (custom Dockerfile) | `infra/postgres/compose.yml` | `127.0.0.1:5432:5432` | Database + PostGIS + all derived objects | Yes |
| `nativ-otp2` | `eclipse-temurin:21-jre` + OTP 2.6 jar | `infra/otp2/compose.yml` | `127.0.0.1:8082:8080` | Routing engine (GraphQL), the only router. `/otp/routers/default/index/graphql` | Yes |
| `nativ-api` | `oven/bun:1.2-alpine` (built from `apps/api`) | `infra/api/compose.yml` | `${API_HOST_BIND:-127.0.0.1}:3000:3000` | TS API (Bun + Hono + Zod) | Yes |
| `nativ-cloudflared` | `cloudflare/cloudflared:latest` | (Dokploy app / `infra/cloudflared/compose.yml`) | outbound tunnel | Publishes API at `https://api.nativ-app.com` (`TUNNEL_TOKEN`) | Optional (public ingress) |

> **One source of truth.** Each service body is defined ONCE in its `infra/<svc>/compose.yml`
> base (env-neutral: build, named volume, command, TZ). **Local dev** aggregates all three via
> the repo-root `compose.yml` (`include`) + `compose.override.yml` (host ports + otp2 bind-mounts)
> — `make up`. **Production (Dokploy)** consumes the same bases as **two independent apps**:
> a **data layer** (`nativ-pg` + `nativ-otp2`, `infra/dokploy/data.compose.yml`) and a separate
> **`nativ-api`** Compose app (`infra/api/compose.yml`) that redeploys on its own (CI auto-deploy).
> Cross-app, the API reaches the data services by container name over `dokploy-network`. Full
> runbook: **`docs/DOKPLOY.md`**.
>
> **Retired:** the `nativ-siri-bridge` (`infra/siri/`), **Kestra** (`infra/kestra/`) and
> **Grafana** (`infra/grafana/`) were **removed**. The API queries MoT SIRI directly
> (`apps/api/src/siri.ts`, TLS intermediate vendored in `apps/api/certs/`); ops orchestration
> (nightly refresh, backups, health) is now a Dokploy Scheduled Task running the
> `infra/dokploy/` ops scripts.

**Service-to-service (by DNS name on `nativ-network`):**
- api → postgres `postgres:5432` (env `PGHOST/PGPORT/PGDATABASE/PGUSER` + `POSTGRES_PASSWORD`)
- api → otp2 `OTP2_URL=http://otp2:8080`
- api → MoT SIRI **directly** (`MOT_SIRI_BASE_URL`/`_KEY`); writes `veh_obs` if `ARCHIVE_POSITIONS=true`
- cloudflared → api `http://nativ-api:3000`
- nightly ops container → host docker socket (backup / refresh / OTP rebuild via `infra/dokploy/`)

---

## 3. Postgres objects (datastore)

### 3a. National GTFS tables (`schema.sql`, dropped+recreated each refresh)
`agency`, `routes`, `stops`, `calendar`, `trips`, `stop_times`, `shapes`.
- Times stored as **text** (GTFS allows >24h, e.g. `25:30:00`). IDs **text** (cross-feed collisions).
- FKs only on real relationships (trips→routes, trips→calendar); none on stop_times (bulk-load speed).

### 3b. TLV staging (`tlv-*.sql`)
- `tlv` schema mirrors public tables + `tlv.calendar_dates` (holiday exceptions) + `tlv.stop_map`.
- **Reconciliation:** TLV stop ↔ national by `stop_code` + nearest national pole ≤100m (~990/1027 joint, ~37 new tagged `zone_id='__tlv_added__'`). Then routes/trips/stop_times appended into `public.*` by `tlv-merge.sql`.

### 3c. Derived / persistent objects
| Object | Type | Built by | Purpose |
|--------|------|----------|---------|
| `stops.geom` + `stops_geom_gix` | column + GIST index | `post_import.sql` | Spatial nearby-stop queries |
| `stops_parent_station_idx` | btree | `post_import.sql` | Pole→station clustering (enrichment, hot path) |
| `route_rep_stop` | matview | `headway.sql` | Representative stop per (route, direction) |
| `route_headway` | matview | `headway.sql` | Median headway per (route, direction, dow_bucket, hour). Drives risk-premium + missed-cycle buffer |
| `shape_geom` | table (LineString geom+geog) | `shapes_post.sql` | Snap live vehicle to route (realtime ETA) |
| `seg_def` | table | `seg_def.sql` | Stop-pair segment defs + scheduled_sec (rebuilt each refresh) |
| `seg_obs` | table (30-day) | `seg_runtime.sql` `eta_extract_seg_obs()` | Raw observed segment crossings from `veh_obs` |
| `seg_runtime` | table | `eta_rebuild_seg_runtime()` | p15/p50/p85 observed travel time per (stop-pair, day_type, 15-min bucket) |
| `veh_obs` | partitioned table (30-day) | API `siri.ts` (`ARCHIVE_POSITIONS`) | Archived vehicle positions (~16M rows/day) |
| `line_reliability` | table | `stride-cv.ts` (+ future veh_obs) | Per-line headway CV by dow_bucket; source `stride`/`veh_obs` |
| `il_holidays` | table | `eta_calendar.sql` | Israeli holiday → day-type override |

### 3d. Functions
- **Realtime ETA:** `rt_position_eta`, `rt_board_eta` (agency-vs-position decision gate), `rt_orphan_eta`.
- **Calendar:** `eta_day_type` (weekday/friday/shabbat, Sunday=weekday), `eta_bucket` (96×15-min).
- **Rollups:** `eta_extract_seg_obs`, `eta_rebuild_seg_runtime`, `veh_obs_ensure_partition`, `veh_obs_drop_old`.
- **Bundle/path (OTP pipeline):** `recover_corridor_bundles` (reconstruct one-transfer parallel-line bundles Pareto pruned), `build_bundle_trip` (build the real next journey), `find_dest_lines` (lines landing near destination).
- **Benchmark:** `eta_benchmark` (replay archive vs ground truth, asymmetric tolerance buckets).

---

## 4. Routing engine

### OTP2 (`nativ-otp2`, :8082) — the one and only router (`POST /plan`)
- Inputs: OSM + national GTFS run through a sanitizer (backfill `agency_url`, route_type 8→3, flatten `location_type`, drop translations/fares) + `gtfs-enrich` synthetic `parent_station`/`transfers.txt`. TLV Busofash is merged into the national `public` tables (so it routes jointly with no separate dataset).
- `router-config.json`: numItineraries, searchWindow 2h, walk reluctance/boardCost, transfer penalty/slack, mode reluctance, generalized-cost limit, transfer optimization, `filterItinerariesWithSameFirstOrLastTrip: false`.
- API: `POST /otp/routers/default/index/graphql` (the API reaches it via `OTP2_URL`).

A MOTIS engine previously ran in parallel as a comparison path (`/plan/motis`,
`/geocode`); it has been **fully removed** (container, `infra/motis/`, MOTIS
client code, and both routes). The iOS app calls `POST /plan` (OTP2) only.

---

## 5. API endpoints (`apps/api/src`, Bun + Hono + Zod)

| Method · Path | Route file | Backends | What |
|---------------|-----------|----------|------|
| `GET /health` | `routes/health.ts` | none | Liveness |
| `GET /stops` | `routes/stops.ts` | Postgres (PostGIS) | Nearby stops within radius |
| `GET /stops/:id` | `routes/stops.ts` | Postgres | Single stop metadata |
| `GET /stops/:id/upcoming` | `routes/stops.ts` | Postgres static + SIRI `/departures` + `rt_board_eta`/`rt_orphan_eta` | Departures + live overlay |
| `POST /plan` | `routes/plan-otp.ts` | OTP2 + Postgres | OTP2 journey pipeline + bundle layer |
| `GET /lines/*` | `routes/lines.ts` | Postgres + SIRI | Line shape/stops + live vehicle positions |

(There is no server geocoder: the iOS app geocodes on-device via Apple MapKit.)

### 5a. `POST /plan` pipeline (OTP2) — see [`pipeline.d2`](../infra/diagrams/pipeline.svg) for the full 14-stage view
1. **OTP2 GraphQL** → 24 itineraries (`otp.ts`, `OTP_NUM_ITINERARIES=24`).
2. **Shape + backfill** from Postgres: clean stop names, `parent_station`, `agency_id`, `route_type`.
3. **aggregateOtp** → group by (boarding_parent, alighting_parent, mode_pattern) → cards.
4. **Corridor-bundle recovery** (`recover_corridor_bundles`) — rebuild parallel-line bundles OTP's Pareto front pruned.
5. **Headway lookup** (`route_headway`) + **line reliability CV** (`line_reliability`) per line.
6. **Spiess-Florian bundle scoring** (`plan/bundle.ts`): greedy attractive-set + variance-corrected combined-frequency wait `E[W]=(H/2)(1+CV²)`.
7. **Unified generalized-cost** scoring across OTP cards + bundle cards (W_WALK 1.75, W_WAIT 1.0, TRANSFER_PENALTY 300, DEFAULT_HEADWAY 900).
8. **Bundle trip materialization** (`build_bundle_trip`) — real stops/times for bundle cards.
9. **Dedup**: per-line lowest-cost, adjacent-alighting (≤200m) merge, far-future cutoff (60 min).
10. **Dest-side enrichment** (`find_dest_lines`) — add parallel lines that land near destination (cap 5).
→ **PlanV2Response**.

### 5b. PlanV2Response (the stable client contract)
```
{ realtime, pipeline, count,
  cards: [ { group_key, boarding_parent, alighting_parent, mode_pattern,
             representative_idx, score, score_breakdown, tier, tier_reason,
             buffer_*, effective_headway_seconds, displayed_time,
             transit_slots: [ { mode, truncated_count, effective_headway_seconds,
               lines: [ { route_short_name, route_ids, headway_seconds,
                          agency_id, route_type, headsign, source? } ] } ],
             variants: [ { itinerary_idx, transit_lines } ] } ],
  itineraries: [ { duration_seconds, start_time, end_time, transfers,
                   legs: [ { mode, from, to, start_time, end_time,
                             duration_seconds, distance_m, route_short_name,
                             route_long_name, headsign, agency_id, route_type,
                             trip_id, alternate_lines, intermediate_stops,
                             realtime, scheduled_start_time, scheduled_end_time } ] } ],
  degraded_routing?, diagnostics }
```

### 5c. Realtime overlay (`/stops/:id/upcoming`)
static stop_times → **API queries MoT SIRI directly** (`siri.ts` `getStopArrivals(stop_code)`, ~10s cache) → canonical trip join via `DatedVehicleJourneyRef` → per arrival `rt_board_eta()` (agency vs position-snapped ETA gate, `DistanceFromStop` odometer) → staleness gate (`RecordedAtTime`, `SIRI_STALE_MS`) → dedupe grey vs live.

---

## 6. Realtime (SIRI) — queried directly by the API (`apps/api/src/siri.ts`)
The standalone SIRI→GTFS-RT bridge is **retired**; the API talks to MoT SIRI itself (deploy-host
only, IP-locked creds). Two access patterns: per-stop `StopMonitoring` (board, ~10s cache) and an
`AllActiveTrips` snapshot (vehicle map, background poll `SIRI_POLL_INTERVAL_MS` ~15s).
- **Data-quality filters** (`siri.ts`): reject ghost `DatedVehicleJourneyRef="0"`; "live" iff
  `VehicleLocation` present (not the `Monitored` flag); not-departed iff `AimedArrivalTime` present;
  staleness gate on `RecordedAtTime` (`SIRI_STALE_MS`); stale-ETA plausibility gating in `rt_board_eta`.
- **Canonical trip join:** `FramedVehicleJourneyRef.DatedVehicleJourneyRef` (+ `DataFrameRef`) →
  GTFS `trip_id`; fallback `(route_id, OriginAimedDeparture HH:MM)` — durable across republications.
- Writes `veh_obs` (if `ARCHIVE_POSITIONS=true`) → nightly `seg_runtime` rollup.
- GTFS-RT from busnearby (`api.busnear.by`) is intentionally NOT wired (own SIRI feed is primary).

---

## 7. Scheduled routines

### Nightly refresh — a **Dokploy Scheduled Task**, 23:30 Asia/Jerusalem
`nativ-nightly-refresh` (`dokploy-server` type) runs `infra/dokploy/nightly.sh` in an
ephemeral ops container: backup → GTFS DB refresh → **validation gate** → OTP rebuild →
health. The gate aborts before the OTP rebuild if the freshly-imported feed is broken
(count floors + tomorrow-service check). Kestra (which briefly owned this) and the older
OS cron are both retired. Details: **`docs/DOKPLOY.md`**. Ordered chain in `refresh.sh`
(most steps non-fatal; OTP2 rebuild keeps routing fresh):
1. Download MoT GTFS → `schema.sql` → `import.sql` → `post_import.sql`.
2. `shapes_post.sql` (shape geometry).
3. ETA layer: `eta_calendar.sql`, `seg_def.sql`, `seg_runtime.sql`, `eta_benchmark.sql`.
4. OTP path fns: `corridor_bundles.sql`, `bundle_trip.sql`, `dest_lines.sql`.
5. `line_reliability.sql` (schema).
6. Calendar validity sanity check.
7. **TLV**: `tlv-refresh.sh` → `tlv-merge.sql`.
8. `headway.sql` refresh (`route_rep_stop`, `route_headway` CONCURRENTLY).
9. `gtfs-enrich/run.sh` (synthetic `parent_station` + `transfers.txt`).
10. `veh_obs_maintain.sql` + `eta_extract_seg_obs(yesterday)` + `eta_rebuild_seg_runtime(30)`.
11. **Chain `otp2/refresh.sh`** — copy GTFS, sanitize, rebuild the graph, restart the OTP2 container against the same feed.

Atomicity: chaining (not two crons) avoids the trips↔graph skew window that would otherwise serve stale or empty itineraries.

### Continuous
- API SIRI poller (`siri.ts`, ~15s) keeps the vehicle snapshot warm → `/lines/vehicles` + `veh_obs`.

### Manual / periodic
- `infra/reliability/stride-cv.ts` → SQL upserts into `line_reliability`.

---

## 8. Pre-process / post-process inventory

**Pre (ingest):** BOM strip; `trips.txt` QUOTE `E'\b'` (stray `"`); calendar YYYYMMDD→date; OTP GTFS sanitizer (agency_url / route_type 8→3 / location_type / drop translations+fares); TLV stop reconciliation (stop_code + 100m); gtfs-enrich synthetic parent_station+transfers (so OTP2 clusters co-located poles).

**Post (serve):** synthesizers (earlier-trip, bus→train, common-transfer); curation filters (strict-dominance, transit-worse-than-walk, direct-vs-transfer, redundant-transfer, walking-tiebreak); aggregation→score→tier→buffer; Postgres line enrichment; Spiess-Florian bundle layer; dedup (per-line, adjacent-alight, far-future); realtime overlay + ETA correction.

---

## 9. Clients

### iOS app (`apps/ios`) — native SwiftUI, iOS 26, dark, map-first (Ruter-inspired)
- **NativCore** (Foundation pkg): DTOs (Plan/Stop/Geocode), `APIClient` (base `https://api.nativ-app.com`, 10s), Core logic (JerusalemTime, ItineraryScoring [WALK 1.75/INITIAL_WAIT 1.0/TRANSFER_WAIT 0.7], Headsign, Geo, TripPresentation: cardToTripCard/sortByMode/computeLabels/legGlyph), OperatorBrand catalog.
- **App** (SwiftUI): tabs Travel / Lines / You. `TravelView` = one persistent Apple Map + draggable bottom sheet; search opens `PlaceSearchSheet` (Apple `MKLocalSearch` — there is no server geocoder); selecting a route draws polylines on the map + `TripDetailSheet` timeline.
- **Endpoints used:** `GET /stops`, `GET /stops/:id/upcoming`, `POST /plan` (OTP2). Geocoding is on-device Apple MapKit.

### Legacy: the Expo/React-Native `apps/mobile` client was **removed 2026-06-08** (superseded by `apps/ios`).

---

## 10. Layer summary (for the diagram)

```
EXTERNAL:   MoT GTFS · TLV GTFS · Geofabrik OSM · MoT SIRI · Hasadna Stride        (+ Apple MapKit on client)
INGEST:     refresh.sh (Dokploy nightly 23:30) → sanitize/import/derive ; API SIRI poller (~15s) ; stride-cv (manual)
STORAGE:    Postgres+PostGIS  (GTFS tables · matviews · seg_runtime · veh_obs · line_reliability · functions)
ENGINE:     OTP2 (:8082) — the only router
API:        nativ-api (:3000)  /health /stops /stops/:id/upcoming /plan /lines/*
EDGE:       cloudflared → https://api.nativ-app.com
CLIENT:     iOS SwiftUI app (Travel/Lines/You)
```
