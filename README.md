# Nativ

A faster, ad-free public-transport app for Israel, built on the Ministry of
Transport's national GTFS feed. Cleaner UI, better routing, and (in progress)
live arrivals.

> **Status: early but substantial.** The data, routing engine, and API are
> working end to end; the mobile app is the next phase. This is an active
> solo-developer project, shared publicly as a working reference. See
> [Project status](#project-status).

---

## What it does

Nativ turns Israel's open transit data into trip planning:

- Ingests the **national GTFS feed** (~7.6k routes, ~35k stops, ~12M stop-time
  events) into Postgres + PostGIS, refreshed nightly.
- Plans trips with **MOTIS** (a C++ routing engine), then runs the raw
  itineraries through an **OTP2-style result-list curation chain** in the API
  (boarding-strategy synthesizers, strict-dominance and walk-baseline filters)
  so the rider sees a small, diverse, useful set of options instead of dozens of
  near-duplicates.
- Merges a **second feed** (the Tel Aviv municipal weekend / Shabbat service)
  into the national one, reconciled on the national station number, so a single
  search returns both national and weekend departures and lets you transfer
  between them at shared stops.
- Has a **realtime layer** (in progress) against the MoT SIRI-SM interface for
  live vehicle positions and predicted arrivals.

## Architecture

```
nativ/
├── apps/
│   ├── api/        TypeScript API (Bun + Hono + Zod) over Postgres + MOTIS
│   ├── mobile/     Expo + React Native client (in progress)
│   └── convex/     user data (managed, separate from transit data)
├── infra/
│   ├── postgres/   PostGIS database + GTFS load/refresh pipeline
│   ├── motis/      MOTIS routing engine setup + nightly index rebuild
│   ├── api/        API container deploy config
│   ├── gtfs-enrich/ parent-station / transfer synthesis for MOTIS
│   └── siri/       MoT SIRI-SM realtime client (optional)
└── docs/           architecture notes, history, runbook
```

The three backend services (`postgres`, `motis`, `api`) run as Docker containers
on a shared network and talk by service name. Everything runs on a single
machine; a separate deploy host is optional.

### Tech stack

| Layer        | Choice                                                |
|--------------|-------------------------------------------------------|
| Database     | PostgreSQL 16 + PostGIS 3.6 (ARM-native custom image) |
| Routing      | MOTIS                                                  |
| API          | Bun + Hono + Zod, `bun:sql` (no ORM)                  |
| Mobile       | Expo + React Native + Google Maps SDK (in progress)   |
| User data    | Convex                                                 |
| Realtime     | MoT SIRI-SM 2.8 (optional)                            |

## Prerequisites

- **Docker** + Docker Compose
- **Bun** >= 1.2 (only if you run the API outside its container)
- ~2 GB free disk (GTFS feed, OSM extract, routing index)
- macOS or Linux (scripts are BSD/GNU portable; Windows is not targeted)

The national GTFS feed is **public** and downloaded automatically. The optional
realtime layer needs MoT-issued credentials and an IP allowlist (see
[Realtime](#realtime-optional)).

## Quick start (single machine)

```bash
git clone https://github.com/<you>/nativ.git
cd nativ
docker network create nativ-network

# 1. Database
cp infra/postgres/.env.example infra/postgres/.env   # set POSTGRES_PASSWORD
make up                                               # starts Postgres
./infra/postgres/refresh.sh                           # downloads + loads the GTFS feed (~3 min)

# 2. Routing engine (downloads an OSM extract, builds the index)
./infra/motis/setup.sh

# 3. API
cp apps/api/.env.example apps/api/.env               # match POSTGRES_PASSWORD
cp infra/api/.env.example infra/api/.env
make api-deploy

curl -s http://localhost:3000/health
```

After this you have a queryable database on `localhost:5432`, a routing engine on
`localhost:8080`, and the API on `localhost:3000`.

Common operations go through the `Makefile`:

```bash
make status        # running containers
make logs          # tail all services
make db-refresh    # re-pull + reload the GTFS feed (also rebuilds the MOTIS index)
make api-deploy    # rebuild + restart the API
make help          # all targets
```

### Try the API

```bash
# stops near a coordinate
curl -s "http://localhost:3000/stops?lat=32.0853&lon=34.7818&radius=200"

# plan a trip (Ramat Gan -> southern Tel Aviv)
curl -s -X POST http://localhost:3000/plan -H 'content-type: application/json' -d '{
  "from": {"lat": 32.142688, "lon": 34.836188},
  "to":   {"lat": 32.014688, "lon": 34.774563}
}'
```

## Configuration & secrets

Per-machine config and the one secret (the DB password) live in gitignored
`.env` files; copy each `.env.example` and fill it in. That's all that's needed.

If you'd rather not keep the password in `.env`, the stack is
**secret-manager-agnostic**: `infra/secrets-run.sh` is a no-op pass-through by
default, and the Makefile routes container startup through it. The reference
setup wires it to **Infisical** (optional); see
`infra/.infisical-auth.env.example`. Nothing forces a particular secret manager.

## Realtime (optional)

`infra/siri/` holds a client for the MoT SIRI-SM 2.8 realtime interface (live
vehicle positions and predicted arrivals). It requires MoT-issued credentials and
runs from a host whose static IP MoT has allowlisted. Provide
`MOT_SIRI_BASE_URL` / `MOT_SIRI_KEY` (via `.env` or a secret manager) and use
`infra/siri/smoketest.sh` to verify connectivity. This layer is not required to
run trip planning.

## Deploying to a separate host (optional)

The same stack runs on a remote host (e.g. an ARM64 cloud VM): push to GitHub,
`git pull` on the host, and run the same `make` targets. Set
`API_HOST_BIND=0.0.0.0` in `infra/api/.env` to reach the API over a private
network. A nightly cron runs `infra/postgres/refresh.sh` to keep the data fresh
(the MoT feed has a ~10-day validity window).

## Project status

| Phase | Scope                                   | State          |
|-------|-----------------------------------------|----------------|
| 1     | Postgres + PostGIS GTFS database        | done           |
| 2     | MOTIS routing engine                    | done           |
| 3     | TypeScript API + result curation        | in progress    |
| -     | TLV weekend feed merge + joint routing  | done           |
| -     | SIRI-SM realtime layer                  | in progress    |
| 4     | Expo + React Native mobile app          | next           |

More detail in [`docs/`](docs/): architecture, decision history, and a runbook.

## License

TBD.
