# Diagram prompt for Claude chat

Paste everything in the fenced block below into a fresh Claude.ai chat. It is
self-contained (no repo access needed) and asks for BOTH an SVG artifact and an
Excalidraw `.excalidraw` JSON file. Source of truth: `docs/SYSTEM_MAP.md`.

---

````
You are an expert systems-architecture illustrator. Draw the architecture of
"Nativ", a public-transport app for Israel, from the spec below. Produce TWO
deliverables:

1. A single self-contained **SVG artifact** (clean, presentation-grade, legible
   labels, no external fonts/images). Use a top→bottom layered layout with
   labeled arrows. Make it look like a real architecture diagram, not a flowchart
   of boxes: group layers in shaded swimlanes, color-code by category (see
   legend), use rounded rectangles for components/containers, cylinders for
   datastores, folder/parallelogram shapes for external data sources, and small
   pill labels on the arrows. Include a legend and a title. Target ~1600x1200.

2. An **Excalidraw document** (a downloadable `.excalidraw` JSON file with
   `"type":"excalidraw"`, `version:2`, an `elements` array, and `appState`).
   Same content and layout, hand-drawn style, color-coded, with arrows bound to
   the shapes they connect (use `startBinding`/`endBinding` with element ids).

Both must show the same system. Do not omit anything in the spec. Label every
arrow with what flows and (where given) the cadence/protocol.

LEGEND / color categories:
- External data source (slate/grey)
- Ingest & scheduled jobs (amber)
- Datastore: Postgres + PostGIS (blue)
- Routing engine (purple)
- API service (green)
- Edge / tunnel (teal)
- Client app (orange)
- Realtime/SIRI (red)

LAYOUT (top → bottom swimlanes):

LANE 1 — EXTERNAL SOURCES (slate), left→right:
- "MoT national GTFS" (gtfs.mot.gov.il, ~12M stop_times, 10-day validity)
- "TLV Busofash GTFS" (Tel Aviv weekend/Shabbat feed)
- "Geofabrik OSM" (israel-and-palestine .osm.pbf)
- "MoT SIRI-SM realtime" (IP-locked, key) — mark red
- "Hasadna Open Bus Stride" (historical SIRI archive)
- "Apple MapKit" (on-device geocoding) — connect ONLY to the iOS client, dashed

LANE 2 — INGEST & SCHEDULED JOBS (amber):
- "Nightly cron 23:30 Asia/Jerusalem → refresh.sh" — a big amber box listing its
  ordered chain: download GTFS → schema/import/post_import → shapes_post →
  eta_calendar/seg_def/seg_runtime → corridor_bundles/bundle_trip/dest_lines →
  line_reliability → TLV refresh+merge → headway matview refresh → gtfs-enrich
  (parent_station+transfers) → veh_obs maintain + seg_obs extract + seg_runtime
  rebuild → CHAIN motis refresh (load-bearing) → CHAIN otp2 refresh (if graph).
- "SIRI bridge (nativ-siri-bridge :8090)" — red — polls MoT SIRI ~30s; outputs
  GTFS-RT /gtfsrt.pb, /departures, and writes veh_obs.
- "Reliability backfill (stride-cv.ts, manual)" — amber — Stride → line_reliability.

Arrows into Lane 2: source1→cron (nightly download), source2→cron, source3→engines build,
source4→SIRI bridge (~30s poll), source5→reliability backfill.

LANE 3 — STORAGE (blue): one big "Postgres 16 + PostGIS (nativ-pg :5432)"
cylinder/box containing sub-items:
- GTFS tables: agency, routes, stops, calendar, trips, stop_times, shapes
- TLV staging: tlv.* (+ calendar_dates, stop_map) → merged into public
- Matviews: route_rep_stop, route_headway
- ETA layer: shape_geom, seg_def, seg_obs, seg_runtime
- Realtime archive: veh_obs (partitioned, 30-day)
- Reliability: line_reliability (headway CV)
- Functions: rt_position_eta, rt_board_eta, rt_orphan_eta, eta_day_type, eta_bucket,
  recover_corridor_bundles, build_bundle_trip, find_dest_lines, eta_benchmark
