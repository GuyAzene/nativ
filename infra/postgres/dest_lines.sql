-- Destination-leg parallel-line enrichment for the OTP path.
--
-- WHY: the per-(boarding_parent, alighting_parent) enrichment (enrich.ts
-- findEnrichmentLines) only groups lines that share the EXACT alighting pole.
-- On the destination leg that's too strict: line 34 and line 39 both run from
-- the transfer to the rider's destination area but may alight at sibling poles
-- under different parent_stations, so 39 never groups onto a "...-> 34" card.
--
-- For the LAST (destination) leg the right rule is "lands NEAR the destination",
-- not "same alighting pole" — the rider walks from wherever they're dropped.
-- This returns every line that boards at the transfer parent and later reaches a
-- stop within p_walk_m of the destination, with active in-window service. The
-- caller unions these into the card's destination slot (the 34/39 case).
--
-- Pure read, STABLE. Idempotent.

DROP FUNCTION IF EXISTS find_dest_lines(
  text, double precision, double precision, date, integer, integer, double precision);

CREATE OR REPLACE FUNCTION find_dest_lines(
  p_board_parent text,             -- where the destination leg boards (the transfer)
  p_dest_lat     double precision,
  p_dest_lon     double precision,
  p_service_date date,
  p_after_sec    int,              -- window start, seconds since service-date midnight
  p_window_sec   int  DEFAULT 3600,
  p_walk_m       double precision DEFAULT 400
) RETURNS TABLE(
  route_id        text,
  route_short_name text,
  headsign        text,
  agency_id       text,
  route_type      int
) LANGUAGE sql STABLE AS $$
WITH
dg AS (SELECT ST_SetSRID(ST_MakePoint(p_dest_lon, p_dest_lat), 4326)::geography g),
d_stops AS (SELECT s.stop_id FROM stops s, dg WHERE ST_DWithin(s.geom, dg.g, p_walk_m)),
dow AS (SELECT EXTRACT(DOW FROM p_service_date)::int x),
-- trips that board at the transfer parent (pickup allowed), in the time window
board_st AS (
  SELECT st.trip_id, st.stop_sequence,
         (split_part(st.departure_time,':',1)::int*3600
          + split_part(st.departure_time,':',2)::int*60
          + split_part(st.departure_time,':',3)::int) AS dep_sec
  FROM stop_times st
  WHERE st.stop_id IN (
          SELECT stop_id FROM stops WHERE COALESCE(parent_station, stop_id) = p_board_parent
        )
    AND COALESCE(st.pickup_type, 0) <> 1
),
-- ... that later reach a stop near the destination (drop-off allowed)
alight_st AS (
  SELECT st.trip_id, MAX(st.stop_sequence) AS last_seq
  FROM stop_times st
  WHERE st.stop_id IN (SELECT stop_id FROM d_stops)
    AND COALESCE(st.drop_off_type, 0) <> 1
  GROUP BY st.trip_id
),
serving AS (
  SELECT b.trip_id, MIN(b.dep_sec) AS dep_sec
  FROM board_st b
  JOIN alight_st a ON a.trip_id = b.trip_id AND a.last_seq > b.stop_sequence
  WHERE b.dep_sec >= p_after_sec AND b.dep_sec <= p_after_sec + p_window_sec
  GROUP BY b.trip_id
),
active AS (
  SELECT t.route_id, t.trip_headsign, s.dep_sec
  FROM trips t
  JOIN serving s ON s.trip_id = t.trip_id
  JOIN calendar c ON c.service_id = t.service_id, dow
  WHERE c.start_date::date <= p_service_date AND c.end_date::date >= p_service_date
    AND CASE dow.x WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
                   WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday WHEN 5 THEN c.friday
                   WHEN 6 THEN c.saturday END = 1
)
SELECT DISTINCT ON (r.route_short_name)
       a.route_id, r.route_short_name, a.trip_headsign, r.agency_id, r.route_type::int
FROM active a
JOIN routes r ON r.route_id = a.route_id
ORDER BY r.route_short_name, a.dep_sec;
$$;
