# Grafana — Nativ dashboards

Reads the **app Postgres** through a **read-only** role (`grafana_ro`). UI on
`127.0.0.1:3001` (3000 is reserved for `nativ-api`); reach over Tailscale / SSH.

> Status: **deployed.** `make grafana-up` starts it; the
> datasource is file-provisioned so it connects on first boot.

## Deploy (set `DEPLOY_HOST` to your SSH host/alias)
```bash
cp infra/grafana/.env.example infra/grafana/.env          # fill passwords
docker exec -i nativ-pg psql -U nativ -d nativ < infra/grafana/sql/grafana_ro.sql
docker exec -i nativ-pg psql -U nativ -d nativ \
  -c "ALTER ROLE grafana_ro PASSWORD '<NATIV_PG_RO_PASSWORD from .env>';"
make grafana-up
ssh -L 3001:localhost:3001 $DEPLOY_HOST                       # then open http://localhost:3001
```

## Build dashboards
The `Nativ Postgres` datasource is preconfigured. Build panels in the UI, then
**Share → Export → Save to file** into `infra/grafana/provisioning/dashboards/` so
the repo stays the source of truth. Starter panel queries:

**Feed snapshot (stat panels)**
```sql
SELECT (SELECT count(*) FROM stops)      AS stops,
       (SELECT count(*) FROM routes)     AS routes,
       (SELECT count(*) FROM trips)      AS trips,
       (SELECT count(*) FROM stop_times) AS stop_times;
```

**Data quality (table — should trend toward 0)**
```sql
SELECT 'routes missing shape' AS issue,
       count(*) FROM routes r
       WHERE NOT EXISTS (SELECT 1 FROM trips t WHERE t.route_id=r.route_id AND t.shape_id IS NOT NULL)
UNION ALL
SELECT 'stops missing coords', count(*) FROM stops WHERE stop_lat IS NULL OR stop_lon IS NULL
UNION ALL
SELECT 'trips without stop_times', count(*) FROM trips t
       WHERE NOT EXISTS (SELECT 1 FROM stop_times st WHERE st.trip_id=t.trip_id);
```

**Realtime coverage (if `veh_obs` is populated)**
```sql
SELECT date_trunc('minute', ts) AS time, count(DISTINCT vehicle_ref) AS live_vehicles
FROM veh_obs WHERE ts > now() - interval '2 hours' AND dated_ref <> '0'
GROUP BY 1 ORDER BY 1;
```

**ETA accuracy** — `SELECT * FROM eta_benchmark(<day>)` once observed history matures.

> Time-series of feed counts needs a small history table (e.g. Kestra writes a row
> per nightly run). Add that with the Kestra "Data-Quality report" flow later.
