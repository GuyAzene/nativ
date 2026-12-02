-- Indexes and the stop geography column, built after the bulk load (building
-- them during the load would make it several times slower).

ALTER TABLE stops ADD COLUMN geom geography(Point, 4326);
UPDATE stops SET geom = ST_MakePoint(stop_lon, stop_lat)::geography
 WHERE stop_lon IS NOT NULL AND stop_lat IS NOT NULL;

CREATE INDEX stops_geom_gix            ON stops USING gist (geom);
CREATE INDEX stops_parent_station_idx  ON stops (parent_station);   -- /plan groups poles by station
CREATE INDEX stops_stop_code_idx       ON stops (stop_code);        -- SIRI + TLV reconciliation
CREATE INDEX stop_times_stop_id_idx    ON stop_times (stop_id);
CREATE INDEX trips_service_id_idx      ON trips (service_id);
CREATE INDEX trips_route_id_idx        ON trips (route_id);
-- stop_times (trip_id, stop_sequence) is already the primary key, which also
-- serves lookups by trip_id.

ANALYZE;
