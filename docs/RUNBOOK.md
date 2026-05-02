# Nativ — runbook

Common operational tasks, in one place.

## Local dev (Mac)

Start fresh:
```bash
cd ~/Developer/nativ/infra/postgres
docker compose up -d --build
./refresh.sh
```

Connect to local DB:
```bash
docker exec -it nativ-pg psql -U nativ -d nativ
```

Wipe and rebuild local DB from scratch:
```bash
cd ~/Developer/nativ/infra/postgres
docker compose down
sudo rm -rf pgdata
docker compose up -d
./refresh.sh
```

## Deploy to guy-cloud

After committing and pushing changes:
```bash
ssh guy-cloud "cd ~/nativ && git pull"
```

If the change requires rebuilding a container (e.g. Dockerfile change):
```bash
ssh guy-cloud "cd ~/nativ/infra/postgres && docker compose up -d --build"
```

## MOTIS

Bring up MOTIS from any state (idempotent — clean run takes ~30s on M4 Pro,
~5-10 min on the A1 ARM):
```bash
cd ~/Developer/nativ/infra/motis   # or ~/nativ/infra/motis on guy-cloud
./setup.sh
```

Wipe and rebuild the routing index from scratch:
```bash
cd ~/Developer/nativ/infra/motis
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

## Manual GTFS refresh

On either machine:
```bash
~/.../nativ/infra/postgres/refresh.sh
tail -20 ~/.../nativ/infra/postgres/refresh.log
```

Cron on guy-cloud handles this automatically at 23:30 Israel time.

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

## When to upgrade infrastructure

These are decisions that should happen when triggered, not preemptively:

- **Add Sentry**: when first real user reports a bug
- **Add staging environment**: when first deploy breaks production
- **Migrate off guy-cloud**: when memory/CPU consistently above 70%
- **Add CI**: when forgetting to deploy becomes a recurring pain
- **Atomic refresh**: when API exists and downtime during refresh is noticed
