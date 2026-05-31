-- Post-import: geom + indexes on the tlv schema. Mirrors
-- post_import.sql for the national feed so tlv.* is query-ready
-- (spatial nearby-stop lookups, stop_times joins) the moment the
-- routing/RT integration work begins. Idempotent (IF NOT EXISTS).

ALTER TABLE tlv.stops ADD COLUMN IF NOT EXISTS geom geography(Point, 4326);

UPDATE tlv.stops
SET geom = ST_MakePoint(stop_lon, stop_lat)::geography
WHERE geom IS NULL AND stop_lon IS NOT NULL AND stop_lat IS NOT NULL;

CREATE INDEX IF NOT EXISTS tlv_stops_geom_gix       ON tlv.stops USING GIST (geom);
CREATE INDEX IF NOT EXISTS tlv_stop_times_stop_id   ON tlv.stop_times (stop_id);
CREATE INDEX IF NOT EXISTS tlv_stop_times_trip_id   ON tlv.stop_times (trip_id);
CREATE INDEX IF NOT EXISTS tlv_trips_service_id     ON tlv.trips (service_id);
CREATE INDEX IF NOT EXISTS tlv_trips_route_id       ON tlv.trips (route_id);
CREATE INDEX IF NOT EXISTS tlv_stops_parent_station ON tlv.stops (parent_station);
CREATE INDEX IF NOT EXISTS tlv_calendar_dates_sid   ON tlv.calendar_dates (service_id);

ANALYZE tlv.agency;
ANALYZE tlv.routes;
ANALYZE tlv.stops;
ANALYZE tlv.calendar;
ANALYZE tlv.calendar_dates;
ANALYZE tlv.trips;
ANALYZE tlv.stop_times;
