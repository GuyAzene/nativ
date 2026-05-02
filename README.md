# Nativ

A modern public transport app for Israel. Built around Israel's national GTFS feed from the Ministry of Transport.

## Status

Phase 1 complete: Postgres + PostGIS database with the full GTFS feed (~12M stop_times rows), nightly refresh, indexed and queryable.

Phase 2 (next): OpenTripPlanner for trip planning.

## Architecture
nativ/
├── apps/                  → mobile and API (TBD)
├── packages/              → shared TypeScript types (TBD)
├── infra/
│   └── postgres/          → PostGIS database with GTFS data
└── docs/                  → architecture notes

## Tech stack

- **Database**: PostgreSQL 16 + PostGIS 3.6 (custom Dockerfile from official `postgres:16-bookworm`)
- **Routing engine**: OpenTripPlanner 2 (Phase 2)
- **API**: Bun + Hono (Phase 3)
- **Mobile**: Expo + React Native (Phase 4)
- **User data**: Convex
- **Maps**: Google Maps SDK

## Running locally

Requires Docker.

```bash
cd infra/postgres
cp .env.example .env       # then edit with a local password
docker compose up -d --build
./refresh.sh               # downloads ~150 MB GTFS feed and loads it
```

The full pipeline takes about 3 minutes. After it finishes you have a queryable database on `localhost:5432` with database `nativ`, user `nativ`.

## Refresh schedule

Israel's GTFS feed has a 10-day validity window, so the data must be refreshed regularly. On guy-cloud, `refresh.sh` runs nightly via cron at 23:30 Israel time.

## License

Private project — not licensed for redistribution.