Arrows: cron writes/derives everything here; SIRI bridge writes veh_obs;
reliability backfill writes line_reliability; nightly rollup veh_obs→seg_runtime.

LANE 4 — ROUTING ENGINES (purple), side by side:
- "MOTIS (nativ-motis :8080)" — RAPTOR; inputs OSM + GTFS-enriched + TLV 2nd dataset;
  serves /api/v1/plan and /api/v1/geocode. Mature server path.
- "OTP2 (nativ-otp2 :8082)" — GraphQL; inputs OSM + sanitized raw GTFS;
  serves /otp/routers/default/index/graphql. CLIENT-PRIMARY path.
Arrows: cron rebuilds both nightly from the same GTFS. (Optional dashed:
SIRI bridge /gtfsrt.pb → MOTIS if wired.)

LANE 5 — API (green): "nativ-api (Bun + Hono + Zod, :3000)" listing endpoints:
- GET /health
- GET /stops  → Postgres (PostGIS nearby)
- GET /stops/:id → Postgres
- GET /stops/:id/upcoming → Postgres static + SIRI bridge /departures + rt_board_eta/rt_orphan_eta (live overlay)
- GET /geocode → MOTIS geocode
- POST /plan → MOTIS + Postgres (synth → aggregate → score → tier → buffer → dominance → enrich)
- POST /plan/otp2 → OTP2 + Postgres (aggregate → corridor-bundle recovery → headway+CV → Spiess-Florian bundle scoring → unified GC → bundle_trip → dedup → dest enrichment)
Arrows from API: api→postgres (stops/headway/enrichment/reliability/functions),
api→motis (/plan, /geocode), api→otp2 (/plan/otp2), api→siri-bridge (/departures).
Label the /plan/otp2 pipeline as the journey path the app uses; /plan (MOTIS) as fallback.

LANE 6 — EDGE (teal): "Cloudflare Tunnel (nativ-cloudflared)" → publishes
"https://nativ.azene.co". Arrow cloudflared→api (http://nativ-api:3000).

LANE 7 — CLIENT (orange): "iOS app — native SwiftUI (Travel / Lines / You tabs)".
Sub-notes: one persistent Apple Map + bottom sheet (Ruter-style); NativCore pkg
(DTOs, APIClient, scoring, OperatorBrand). It calls:
- GET /stops, GET /stops/:id/upcoming (nearby + live departures)
- POST /plan/otp2 (primary) → POST /plan?pipeline=v2 (fallback)
- Apple MapKit MKLocalSearch for address search (NOT server /geocode) — dashed arrow to Apple MapKit.
Arrow client→https://nativ.azene.co (HTTPS) → tunnel → api.
Note "Legacy Expo/React-Native app (archived)" as a small greyed box, not connected.

KEY NOTES to print as small callouts on the diagram:
- All containers share Docker network "nativ-network"; talk by service name.
- Times stored as text (GTFS 28-hour service day, e.g. 25:30:00).
- TLV stops reconciled to national by stop_code + ≤100m, then merged into public.
- degraded_routing flag set when MOTIS↔Postgres trip_id skew > 50%.
- Secrets by env-var NAME only (POSTGRES_PASSWORD, MOT_SIRI_BASE_URL, MOT_SIRI_KEY,
  TUNNEL_TOKEN, INFISICAL_*); never shown.
- SIRI "live" = VehicleLocation present; ghost trips (DatedVehicleJourneyRef "0") rejected.

Make arrow directions reflect data flow (sources→ingest→storage→engines→api→edge→client,
plus api→engines and api→storage query arrows). Keep text crisp and non-overlapping.
Render the SVG artifact first, then provide the .excalidraw file.
````
