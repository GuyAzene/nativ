# OpenTripPlanner 2 — the routing engine

OTP2 is the **sole** router (no parallel engines). It builds a graph from the OSM
street network + the national GTFS and answers journey queries over GraphQL; the API
reaches it via `OTP2_URL` and exposes it as `POST /plan`.

- **`setup.sh`** — idempotent first build: downloads the OTP shaded jar + the Geofabrik
  OSM extract, runs the GTFS sanitizer, builds the graph (`--build --save`), starts the
  container, health-checks the GraphQL endpoint.
- **`refresh.sh`** — rebuild the graph against a fresh feed (chained from the nightly
  `db-refresh`, so routing never serves a stale graph).
- **`config/router-config.json`** — the OTP2 knobs (searchWindow, walk reluctance, board
  cost, transfer penalties/slack, `filterItinerariesWithSameFirstOrLastTrip: false`, …).

**Config:** `infra/otp2/.env` — all non-secret (UID/GID for the bind mount, JVM heap sizes).

**The graph build, query, and the post-engine `/plan` curation pipeline:** `docs/ROUTING.md`.
