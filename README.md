# Nativ

A faster, ad-free public-transport app for Israel, built on the Ministry of
Transport's national GTFS feed. Cleaner UI, better routing, live arrivals.

> **Status: early but substantial.** The data, routing engine, API, and live
> realtime layer are working end to end; a native iOS app is in active
> development. Solo-developer project, shared publicly as a working reference.
> See [Project status](#project-status).

---

## What it does

Nativ turns Israel's open transit data into trip planning and live arrivals:

- Ingests the **national GTFS feed** (~7.6k routes, ~35k stops, ~12M stop-time
  events) into Postgres + PostGIS, refreshed nightly.
- Plans trips with **OpenTripPlanner 2 (OTP2)**, then layers on a deterministic
  post-engine curation pass in the API (Spiess-Florian common-lines bundling,
  parallel-line enrichment, boarding-strategy ranking) so the rider sees a
  small, diverse, useful set of options instead of dozens of near-duplicates.
- Serves **live arrivals and live vehicle positions** by querying the MoT
  **SIRI-SM** interface directly from the API, with position-based ETAs (the
  vehicle's GPS snapped to its route shape) that beat the schedule-bound agency
  countdown.
- Merges a **second feed** (the Tel Aviv municipal weekend / Shabbat service)
  into the national one, reconciled on the national station number, so a single
  search returns both national and weekend departures.

## Architecture

```
nativ/
├── apps/
│   ├── api/        TypeScript API (Bun + Hono + Zod) over Postgres + OTP2 + SIRI
│   └── ios/        native SwiftUI iOS app (NativCore logic pkg + SwiftUI app)
├── infra/
│   ├── postgres/   PostGIS database + GTFS load/refresh pipeline
│   ├── otp2/       OpenTripPlanner 2 routing engine (the router)
│   ├── api/        API container deploy config    ·  cloudflared/  public tunnel
│   ├── dokploy/    Dokploy data-app compose + ops scripts (nightly refresh, deploy)
│   ├── gtfs-enrich/ parent-station / transfer synthesis
│   ├── diagrams/   D2 architecture map (make diagrams)
│   └── secrets-run.sh   Infisical injector (see docs/SECRETS.md)
└── docs/           architecture · runbook · secrets · system map
```

(User auth + data via **Convex** is planned, not yet implemented.)

The backend services (`postgres`, `otp2`, `api`) run as Docker containers on a
shared network and talk by service name. Everything runs on a single machine; a
separate deploy host is optional.

**Routing is OTP2.** `POST /plan` is OTP2, the one and only routing engine.

**Realtime is direct.** The API queries MoT SIRI itself (no separate bridge
service): a single background poller keeps a live-vehicle snapshot warm for
instant line views and archives it for the historic ETA model, and per-stop
departure boards are fetched on demand. (An earlier standalone SIRI→GTFS-RT bridge
was retired; the API vendors the MoT TLS intermediate cert in `apps/api/certs/`.)

### Tech stack

| Layer        | Choice                                                |
|--------------|-------------------------------------------------------|
| Database     | PostgreSQL 16 + PostGIS 3.6 (ARM-native custom image) |
| Routing      | OpenTripPlanner 2 (OTP2)                              |
| API          | Bun + Hono + Zod, `bun:sql` (no ORM)                 |
| Realtime     | MoT SIRI-SM 2.8, queried directly by the API         |
| Mobile       | native SwiftUI, iOS 26, MapKit (in progress)         |
| User data    | Convex                                                 |

## API surface

| Endpoint                       | Purpose                                       |
|--------------------------------|-----------------------------------------------|
| `GET /health`                  | liveness                                      |
| `GET /stops`                   | stops near a coordinate (PostGIS)             |
| `GET /stops/:id/upcoming`      | departures board + live SIRI overlay          |
| `POST /plan`                   | **OTP2** trip planning + curation             |
| `GET /lines/path?trip_id=`     | a line's shape polyline + ordered stops       |
| `GET /lines/vehicles?route_id=`| live vehicle positions on a line              |

Address and place search is done on-device by the iOS app (Apple MapKit
`MKLocalSearch`); the server has no geocoding endpoint.

## Prerequisites

- **Docker** + Docker Compose
- **Bun** >= 1.2 (only if you run the API outside its container)
- ~2 GB free disk (GTFS feed, OSM extract, routing graph)
- macOS or Linux (scripts are BSD/GNU portable; Windows is not targeted)

The national GTFS feed is **public** and downloaded automatically. The realtime
layer needs MoT-issued credentials and an IP allowlist (see
[Realtime](#realtime)).

## Quick start (single machine)

```bash
git clone https://github.com/<you>/nativ.git
cd nativ
docker network create nativ-network

# 1. Database
cp infra/postgres/.env.example infra/postgres/.env   # set POSTGRES_PASSWORD
make up                                               # starts Postgres
./infra/postgres/refresh.sh                           # downloads + loads the GTFS feed (~3 min)

# 2. Routing engine (OTP2 — downloads an OSM extract, builds the graph)
./infra/otp2/setup.sh

# 3. API
cp apps/api/.env.example apps/api/.env               # match POSTGRES_PASSWORD
cp infra/api/.env.example infra/api/.env
make api-deploy

curl -s http://localhost:3000/health
```

After this you have a queryable database on `localhost:5432`, the OTP2 router on
`localhost:8082`, and the API on `localhost:3000`.

Common operations go through the `Makefile`:

```bash
make status        # running containers
make logs          # tail all services
make db-refresh    # re-pull + reload the GTFS feed (also rebuilds the OTP2 graph)
make api-deploy    # rebuild + restart the API
make otp2-setup    # (re)build the OTP2 graph
make help          # all targets
```

### Try the API

```bash
# stops near a coordinate
curl -s "http://localhost:3000/stops?lat=32.0853&lon=34.7818&radius=200"

# plan a trip (Ramat Gan -> southern Tel Aviv) — OTP2
curl -s -X POST http://localhost:3000/plan -H 'content-type: application/json' -d '{
  "from": {"lat": 32.142688, "lon": 34.836188},
  "to":   {"lat": 32.014688, "lon": 34.774563}
}'
```

## The iOS app

`apps/ios/` is a native SwiftUI app (iOS 26, MapKit). Pure logic (DTOs, scoring,
time, headsign parsing, polyline decode) lives in the `NativCore` Swift package
and is CLI-verifiable with `swift run NativCoreCheck`; the SwiftUI app is built
with Xcode (`xcodegen generate` from `apps/ios/`, then build the `Nativ` scheme).
It consumes the same API JSON described above.

(The earlier Expo/React-Native client `apps/mobile/` was removed once the native
SwiftUI app superseded it.)

## Configuration & secrets

Full detail in [`docs/SECRETS.md`](docs/SECRETS.md). In short:

- **Secrets** (passwords, tokens, keys) live in **Infisical** for production and
  are injected at launch by `infra/secrets-run.sh`. For local dev, just put them
  in each gitignored `.env` — it's the fallback.
- **Config** (non-secret per-machine settings) always lives in the per-service
  `.env`. Each `.env.example` is split into `# Secrets` and `# Config` blocks.

`secrets-run.sh` is a no-op pass-through when Infisical isn't configured, so the
stack runs from `.env` alone out of the box.

## Realtime

The API talks to the MoT **SIRI-SM 2.8** interface directly (no separate
service). It requires MoT-issued credentials and a host whose static IP MoT has
allowlisted. Provide these to the API's environment (via `.env` or the secret
manager):

- `MOT_SIRI_BASE_URL`, `MOT_SIRI_KEY` — credentials.
- `SIRI_POLL_INTERVAL_MS` (default 15000) — background snapshot cadence that
  keeps live vehicle positions warm; `0` disables it (per-request fetch).
- `ARCHIVE_POSITIONS` (default true) — archive each snapshot's positions into
  `veh_obs`, the training data for the historic per-segment travel-time model
  that sharpens position-based ETAs.

Where the creds are absent (e.g. local dev, or a non-allowlisted host), realtime
simply stays off and endpoints return the static schedule. The MoT endpoint
serves an incomplete TLS chain; the API vendors the intermediate cert
(`apps/api/certs/`).

## Deploying to a separate host (optional)

The same stack runs on a remote host (e.g. an ARM64 cloud VM): push to GitHub,
`git pull` on the host, and run the same `make` targets. Set
`API_HOST_BIND=0.0.0.0` in `infra/api/.env` to reach the API over a private
network. A nightly refresh (`infra/postgres/refresh.sh`, orchestrated by Kestra —
`make kestra-up`) keeps the data fresh (the MoT feed has a ~10-day validity
window) and rebuilds the OTP2 graph against the new feed. For the full ops +
secrets story see `docs/RUNBOOK.md` and `docs/SECRETS.md`.

## Project status

| Phase | Scope                                       | State          |
|-------|---------------------------------------------|----------------|
| 1     | Postgres + PostGIS GTFS database            | done           |
| 2     | Routing engine (OTP2)                       | done           |
| 3     | TypeScript API + OTP2 curation              | done           |
| -     | TLV weekend feed merge + joint routing      | done           |
| -     | SIRI-SM realtime (direct, live + ETAs)      | done           |
| 4     | Native SwiftUI iOS app                      | in progress    |

More detail in [`docs/`](docs/): architecture, decision history, and a runbook.

## License

TBD.
