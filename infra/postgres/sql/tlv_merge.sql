-- Tel Aviv weekend feed, stage 2: merge it into the national tables so the
-- departure boards, line pages and /plan treat it like any other line.
--
-- Ids: the TLV feed's route ids now overlap national ones (21 of 36 on the
-- 2026-12-02 feed), so every TLV id is prefixed with "tlv:" (agency, route,
-- service, trip, shape). OTP loads the same feed with feed id "TLV", and the
-- API maps OTP's "TLV:x" to our "tlv:x".
--
-- Stops are reconciled instead of duplicated: a TLV stop with the same
-- stop_code (the number on the pole) as a national stop within 100 m IS that
-- national stop (~97% of them). The rest are added as "tlv:<id>".
-- stop_aliases records "tlv:<tlv stop id>" -> the stop id we use, so the API
-- can translate stop ids that OTP reports for TLV legs.
--
-- Runs after indexes.sql (needs stops.geom).

ALTER TABLE tlv.stops ADD COLUMN geom geography(Point, 4326);
UPDATE tlv.stops SET geom = ST_MakePoint(stop_lon, stop_lat)::geography;

TRUNCATE stop_aliases;   -- created by schema.sql

-- Same stop number, nearest national pole within 100 m.
INSERT INTO stop_aliases (alias, stop_id)
SELECT DISTINCT ON (t.stop_id) 'tlv:' || t.stop_id, n.stop_id
  FROM tlv.stops t
  JOIN stops n ON n.stop_code = t.stop_code AND ST_DWithin(t.geom, n.geom, 100)
 ORDER BY t.stop_id, ST_Distance(t.geom, n.geom);

-- Everything else becomes a new stop with a prefixed id.
INSERT INTO stops (stop_id, stop_code, stop_name, stop_desc, stop_lat, stop_lon,
                   location_type, parent_station, zone_id, geom)
SELECT 'tlv:' || t.stop_id, t.stop_code, t.stop_name, t.stop_desc, t.stop_lat, t.stop_lon,
       0, NULL, NULL, t.geom
  FROM tlv.stops t
 WHERE NOT EXISTS (SELECT 1 FROM stop_aliases a WHERE a.alias = 'tlv:' || t.stop_id);

INSERT INTO stop_aliases (alias, stop_id)
SELECT 'tlv:' || t.stop_id, 'tlv:' || t.stop_id
  FROM tlv.stops t
 WHERE NOT EXISTS (SELECT 1 FROM stop_aliases a WHERE a.alias = 'tlv:' || t.stop_id);

INSERT INTO agency (agency_id, agency_name, agency_url, agency_timezone, agency_lang, agency_phone, agency_fare_url)
SELECT 'tlv:' || agency_id, agency_name, agency_url, agency_timezone, agency_lang, agency_phone, agency_fare_url
  FROM tlv.agency;

INSERT INTO routes (route_id, agency_id, route_short_name, route_long_name, route_desc, route_type, route_color)
SELECT 'tlv:' || route_id, 'tlv:' || agency_id, route_short_name, route_long_name, NULL, route_type, route_color
  FROM tlv.routes;

INSERT INTO calendar
SELECT 'tlv:' || service_id, sunday, monday, tuesday, wednesday, thursday, friday, saturday, start_date, end_date
  FROM tlv.calendar;

INSERT INTO trips (route_id, service_id, trip_id, trip_headsign, direction_id, shape_id, wheelchair_accessible)
SELECT 'tlv:' || route_id, 'tlv:' || service_id, 'tlv:' || trip_id, trip_headsign, direction_id,
       'tlv:' || shape_id, wheelchair_accessible
  FROM tlv.trips;

INSERT INTO stop_times (trip_id, arrival_time, departure_time, stop_id, stop_sequence,
                        pickup_type, drop_off_type, shape_dist_traveled)
SELECT 'tlv:' || st.trip_id, st.arrival_time, st.departure_time, a.stop_id, st.stop_sequence,
       st.pickup_type, st.drop_off_type, st.shape_dist_traveled
  FROM tlv.stop_times st
  JOIN stop_aliases a ON a.alias = 'tlv:' || st.stop_id;

INSERT INTO shapes (shape_id, shape_pt_lat, shape_pt_lon, shape_pt_sequence)
SELECT 'tlv:' || shape_id, shape_pt_lat, shape_pt_lon, shape_pt_sequence
  FROM tlv.shapes;

-- Report what happened (shows up in the load log).
SELECT count(*) FILTER (WHERE stop_id NOT LIKE 'tlv:%') AS stops_matched_to_national,
       count(*) FILTER (WHERE stop_id LIKE 'tlv:%')     AS stops_added
  FROM stop_aliases;

DO $$
DECLARE lost int;
BEGIN
  SELECT count(*) INTO lost FROM tlv.stop_times st
   WHERE NOT EXISTS (SELECT 1 FROM stop_aliases a WHERE a.alias = 'tlv:' || st.stop_id);
  IF lost > 0 THEN
    RAISE WARNING 'TLV merge dropped % stop_times rows whose stop is not in the TLV stops file', lost;
  END IF;
END $$;

ANALYZE stops; ANALYZE routes; ANALYZE trips; ANALYZE stop_times; ANALYZE shapes;
