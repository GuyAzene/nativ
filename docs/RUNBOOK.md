# Nativ — runbook

Common operational tasks, in one place.

## Makefile cheat sheet

The root `Makefile` collects the day-to-day operations. Same targets work
on Mac and deploy-host (paths inside the repo are identical):

| Target              | What it does                                    |
| ------------------- | ----------------------------------------------- |
| `make status`       | List all running nativ containers               |
| `make logs`         | Tail logs from all services                     |
| `make up`           | Bring up postgres + motis + api                 |
| `make down`         | Stop all nativ services                         |
| `make restart`      | Restart all services                            |
| `make db-refresh`   | Run the Postgres GTFS refresh                   |
| `make motis-refresh`| Rebuild the MOTIS routing index                 |
| `make api-deploy`   | Rebuild and restart the API container           |
| `make shell-pg`     | `psql` into Postgres                            |
| `make shell-api`    | `sh` into the API container                     |
| `make help`         | List all targets                                |

Prefer `make` for everything below; raw `docker compose` commands are kept
as a "what does make do under the hood" reference.

## Local dev (Mac)

Start fresh:
```bash
cd /path/to/nativ
make up           # starts postgres, motis, api
make db-refresh   # populate Postgres from MoT feed (~90s on a laptop)
make motis-refresh  # rebuild MOTIS index (~30s on a laptop)
```

Under the hood, `make up` runs `docker compose up -d` in each of
`infra/postgres`, `infra/motis`, and `infra/api`.

Connect to local DB:
```bash
make shell-pg
# under the hood: docker exec -it nativ-pg psql -U nativ -d nativ
```

Wipe and rebuild local DB from scratch:
```bash
cd /path/to/nativ/infra/postgres
docker compose down
sudo rm -rf pgdata
docker compose up -d
cd /path/to/nativ && make db-refresh
```

## Deploy to deploy-host

After committing and pushing changes:
```bash
ssh deploy-host "cd /path/to/nativ && git pull"
```

If the change requires rebuilding a container (e.g. Dockerfile change):
```bash
ssh deploy-host "cd /path/to/nativ && make api-deploy"        # API code changes
ssh deploy-host "cd /path/to/nativ/infra/postgres && docker compose up -d --build"  # Postgres image changes
```

## MOTIS

Bring up MOTIS from any state (idempotent — clean run takes ~30s on a laptop,
~5-10 min on a small ARM server):
```bash
cd /path/to/nativ/infra/motis   # or /path/to/nativ/infra/motis on deploy-host
./setup.sh
```

Wipe and rebuild the routing index from scratch:
```bash
cd /path/to/nativ/infra/motis
docker compose down
rm -rf data/
./setup.sh
```

Geocode (sanity check the API is up):
```bash
curl -s 'http://localhost:8080/api/v1/geocode?text=Tel%20Aviv' | jq .
```

Plan a trip (replace coords as needed):
```bash
curl -s 'http://localhost:8080/api/v1/plan?fromPlace=32.0853,34.7818&toPlace=32.0668,34.7647&time=2026-05-02T08:00' | jq .
```

Open the bundled web UI: http://localhost:8080/

