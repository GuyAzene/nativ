# Nativ — runbook

Common operational tasks, in one place.

## Makefile cheat sheet

The root `Makefile` collects the day-to-day operations. Same targets work
on Mac and deploy-host (paths inside the repo are identical):

| Target              | What it does                                    |
| ------------------- | ----------------------------------------------- |
| `make status`       | List all running nativ containers               |
| `make logs`         | Tail logs from all services                     |
| `make up`           | Bring up postgres + otp2 + api                  |
| `make down`         | Stop all nativ services                         |
| `make restart`      | Restart all services                            |
| `make db-refresh`   | Run the Postgres GTFS refresh (chains OTP2)     |
| `make otp2-setup`   | Build the OTP2 routing graph (idempotent)       |
| `make otp2-refresh` | Rebuild the OTP2 routing graph                  |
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
make up           # starts postgres, otp2, api
make db-refresh   # populate Postgres from MoT feed (~90s on a laptop); chains the OTP2 graph rebuild
make otp2-setup   # build the OTP2 graph if it doesn't exist yet
```

Under the hood, `make up` runs `docker compose up -d` in each of
`infra/postgres`, `infra/otp2`, and `infra/api`.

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

## OTP2 (the router)

Build the OTP2 graph from any state (idempotent — a clean build takes a few
minutes on a laptop, longer on a small ARM server):
```bash
cd /path/to/nativ
make otp2-setup
# under the hood: infra/otp2/setup.sh — downloads the OTP shaded jar + the
# Geofabrik OSM extract, copies the GTFS zip from infra/postgres/data/, runs
# the GTFS sanitizer, builds the graph (`--build --save`), starts the
# container, and health-checks the GraphQL endpoint.
```

Wipe and rebuild the graph from scratch:
```bash
cd /path/to/nativ/infra/otp2
docker compose down
rm -rf data/
cd /path/to/nativ && make otp2-setup
```

Sanity check the engine is up:
```bash
curl -s 'http://localhost:8082/otp/routers/default' | jq .
```

Plan a trip (GraphQL):
```bash
curl -s -X POST 'http://localhost:8082/otp/routers/default/index/graphql' \
  -H 'content-type: application/json' \
  -d '{"query":"{ plan(from:{lat:32.0853,lon:34.7818} to:{lat:32.0668,lon:34.7647} date:\"2026-05-02\" time:\"08:00:00\") { itineraries { duration } } }"}' | jq .
```

In practice you query OTP2 through the API's `POST /plan` (see "TS API" below),
not directly.

Rebuild the graph against the latest GTFS (the nightly Postgres refresh chains
this automatically; run it manually if you've refreshed Postgres mid-day):
```bash
make otp2-refresh
# under the hood: infra/otp2/refresh.sh — copies fresh GTFS, sanitizes,
# rebuilds the graph, restarts the container.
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

Cron on deploy-host handles this automatically at 23:30 Israel time; the same
run chains the OTP2 graph rebuild against the fresh feed.

## Routing-quality verification protocol

Every SQL shape change or filter addition in `apps/api/src/routes/plan-otp.ts`
(or its `plan/` helpers) follows this protocol. Skipping caused a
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

**OTP2 container can't write its graph on Linux**: The bind-mounted `data/` is
unwritable by the container user. Check that `infra/otp2/.env` exists and
contains `OTP2_UID` / `OTP2_GID` matching the host user (`id -u`, `id -g`).
Re-run `make otp2-setup` to regenerate.

**OTP2 graph build fails or the engine never becomes healthy**: re-run
`make otp2-setup` and watch `docker compose logs` from `infra/otp2/`. The
most common cause is the GTFS sanitizer rejecting a feed change; the build is
chained from the nightly Postgres refresh, so also check `infra/otp2/refresh.log`.

**`/plan` returns empty itineraries ~10 days out**: the GTFS validity window
expired in the built graph. Run `make db-refresh` (which rebuilds the graph
against the fresh feed).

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

## Changing the public domain (e.g. you buy `natic.com`)

The public hostname is **not hardcoded in the repo** — it's a Cloudflare-dashboard
mapping. The tunnel (`nativ-cloudflared`) dials out with a token; Cloudflare decides
which hostname routes to it. So changing domains is mostly a dashboard task:

1. **Cloudflare dashboard** — add the new zone (`natic.com`) to your account (point its
   registrar nameservers at Cloudflare). Then **Zero Trust → Networks → Tunnels →** your
   `nativ` tunnel **→ Public Hostname**: change the hostname to `api.natic.com` (service
   stays `http://nativ-api:3000`). Cloudflare creates the DNS record automatically. **No
   container restart, no `TUNNEL_TOKEN` change** — the token is domain-agnostic.
2. **iOS app** — the only code reference is the default base URL in
   `apps/ios/Nativ/App/AppConfig.swift` (overridable at launch via `NATIV_API_BASE`).
   Update that one constant and rebuild. NativCore's `APIClient` reads it from there.
3. **Docs** — update the hostname in `docs/SYSTEM_MAP.md` + `infra/diagrams/*.d2`
   (then `make diagrams`). Grep `grep -rn api.nativ-app.com --include=*.md --include=*.d2 --include=*.swift`
   to find every mention.

That's it — no env var or secret stores the public hostname; it lives in Cloudflare.

## When to upgrade infrastructure

These are decisions that should happen when triggered, not preemptively:

- **Add Sentry**: when first real user reports a bug
- **Add staging environment**: when first deploy breaks production
- **Migrate off deploy-host**: when memory/CPU consistently above 70%
- **Add CI**: when forgetting to deploy becomes a recurring pain
- **Atomic refresh**: when API exists and downtime during refresh is noticed
