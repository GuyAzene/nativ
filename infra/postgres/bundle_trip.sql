-- Real-schedule trip construction for recovered corridor bundles (research6
-- Stage 1). OTP prunes the bundle's member lines, so the bundle card has no real
-- itinerary and we used to SYNTHESIZE one from headway medians -> blank boarding
-- stop, no access walk, no headsign, and a too-late/imprecise board time.
--
-- This function builds the ACTUAL next journey from stop_times:
--   walk(origin -> board stop) -> member line (soonest real departure that
--   reaches the transfer) -> dest line (soonest real departure from the transfer
--   after arrival + transfer slack that reaches near the destination) ->
--   walk(alight stop -> destination)
-- with real stop ids/names/coords, real departure/arrival seconds, and real
-- trip headsigns. The caller turns this into the card's representative itinerary.
--
-- Returns 0 rows when no real connection exists in the window (caller falls back
-- to the old synth). Pure read, STABLE. Idempotent.

DROP FUNCTION IF EXISTS build_bundle_trip(
  double precision, double precision, double precision, double precision,
  text, text, text, date, integer, double precision, integer);

CREATE OR REPLACE FUNCTION build_bundle_trip(
  p_o_lat        double precision,
  p_o_lon        double precision,
  p_d_lat        double precision,
  p_d_lon        double precision,
  p_member_routes text,            -- comma-separated member route_ids (boarding lines)
  p_transfer_stop text,            -- transfer stop_id (member alights, dest boards)
  p_dest_route_id text,            -- destination line route_id
  p_service_date  date,
  p_after_sec     int,             -- earliest board, seconds since service-date midnight
  p_walk_m        double precision DEFAULT 400,
  p_xfer_slack_sec int DEFAULT 120
) RETURNS TABLE(
  board_route       text,
  board_short       text,
  board_headsign    text,
  board_stop        text,
  board_stop_name   text,
  board_lat         double precision,
  board_lon         double precision,
  board_dep_sec     int,
  transfer_arr_sec  int,
  transfer_name     text,
  transfer_lat      double precision,
  transfer_lon      double precision,
  dest_headsign     text,
  dest_board_sec    int,
  alight_stop       text,
  alight_stop_name  text,
  alight_lat        double precision,
  alight_lon        double precision,
  alight_arr_sec    int
) LANGUAGE sql STABLE AS $$
WITH
o AS (SELECT ST_SetSRID(ST_MakePoint(p_o_lon, p_o_lat), 4326)::geography g),
d AS (SELECT ST_SetSRID(ST_MakePoint(p_d_lon, p_d_lat), 4326)::geography g),
o_stops AS (SELECT s.stop_id FROM stops s, o WHERE ST_DWithin(s.geom, o.g, p_walk_m)),
d_stops AS (SELECT s.stop_id FROM stops s, d WHERE ST_DWithin(s.geom, d.g, p_walk_m)),
dow AS (SELECT EXTRACT(DOW FROM p_service_date)::int x),
-- member trips active on the service date
member_trips AS (
  SELECT t.trip_id, t.route_id, t.trip_headsign
  FROM trips t
  JOIN calendar c ON c.service_id = t.service_id, dow
  WHERE t.route_id = ANY(string_to_array(p_member_routes, ','))
    AND c.start_date::date <= p_service_date AND c.end_date::date >= p_service_date
    AND CASE dow.x WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
                   WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday WHEN 5 THEN c.friday
                   WHEN 6 THEN c.saturday END = 1
),
-- leg 1: board a member near the origin (pickup allowed), depart >= p_after_sec,
-- and reach the transfer stop later on the same trip (drop-off allowed).
leg1 AS (
  SELECT mt.route_id, mt.trip_headsign, bst.stop_id AS board_stop,
         (split_part(bst.departure_time,':',1)::int*3600
          + split_part(bst.departure_time,':',2)::int*60
          + split_part(bst.departure_time,':',3)::int) AS dep_sec,
         (split_part(tst.arrival_time,':',1)::int*3600
          + split_part(tst.arrival_time,':',2)::int*60
          + split_part(tst.arrival_time,':',3)::int) AS transfer_arr_sec
  FROM member_trips mt
  JOIN stop_times bst ON bst.trip_id = mt.trip_id
       AND bst.stop_id IN (SELECT stop_id FROM o_stops)
       AND COALESCE(bst.pickup_type,0) <> 1
  JOIN stop_times tst ON tst.trip_id = mt.trip_id
       AND tst.stop_id = p_transfer_stop
       AND tst.stop_sequence > bst.stop_sequence
       AND COALESCE(tst.drop_off_type,0) <> 1
  WHERE (split_part(bst.departure_time,':',1)::int*3600
         + split_part(bst.departure_time,':',2)::int*60
         + split_part(bst.departure_time,':',3)::int) >= p_after_sec
),
best1 AS (SELECT * FROM leg1 ORDER BY dep_sec, transfer_arr_sec LIMIT 1),
-- dest trips active on the service date
dest_trips AS (
  SELECT t.trip_id, t.trip_headsign
  FROM trips t
  JOIN calendar c ON c.service_id = t.service_id, dow
  WHERE t.route_id = p_dest_route_id
    AND c.start_date::date <= p_service_date AND c.end_date::date >= p_service_date
    AND CASE dow.x WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
                   WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday WHEN 5 THEN c.friday
                   WHEN 6 THEN c.saturday END = 1
),
-- leg 2: board the dest line at the transfer (pickup allowed) >= leg1 arrival +
-- transfer slack, reach a stop near the destination later (drop-off allowed).
leg2 AS (
  SELECT dt.trip_headsign,
         (split_part(dbst.departure_time,':',1)::int*3600
          + split_part(dbst.departure_time,':',2)::int*60
          + split_part(dbst.departure_time,':',3)::int) AS dest_board_sec,
         dast.stop_id AS alight_stop,
         (split_part(dast.arrival_time,':',1)::int*3600
          + split_part(dast.arrival_time,':',2)::int*60
          + split_part(dast.arrival_time,':',3)::int) AS alight_arr_sec
  FROM dest_trips dt
  JOIN stop_times dbst ON dbst.trip_id = dt.trip_id
       AND dbst.stop_id = p_transfer_stop
       AND COALESCE(dbst.pickup_type,0) <> 1
  JOIN stop_times dast ON dast.trip_id = dt.trip_id
       AND dast.stop_id IN (SELECT stop_id FROM d_stops)
       AND dast.stop_sequence > dbst.stop_sequence
       AND COALESCE(dast.drop_off_type,0) <> 1
  WHERE (split_part(dbst.departure_time,':',1)::int*3600
         + split_part(dbst.departure_time,':',2)::int*60
         + split_part(dbst.departure_time,':',3)::int)
        >= (SELECT transfer_arr_sec FROM best1) + p_xfer_slack_sec
),
best2 AS (SELECT * FROM leg2 ORDER BY dest_board_sec, alight_arr_sec LIMIT 1)
SELECT
  b1.route_id, r.route_short_name, b1.trip_headsign,
  b1.board_stop, bs.stop_name, ST_Y(bs.geom::geometry), ST_X(bs.geom::geometry),
  b1.dep_sec, b1.transfer_arr_sec,
  ts.stop_name, ST_Y(ts.geom::geometry), ST_X(ts.geom::geometry),
  b2.trip_headsign, b2.dest_board_sec,
  b2.alight_stop, asg.stop_name, ST_Y(asg.geom::geometry), ST_X(asg.geom::geometry),
  b2.alight_arr_sec
FROM best1 b1
CROSS JOIN best2 b2
JOIN routes r ON r.route_id = b1.route_id
JOIN stops bs ON bs.stop_id = b1.board_stop
JOIN stops ts ON ts.stop_id = p_transfer_stop
JOIN stops asg ON asg.stop_id = b2.alight_stop;
$$;
