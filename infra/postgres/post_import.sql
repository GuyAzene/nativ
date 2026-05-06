ALTER TABLE stops ADD COLUMN IF NOT EXISTS geom geography(Point, 4326);

UPDATE stops
SET geom = ST_MakePoint(stop_lon, stop_lat)::geography
WHERE geom IS NULL AND stop_lon IS NOT NULL AND stop_lat IS NOT NULL;

CREATE INDEX IF NOT EXISTS stops_geom_gix ON stops USING GIST (geom);
CREATE INDEX IF NOT EXISTS stop_times_stop_id_idx ON stop_times (stop_id);
CREATE INDEX IF NOT EXISTS stop_times_trip_id_idx ON stop_times (trip_id);
CREATE INDEX IF NOT EXISTS trips_service_id_idx ON trips (service_id);
CREATE INDEX IF NOT EXISTS trips_route_id_idx ON trips (route_id);
-- parent_station is the cluster.sql writeback grouping column. The
-- post-aggregate line enrichment (apps/api/src/routes/plan/enrich.ts)
-- looks up `stop_id WHERE parent_station = X` per (boarding, alighting)
-- pair on every /plan request — without this index it's a 35k-row
-- seq scan, ~9 ms per call. With the index it's a sub-ms point lookup.
CREATE INDEX IF NOT EXISTS stops_parent_station_idx ON stops (parent_station);

ANALYZE;
