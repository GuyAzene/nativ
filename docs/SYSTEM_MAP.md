# Nativ — System Map (source of truth)

A full description of every data source, container, datastore object, API endpoint,
pre/post-process, and scheduled routine. Layered top (external inputs) → bottom
(clients). Secrets are referred to by env-var NAME only.

---

## 0. One-paragraph overview

Nativ ingests Israel's national GTFS feed (Ministry of Transport), the Tel Aviv
Busofash weekend GTFS feed, a Geofabrik OSM extract, and the MoT SIRI-SM realtime
feed. A nightly pipeline loads/derives everything into **Postgres + PostGIS** and
rebuilds two routing engines (**MOTIS** and **OTP2**). A **Bun/Hono TypeScript API**
sits in front: it answers stop/departure queries from Postgres (+ a live SIRI
overlay) and journey queries by calling a routing engine and running a long
curation/scoring/bundle pipeline. The API is published at `https://nativ.azene.co`
via a Cloudflare tunnel. The **native SwiftUI iOS app** is the client; it calls
`POST /plan/otp2` (primary) with `POST /plan?pipeline=v2` (fallback), reads nearby
stops + live departures, and does its own address search via Apple MapKit.

---

## 1. External data sources ("what we get from whom")

| # | Source | URL / endpoint (name) | What | Cadence | Consumed by |
|---|--------|----------------------|------|---------|-------------|
| 1 | **MoT national GTFS** | `https://gtfs.mot.gov.il/gtfsfiles/israel-public-transportation.zip` | National schedule: agency, routes, stops, calendar, trips, stop_times, shapes (~12M stop_times). 10-day validity. | Nightly download | Postgres import + MOTIS + OTP2 |
| 2 | **TLV Busofash GTFS** | `https://opendatasource.tel-aviv.gov.il/.../gtfs.zip` | Tel Aviv weekend (Fri/Sat + holidays) Shabbat service, ~37 routes / ~1k stops. Publisher: HopOn for TLV municipality. | Nightly (non-fatal) | Postgres `tlv` schema → merged into public; MOTIS 2nd dataset |
| 3 | **Geofabrik OSM** | `https://download.geofabrik.de/asia/israel-and-palestine-latest.osm.pbf` (~121 MB) | Street network for realistic walking/transfers. | On setup / refresh | MOTIS + OTP2 graph build |
| 4 | **MoT SIRI-SM realtime** | `MOT_SIRI_BASE_URL` + `MOT_SIRI_KEY` (IP-locked) | Live vehicle positions + ETAs (StopMonitoring). | Polled every ~30s | SIRI bridge → GTFS-RT, `/departures`, `veh_obs` archive |
| 5 | **Hasadna Open Bus Stride** | Stride historical SIRI archive API | Historical vehicle crossings → per-line headway CV backfill. | Manual / periodic | `infra/reliability/stride-cv.ts` → `line_reliability` |
| 6 | **Apple MapKit** | `MKLocalSearchCompleter` / `MKLocalSearch` (on-device) | Address/POI geocoding for the app's search. Not a server source. | Per keystroke (client) | iOS app only |

---

## 2. Containers (Docker, all on external network `nativ-network`)

| Container | Image | Compose file | Port (host:container) | Role | Required? |
|-----------|-------|--------------|----------------------|------|-----------|
| `nativ-pg` | `postgres:16-bookworm` + PostGIS (custom Dockerfile) | `infra/postgres/docker-compose.yml` | `127.0.0.1:5432:5432` | Database + PostGIS + all derived objects | Yes |
| `nativ-motis` | `ghcr.io/motis-project/motis:latest` | `infra/motis/docker-compose.yml` | `127.0.0.1:8080:8080` | Routing engine (RAPTOR). `/api/v1/plan`, `/api/v1/geocode` | Yes |
| `nativ-otp2` | `eclipse-temurin:21-jre` + OTP 2.6 jar | `infra/otp2/docker-compose.yml` | `127.0.0.1:8082:8080` | Routing engine (GraphQL). `/otp/routers/default/index/graphql` | Optional (client-primary path) |
| `nativ-api` | `oven/bun:1.2-alpine` (built from `apps/api`) | `infra/api/docker-compose.yml` | `${API_HOST_BIND:-127.0.0.1}:3000:3000` | TS API (Bun + Hono + Zod) | Yes |
| `nativ-siri-bridge` | built from `infra/siri/bridge/Dockerfile` | `infra/siri/docker-compose.yml` | internal `8090` | SIRI poller → GTFS-RT + `/departures` + `veh_obs` writer | Optional (realtime; deploy-host only) |
| `nativ-cloudflared` | `cloudflare/cloudflared:latest` | `infra/cloudflared/docker-compose.yml` | outbound tunnel | Publishes API at `https://nativ.azene.co` (`TUNNEL_TOKEN`) | Optional (public ingress) |