Rebuild the index against the latest GTFS (cron does this nightly at 23:45;
manual run if you've just refreshed Postgres mid-day):
```bash
make motis-refresh
# under the hood: infra/motis/refresh.sh — copies fresh GTFS from
# infra/postgres/data/, removes data/data/, runs `motis import`,
# restarts the container, re-symlinks UI, health-checks via curl.
```

## TS API

Run locally (production-ish, in container):
```bash
make api-deploy
# under the hood: docker compose up -d --build in infra/api/
```

Run locally with hot-reload for active development:
```bash
cd apps/api
pnpm dev   # bun --watch src/index.ts
```

Health check:
```bash
curl -s http://localhost:3000/health
# from another a private network machine:
curl -s http://deploy-host:3000/health
```

Test the five endpoints:
```bash
# /stops nearby (Tel Aviv center)
curl -s 'http://localhost:3000/stops?lat=32.0853&lon=34.7818&radius=300&limit=10' | jq .

# single stop
curl -s 'http://localhost:3000/stops/<stop_id>' | jq .

# upcoming departures from a stop
curl -s 'http://localhost:3000/stops/<stop_id>/upcoming?minutes=60&limit=20' | jq .

# plan a trip (POST)
curl -s -X POST http://localhost:3000/plan \
  -H 'content-type: application/json' \
  -d '{"from":{"lat":32.0853,"lon":34.7818},"to":{"lat":32.0668,"lon":34.7647},"time":"2026-05-03T08:00"}' | jq .
```

## Manual GTFS refresh

On either machine:
```bash
make db-refresh
tail -20 infra/postgres/refresh.log
```

Cron on deploy-host handles this automatically at 23:30 Israel time, and the
MOTIS index rebuild runs at 23:45.

## Routing-quality verification protocol

Every SQL shape change or filter addition in `apps/api/src/routes/plan.ts`
or `apps/mobile/app/results.tsx` follows this protocol. Skipping caused a
36s p50 blowout once; the protocol is now codified.

1. Local deploy first (`make api-deploy` on Mac). Never deploy to
   deploy-host first.
2. Run all three reference ODs (below).
3. Aggregate the response with the mobile-side simulator and post the
   visible 7 (or fewer) and p50 timing in chat.
4. Hard mobile timeout is 10s. Budget: p50 < 5s on deploy-host, p95 < 8s.
5. No deploy-host deploy until explicit approval after the chat post.

### Reference ODs

All three queries use `time = "2026-05-05T09:00:00.000Z"` (Tuesday 12:00 IDT).

**OD1** — Ramat Gan → southern TLV. Exercises the common-transfer-point
synth and adjacent-stop dedupe (the שד' רוקח cluster).

```bash
curl -s -X POST http://localhost:3000/plan \
  -H 'Content-Type: application/json' \
  -d '{"from":{"lat":32.142688,"lon":34.836188},"to":{"lat":32.014688,"lon":34.774563},"time":"2026-05-05T09:00:00.000Z"}' \
  -o /tmp/od1.json -w "%{http_code} %{time_total}s\n"
```

**OD2** — Ramat Gan → Jerusalem. Exercises bus→train line preservation.
The `61 → REGIONAL_RAIL` card should remain visible (rank ~5).

```bash
curl -s -X POST http://localhost:3000/plan \
  -H 'Content-Type: application/json' \
  -d '{"from":{"lat":32.066688,"lon":34.825312},"to":{"lat":31.788187,"lon":35.202562},"time":"2026-05-05T09:00:00.000Z"}' \
  -o /tmp/od2.json -w "%{http_code} %{time_total}s\n"
```

**OD3** — TLV center → north (~3.5km). Exercises the walk-baseline filter
and the direct-vs-transfer filter. Visible-3 (three direct options) is
the expected output, not visible-7.

```bash
curl -s -X POST http://localhost:3000/plan \
  -H 'Content-Type: application/json' \
  -d '{"from":{"lat":32.0853,"lon":34.7818},"to":{"lat":32.1133,"lon":34.8044},"time":"2026-05-05T09:00:00.000Z"}' \
  -o /tmp/od3.json -w "%{http_code} %{time_total}s\n"
```

### Aggregation simulator

`/tmp/aggregate2.mjs` mirrors the mobile-side aggregation pipeline (window
filter, signature grouping, Stage-1 distance-merge, score-based sort,
Jaccard diversity, top-7) so visible cards can be inspected from a saved
`/plan` response without booting the mobile app. Source the script from a
prior session if it's missing; the canonical version reads the JSON path
as `argv[2]` and the simulated `Date.now()` as `argv[3]` (defaults to
`2026-05-05T09:00:00.000Z`):

```bash
node /tmp/aggregate2.mjs /tmp/od1.json 2026-05-05T09:00:00.000Z
```

### Timing check

When SQL changes shape, run an explicit timing pass before posting:

```bash
for od in od1 od2 od3; do
  for i in 1 2 3 4; do
    curl -s -X POST http://localhost:3000/plan \
      -H 'Content-Type: application/json' \
      --data-binary @/tmp/${od}_request.json \
      -o /dev/null -w "$od $i: %{time_total}s\n"
  done
done
```

Use `EXPLAIN (ANALYZE, BUFFERS)` in `psql` (`make shell-pg`) on any new
SQL whose plan you can't predict. The 36s blowout came from a CTE-inlining
plan that was obvious in EXPLAIN but invisible without it.

### Filter drop logs

The curation chain logs each drop. Tail with:

```bash
docker logs nativ-api 2>&1 | grep -E "strictDominance|transitWorseThanWalk|directVsTransfer"
```

## Common queries

Find stops near a coordinate:
```sql
SELECT stop_id, stop_name,
       ROUND(ST_Distance(geom, ST_MakePoint(<lon>, <lat>)::geography)::numeric, 1) AS m
FROM stops
WHERE ST_DWithin(geom, ST_MakePoint(<lon>, <lat>)::geography, 500)
ORDER BY m
LIMIT 20;
```

Trips passing through a stop today:
```sql
SELECT t.trip_id, r.route_short_name, t.trip_headsign, st.departure_time
FROM stop_times st
JOIN trips t ON t.trip_id = st.trip_id
JOIN routes r ON r.route_id = t.route_id
JOIN calendar c ON c.service_id = t.service_id
WHERE st.stop_id = '<stop_id>'
  AND CURRENT_DATE BETWEEN c.start_date AND c.end_date
  AND CASE EXTRACT(DOW FROM CURRENT_DATE)
        WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
        WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday
        WHEN 5 THEN c.friday WHEN 6 THEN c.saturday
      END = 1
ORDER BY st.departure_time
LIMIT 30;
```

Full schedule for a trip:
```sql
SELECT st.stop_sequence, s.stop_name, st.arrival_time, st.departure_time
FROM stop_times st
JOIN stops s ON s.stop_id = st.stop_id
WHERE st.trip_id = '<trip_id>'
ORDER BY st.stop_sequence;
```

Sanity check feed validity:
```sql
SELECT MIN(start_date), MAX(end_date), CURRENT_DATE BETWEEN MIN(start_date) AND MAX(end_date) AS active
FROM calendar;
```

## Troubleshooting

**Container won't start**: `docker compose logs postgres` from `infra/postgres/`.
Common causes: `.env` missing, port 5432 already in use, pgdata corrupted.

**`refresh.sh` fails on download**: MoT feed temporarily unavailable, or our
`.zip.new` size sanity check tripped. Re-run; the script preserves the previous
zip on failure.

**`refresh.sh` fails on import**: GTFS feed schema changed. Inspect the actual
file headers with `head -1 file.txt` and compare to `schema.sql`. The MoT feed
has been adding columns over time.

**Empty query results with date filter**: Check feed validity (see query above).
If `active` is `f`, run a fresh refresh.

**Hebrew not rendering in psql**: Terminal Unicode issue, not a data issue.
Data bytes are correct. Use TablePlus / DBeaver for visual inspection.

**MOTIS container exits silently on Linux**: The bind-mounted `data/` is
unwritable by the container user. Check that `infra/motis/.env` exists and
contains `MOTIS_UID` / `MOTIS_GID` matching the host user (`id -u`, `id -g`).
Re-run `./setup.sh` to regenerate.

**MOTIS returns 404 at `/api/v1/*`**: `setup.sh` likely didn't complete.
Check `infra/motis/setup.log` for the failed step and re-run.

**Walking transfers feel unrealistic in MOTIS results**: confirm
`osr_footpath: true` in `infra/motis/data/config.yml`. If it's `false`,
re-run `setup.sh` (which fixes it as part of the config-generation step).

**API container restart-loops with `TypeError` on SQL**: Bun version is
below 1.2 in `apps/api/Dockerfile`. `bun:sql` was added in 1.2; pin
`oven/bun:1.2-alpine` (or newer) and rebuild.

**API container restart-loops with URL parsing error**: Something is
trying to use `DATABASE_URL`. Random base64 passwords contain characters
that break URL parsing. The API uses discrete `PGHOST`/`PGPORT`/
`PGDATABASE`/`PGUSER`/`PGPASSWORD` env vars (passed to `Bun.SQL` as an
options object). Check `infra/api/.env` and `apps/api/src/db.ts`.

**API not reachable from Mac (or another a private network machine)**: On deploy-host,
the API container needs `API_HOST_BIND=0.0.0.0` in `infra/api/.env`. If it's
unset (defaults to `127.0.0.1`), the port is loopback-only and a private network
can't reach it.

**Port 3000 conflict on deploy-host**: Some other service grabbed it. Port 3000
is reserved for `nativ-api`; move the other service. (Open WebUI was the
recurring offender.)

## When to upgrade infrastructure

These are decisions that should happen when triggered, not preemptively:

- **Add Sentry**: when first real user reports a bug
- **Add staging environment**: when first deploy breaks production
- **Migrate off deploy-host**: when memory/CPU consistently above 70%
- **Add CI**: when forgetting to deploy becomes a recurring pain
- **Atomic refresh**: when API exists and downtime during refresh is noticed
