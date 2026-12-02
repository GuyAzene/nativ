# Nativ

A public transport app for Israel: plan a trip, see live departures, follow a
line on the map. Built on the national GTFS feed from the Ministry of
Transport (MoT), with live data from MoT's SIRI service.

## How it fits together

```
iOS app (SwiftUI)  ──HTTPS──>  API (Bun, Hono)  ──>  OTP (OpenTripPlanner 2, the router)
                                   │
                                   ├──>  Postgres + PostGIS (the feed, headways, shapes)
                                   └──>  MoT SIRI (live departures and vehicle positions)
```

Every night a script downloads the newest feed, loads it into Postgres and
rebuilds OTP's routing graph from the same feed.

## Where things are

| Path | What |
|---|---|
| `apps/api/` | The API: `POST /plan`, `GET /stops/...`, `GET /lines/...`, `GET /health` |
| `apps/ios/` | The iOS app (`NativCore/` is the UI-free Swift package) |
| `infra/postgres/` | Database image and `load-feed.sh` (download, load, validate the feed) |
| `infra/postgres/sql/` | The SQL that `load-feed.sh` runs, one file per job |
| `infra/otp2/` | OTP container and `build-graph.sh` |
| `infra/api/` | API container definition and the post-deploy warmup |
| `infra/dokploy/` | Production: the two Dokploy apps, the nightly job, allowed ops |
| `infra/cloudflared/` | The tunnel that makes the API public |
| `infra/lib.sh` | Logging and step handling for the ops scripts |
| `quality/` | Routing quality check against reference trips |
| `docs/` | Architecture, routing, operations, secrets, backlog |

## Run it locally

Needs python3 and Docker with enough memory for the OTP graph build: it
peaks at 11.2 GB and its container is limited to 12 GiB (docs/OPERATIONS.md).
With a smaller Docker VM, build the graph with the host's Java instead
(`OTP_BUILD_NATIVE=1 make build-graph`).

```sh
cp infra/postgres/.env.example infra/postgres/.env   # set POSTGRES_PASSWORD
cp infra/api/.env.example infra/api/.env             # same password
make up          # Postgres, OTP, API
make refresh     # download the feeds, load them, build the routing graph (~5 min)
curl -s localhost:3000/health
```

`make` lists the other targets. Details: [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Docs

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the pieces, and why they are the way they are
- [docs/ROUTING.md](docs/ROUTING.md): how `/plan` picks the trips it shows
- [docs/OPERATIONS.md](docs/OPERATIONS.md): running, deploying, the nightly job, memory
- [docs/SECRETS.md](docs/SECRETS.md): where passwords and keys live
- [docs/BACKLOG.md](docs/BACKLOG.md): known problems and deferred work
- [REBUILD.md](REBUILD.md): what the December 2026 rebuild changed