**Service-to-service (by DNS name on `nativ-network`):**
- api → postgres `postgres:5432` (env `PGHOST/PGPORT/PGDATABASE/PGUSER` + `POSTGRES_PASSWORD`)
- api → motis `MOTIS_URL=http://motis:8080`
- api → otp2 `OTP2_URL=http://otp2:8080`
- api → siri bridge `SIRI_BRIDGE_URL=http://siri-bridge:8090` (only where set)
- siri-bridge → postgres (writes `veh_obs`, only if `ARCHIVE_POSITIONS=true`)
- motis → siri-bridge `/gtfsrt.pb` (only if `SIRI_RT_URL` set)
- cloudflared → api `http://nativ-api:3000`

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
| `veh_obs` | partitioned table (30-day) | SIRI bridge | Archived vehicle positions (~16M rows/day) |
| `line_reliability` | table | `stride-cv.ts` (+ future veh_obs) | Per-line headway CV by dow_bucket; source `stride`/`veh_obs` |
| `il_holidays` | table | `eta_calendar.sql` | Israeli holiday → day-type override |

### 3d. Functions
- **Realtime ETA:** `rt_position_eta`, `rt_board_eta` (agency-vs-position decision gate), `rt_orphan_eta`.
- **Calendar:** `eta_day_type` (weekday/friday/shabbat, Sunday=weekday), `eta_bucket` (96×15-min).
- **Rollups:** `eta_extract_seg_obs`, `eta_rebuild_seg_runtime`, `veh_obs_ensure_partition`, `veh_obs_drop_old`.
- **Bundle/path (OTP pipeline):** `recover_corridor_bundles` (reconstruct one-transfer parallel-line bundles Pareto pruned), `build_bundle_trip` (build the real next journey), `find_dest_lines` (lines landing near destination).
- **Benchmark:** `eta_benchmark` (replay archive vs ground truth, asymmetric tolerance buckets).

---

## 4. Routing engines

### MOTIS (`nativ-motis`, :8080) — mature server path (`/plan`)
- Inputs: OSM extract + national GTFS (gtfs-enriched with synthetic `parent_station`/`transfers.txt`) + TLV Busofash 2nd dataset (`build-tlv-feed.sh`).
- Config (`setup.sh` patches): `osr_footpath`, `extend_missing_footpaths`, `use_osm_stop_coordinates`, `merge_dupes_inter_src` (join national+TLV co-located stops).
- API: `GET /api/v1/plan` (timetable RAPTOR, 60 itineraries, 2h window, maxTransfers 2/3/5), `GET /api/v1/geocode`.

### OTP2 (`nativ-otp2`, :8082) — client-primary path (`/plan/otp2`)
- Inputs: OSM + **raw** national GTFS run through a sanitizer (backfill `agency_url`, route_type 8→3, flatten `location_type`, drop translations/fares, strip parent_station).
- `router-config.json`: numItineraries, searchWindow 2h, walk reluctance/boardCost, transfer penalty/slack, mode reluctance, generalized-cost limit, transfer optimization.
- API: `POST /otp/routers/default/index/graphql`.

**Primary/fallback nuance:** server-side MOTIS is the older, fully-featured path; the **current iOS app calls `/plan/otp2` first** (OTP2 + Spiess-Florian bundle layer) and falls back to `/plan?pipeline=v2` (MOTIS) on error.

---

## 5. API endpoints (`apps/api/src`, Bun + Hono + Zod)

| Method · Path | Route file | Backends | What |
|---------------|-----------|----------|------|
| `GET /health` | `routes/health.ts` | none | Liveness |
| `GET /stops` | `routes/stops.ts` | Postgres (PostGIS) | Nearby stops within radius |
| `GET /stops/:id` | `routes/stops.ts` | Postgres | Single stop metadata |
| `GET /stops/:id/upcoming` | `routes/stops.ts` | Postgres static + SIRI bridge `/departures` + `rt_board_eta`/`rt_orphan_eta` | Departures + live overlay |
| `GET /geocode` | `routes/geocode.ts` | MOTIS geocode | Text→places (proximity re-rank) |
| `POST /plan` | `routes/plan.ts` | MOTIS + Postgres | MOTIS journey pipeline (v1 filters / v2 aggregate) |
| `POST /plan/otp2` | `routes/plan-otp.ts` | OTP2 + Postgres | OTP2 journey pipeline + bundle layer |

### 5a. `POST /plan/otp2` pipeline (client primary)
1. **OTP2 GraphQL** → 12 itineraries (`otp.ts`).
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

### 5b. `POST /plan` pipeline (MOTIS, `?pipeline=v2`)
MOTIS plan (60 + direct-only, merge/dedupe) → leg shaping → alternate lines (`fetchAlternateLines`) → **synthesizers** (earlier-trip, bus→train, common-transfer-point) → **v2:** enrich headway (`enrichLegsWithHeadway`, sets `degraded_routing` if >50% trip_id miss) → **aggregate** (`aggregate.ts`) → **score** (`score.ts`) → **tier** (`tier.ts`) → **missed-cycle buffer** (`buffer.ts`) → **strict dominance** (`dominance.ts`) → **Postgres line enrichment** (`enrich.ts`) → **PlanV2Response**. (v1 path: strict-dominance + transit-worse-than-walk + direct-vs-transfer filters instead of aggregate/score.)

### 5c. PlanV2Response (the stable client contract)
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

### 5d. Realtime overlay (`/stops/:id/upcoming`)
static stop_times → fetch SIRI bridge `/departures?stop_code=` → per arrival `rt_board_eta()` (agency vs position-snapped ETA gate) → orphans via `rt_orphan_eta()` → dedupe grey vs live within ±150s.

---

## 6. SIRI bridge (`nativ-siri-bridge`, :8090) — continuous, deploy-host only
- Polls `MOT_SIRI_BASE_URL` every `SIRI_POLL_INTERVAL_MS` (~30s).
- **Data-quality filters** (`siri.ts`): reject ghost `DatedVehicleJourneyRef="0"`; "live" iff `VehicleLocation` present (not the `Monitored` flag); not-departed iff `AimedArrivalTime` present; stale-ETA plausibility gating in `rt_board_eta`.
- Trip identity key: `(LineRef, OriginAimedDepartureTime)` ↔ GTFS `(route_id, first-stop-departure)` — durable across feed republications.
- Outputs: `GET /gtfsrt.pb` (for MOTIS, if wired), `GET /departures?stop_code=` (for API), writes `veh_obs` (if `ARCHIVE_POSITIONS=true`).
- GTFS-RT from busnearby (`api.busnear.by`) is intentionally NOT wired (own SIRI feed is primary).

---

## 7. Scheduled routines

### Nightly cron — deploy-host, 23:30 Asia/Jerusalem
`30 23 * * * infra/postgres/refresh.sh >> infra/postgres/refresh-cron.log 2>&1`
Ordered chain in `refresh.sh` (most steps non-fatal; MOTIS step is load-bearing):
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
11. **Chain `motis/refresh.sh`** (copy GTFS, rebuild TLV feed, re-import index, restart). Load-bearing.
12. **Chain `otp2/refresh.sh`** if `graph.obj` exists (non-fatal; briefly stops MOTIS, always restarts).

Atomicity: chaining (not two crons) avoids the trips↔index skew window; `degraded_routing` surfaces residual skew.

### Continuous
- SIRI bridge poll loop (~30s) → GTFS-RT + `/departures` + `veh_obs`.

### Manual / periodic
- `infra/reliability/stride-cv.ts` → SQL upserts into `line_reliability`.

---

## 8. Pre-process / post-process inventory

**Pre (ingest):** BOM strip; `trips.txt` QUOTE `E'\b'` (stray `"`); calendar YYYYMMDD→date; OTP GTFS sanitizer (agency_url / route_type 8→3 / location_type / drop translations+fares / strip parent_station); TLV stop reconciliation (stop_code + 100m); gtfs-enrich parent_station+transfers for MOTIS.

**Post (serve):** synthesizers (earlier-trip, bus→train, common-transfer); curation filters (strict-dominance, transit-worse-than-walk, direct-vs-transfer, redundant-transfer, walking-tiebreak); aggregation→score→tier→buffer; Postgres line enrichment; Spiess-Florian bundle layer; dedup (per-line, adjacent-alight, far-future); realtime overlay + ETA correction.

---

## 9. Clients

### iOS app (`apps/ios`) — native SwiftUI, iOS 26, dark, map-first (Ruter-inspired)
- **NativCore** (Foundation pkg): DTOs (Plan/Stop/Geocode), `APIClient` (base `https://nativ.azene.co`, 10s), Core logic (JerusalemTime, ItineraryScoring [WALK 1.75/INITIAL_WAIT 1.0/TRANSFER_WAIT 0.7], Headsign, Geo, TripPresentation: cardToTripCard/sortByMode/computeLabels/legGlyph), OperatorBrand catalog.
- **App** (SwiftUI): tabs Travel / Lines / You. `TravelView` = one persistent Apple Map + draggable bottom sheet; search opens `PlaceSearchSheet` (Apple `MKLocalSearch`, NOT server `/geocode`); selecting a route draws polylines on the map + `TripDetailSheet` timeline.
- **Endpoints used:** `GET /stops`, `GET /stops/:id/upcoming`, `POST /plan/otp2` (→ `POST /plan?pipeline=v2` fallback). Geocoding is on-device Apple MapKit.

### Legacy (archived): Expo/React-Native `apps/mobile` — kept for reference, not built.

---

## 10. Layer summary (for the diagram)

```
EXTERNAL:   MoT GTFS · TLV GTFS · Geofabrik OSM · MoT SIRI · Hasadna Stride        (+ Apple MapKit on client)
INGEST/CRON: refresh.sh (nightly 23:30) → sanitize/import/derive ; SIRI bridge (30s) ; stride-cv (manual)
STORAGE:    Postgres+PostGIS  (GTFS tables · matviews · seg_runtime · veh_obs · line_reliability · functions)
ENGINES:    MOTIS (:8080)   ·   OTP2 (:8082)
API:        nativ-api (:3000)  /health /stops /stops/:id/upcoming /geocode /plan /plan/otp2
EDGE:       cloudflared → https://nativ.azene.co
CLIENT:     iOS SwiftUI app (Travel/Lines/You)
```
