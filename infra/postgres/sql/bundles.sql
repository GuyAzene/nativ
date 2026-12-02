-- Corridor-bundle recovery for the OTP routing path.
--
-- WHY: a Pareto/shortest-path router like OTP prunes a frequent
-- parallel-line bundle when one faster line reaches the same transfer sooner --
-- so a rider's real daily route (e.g. "24/25/125/126 -> 347", a zero-walk
-- transfer) never appears. Moovit surfaces it because the BUNDLE is
-- high-frequency (you board whichever of the four comes first). This function
-- reconstructs those one-transfer bundles directly from the GTFS graph in
-- Postgres, independent of what the engine returned.
--
-- THEORY (Spiess-Florian "optimal strategies" / Chriqui-Robillard common lines):
-- a rider at a stop served by several lines going the right way boards the first
-- to arrive; the attractive SET is chosen greedily, and its effective wait is set
-- by the COMBINED frequency. This function does NOT pick the set or compute the
-- wait itself -- it returns the raw per-line ingredients (headway h_i and
-- ride-to-transfer r_i) and the caller (apps/api/src/plan/candidates/bundles.ts,
-- with the math in plan/common-lines.ts) runs the greedy attractive-set +
-- variance-corrected wait. Keeping the math in TS
-- lets the SAME formula score OTP single-line cards (a size-1 bundle) and these
-- recovered bundles in one cost space (unified non-dominated-bundle ranking).
--
-- WHAT: given an origin and destination, find one-transfer journeys
--   A (board near origin) -> transfer stop S -> B (continue to near dest)
-- with ORDER validated on each route's representative trip (A reaches S AFTER
-- boarding; B reaches the destination AFTER S), then GROUP the boarding lines
-- A that share (boarding parent_station, transfer stop, destination line B)
-- into one candidate bundle.
--
-- Returns one row per candidate bundle, with PER-LINE aligned arrays
-- (boarding_lines[i] has headway boarding_headways_sec[i] and ride
-- boarding_ride_sec[i]). The caller builds the attractive set from these.
--
-- Idempotent. Pure read. STABLE.

-- ── Representative-trip matview (perf) ──────────────────────────────────────
-- recover_corridor_bundles needs ONE representative trip per route (the one with
-- the most stops, for the fullest/most-stable stop order). Computing that inline
-- (LATERAL count(*) over every trip of every relevant route) scanned ~244K
-- buffers per /plan call (~0.9s, the dominant cost of the whole request). Precompute
-- it once here, refreshed nightly with the other sidecars, so the function does
-- O(routes) index lookups instead. One GROUP BY over stop_times at build time.
-- DROP+CREATE (not REFRESH) keeps it idempotent and rebuilds against the fresh feed.
DROP MATERIALIZED VIEW IF EXISTS route_rep_trip CASCADE;
CREATE MATERIALIZED VIEW route_rep_trip AS
  WITH trip_n AS (
    SELECT t.route_id, t.trip_id, count(*)::int AS n
    FROM trips t JOIN stop_times st ON st.trip_id = t.trip_id
    WHERE t.shape_id IS NOT NULL
    GROUP BY t.route_id, t.trip_id
  )
  SELECT DISTINCT ON (route_id) route_id, trip_id, n
  FROM trip_n
  ORDER BY route_id, n DESC, trip_id;
CREATE UNIQUE INDEX route_rep_trip_route_idx ON route_rep_trip(route_id);

-- ── Per-route representative stop sequence, as an INDEXED matview ────────────
-- This is exactly what the function's `rseq` CTE computed per request, but a CTE
-- referenced multiple times is ALWAYS materialized by PostgreSQL WITHOUT indexes,
-- which forced the xfer join into a giant nested-loop over a materialized blob
-- (the 6-9s / 30s combinatorial cost). Precomputing it as a real matview with
-- B-tree indexes on route_id/stop_id/parent + a GiST on geom lets the per-request
-- xfer join use index scans. Built from route_rep_trip (one rep trip per route),
-- so it is byte-identical to the old per-request rseq for any route.
DROP MATERIALIZED VIEW IF EXISTS route_stop_seq CASCADE;
CREATE MATERIALIZED VIEW route_stop_seq AS
  SELECT rt.route_id, r.route_short_name, st.stop_id,
         MIN(st.stop_sequence) AS seq, s.geom,
         COALESCE(s.parent_station, st.stop_id) AS parent,
         MIN(COALESCE(st.pickup_type, 0))   AS pu,
         MIN(COALESCE(st.drop_off_type, 0)) AS du,
         MIN(split_part(st.departure_time, ':', 1)::int * 3600
           + split_part(st.departure_time, ':', 2)::int * 60
           + split_part(st.departure_time, ':', 3)::int) AS dep_sec,
         MIN(split_part(st.arrival_time, ':', 1)::int * 3600
           + split_part(st.arrival_time, ':', 2)::int * 60
           + split_part(st.arrival_time, ':', 3)::int) AS arr_sec
  FROM route_rep_trip rt
  JOIN stop_times st ON st.trip_id = rt.trip_id
  JOIN stops s ON s.stop_id = st.stop_id
  JOIN routes r ON r.route_id = rt.route_id
  GROUP BY rt.route_id, r.route_short_name, st.stop_id, s.geom,
           COALESCE(s.parent_station, st.stop_id);
CREATE INDEX route_stop_seq_route_idx ON route_stop_seq(route_id);
CREATE INDEX route_stop_seq_stop_idx  ON route_stop_seq(stop_id);
CREATE INDEX route_stop_seq_parent_idx ON route_stop_seq(parent);
CREATE INDEX route_stop_seq_geom_gix  ON route_stop_seq USING gist(geom);

-- Return-type changed over time; CREATE OR REPLACE can't alter it, so drop first.
DROP FUNCTION IF EXISTS recover_corridor_bundles(
  double precision, double precision, double precision, double precision,
  text, integer, text, double precision, double precision, integer);

CREATE OR REPLACE FUNCTION recover_corridor_bundles(
  p_o_lat   double precision,
  p_o_lon   double precision,
  p_d_lat   double precision,
  p_d_lon   double precision,
  p_dow     text DEFAULT 'weekday',         -- route_headway dow_bucket
  p_hour    int  DEFAULT 9,                 -- route_headway hour_of_day
  p_dest_routes text DEFAULT NULL,          -- comma-separated destination-line route_ids OTP used (avoids array-binding quirks)
  p_walk_m  double precision DEFAULT 400,   -- access/egress catchment
  p_xfer_m  double precision DEFAULT 150,   -- transfer walk between A's stop and B's stop
  p_min_lines int DEFAULT 2                 -- only bundles of >=N parallel lines
) RETURNS TABLE(
  dest_route_id   text,
  dest_short_name text,
  transfer_stop   text,
  board_parent    text,
  boarding_lines      text[],             -- aligned arrays, one element per boarding line A
  boarding_route_ids  text[],
  boarding_headways_sec double precision[],-- median headway of A at p_dow/p_hour
  boarding_ride_sec   double precision[],  -- scheduled ride A: board stop -> transfer stop
  transfer_walk_m double precision
) LANGUAGE sql STABLE AS $$
WITH
og AS (SELECT ST_SetSRID(ST_MakePoint(p_o_lon, p_o_lat), 4326)::geography g),
dg AS (SELECT ST_SetSRID(ST_MakePoint(p_d_lon, p_d_lat), 4326)::geography g),
o_stops AS (SELECT s.stop_id, s.geom, COALESCE(s.parent_station, s.stop_id) AS parent
            FROM stops s, og WHERE ST_DWithin(s.geom, og.g, p_walk_m)),
d_stops AS (SELECT s.stop_id FROM stops s, dg WHERE ST_DWithin(s.geom, dg.g, p_walk_m)),
-- rseq is now the precomputed route_stop_seq matview (indexed); relevant_routes /
-- rep / inline rseq are gone. route_stop_seq is global, scoped to the origin/dest
-- routes by the o_stops/d_stops joins and the route_id index joins below, so the
-- xfer join uses index scans instead of a materialized nested-loop blob.
-- Destination lines: routes that reach a stop near the destination.
dest_lines AS (
  SELECT DISTINCT rq.route_id AS b_route, rq.route_short_name AS b_name, rq.seq AS d_seq
  FROM route_stop_seq rq JOIN d_stops ds ON ds.stop_id = rq.stop_id
  WHERE p_dest_routes IS NULL OR rq.route_id = ANY(string_to_array(p_dest_routes, ','))
),
-- Origin lines: routes you can actually BOARD near the origin (pickup allowed).
-- Carry the boarding stop's departure second so we can measure ride time.
orig_lines AS (
  SELECT DISTINCT rq.route_id AS a_route, rq.route_short_name AS a_name,
         os.parent AS board_parent, rq.seq AS board_seq, rq.dep_sec AS board_dep_sec
  FROM route_stop_seq rq JOIN o_stops os ON os.stop_id = rq.stop_id
  WHERE rq.pu <> 1   -- boardable here (excludes drop-off-only stops, e.g. 608 near origin)
),
-- Valid one-transfer corridors: A goes board -> SA (forward); B goes SB -> dest
-- (forward); SA within p_xfer_m of SB. Transfer stop = B's boarding stop SB.
-- ride_sec = A's scheduled time from its boarding stop to SA (the alight stop).
xfer AS (
  SELECT al.a_route, al.a_name, al.board_parent,
         dl.b_route, dl.b_name, rb.stop_id AS transfer_stop,
         ST_Distance(ra.geom, rb.geom) AS xwalk,           -- within-station walk, meters
         (ra.arr_sec - al.board_dep_sec) AS ride_sec       -- A ride: board -> alight at transfer
  FROM orig_lines al
  JOIN route_stop_seq ra ON ra.route_id = al.a_route AND ra.seq > al.board_seq    -- A after boarding
             AND ra.du <> 1                                                       -- can ALIGHT A here
  JOIN dest_lines dl ON dl.b_name <> al.a_name
  -- SAME STATION transfer: A alights and B boards at the same parent_station,
  -- or within 50m when the feed groups co-located poles without a parent. The
  -- old 150m radius wrongly bundled lines stopping at genuinely DIFFERENT
  -- nearby stations (the 66-vs-90 -> 347 bug + mislabeled get-off). A bundle is
  -- "board any of these at the SAME place"; 50m is one stop, not a street away.
  JOIN route_stop_seq rb ON rb.route_id = dl.b_route
             AND (rb.parent = ra.parent OR ST_DWithin(ra.geom, rb.geom, 50))      -- same station
             AND rb.seq < dl.d_seq                                                -- B before dest
             AND rb.pu <> 1                                                       -- can BOARD B here
),
-- One row per (bundle, boarding line A): its best (shortest) transfer walk, its
-- shortest positive ride to the transfer, and its real median headway at this
-- day/hour (NULL => A does NOT run then, e.g. 699/425 at 09:00 -> dropped below).
per_route AS (
  SELECT x.b_route, x.b_name, x.transfer_stop, x.board_parent, x.a_route, x.a_name,
         MIN(x.xwalk) AS xwalk,
         MIN(NULLIF(GREATEST(x.ride_sec, 0), 0)) AS ride_sec,
         (SELECT MIN(rh.median_headway_seconds) FROM route_headway rh
          WHERE rh.route_id = x.a_route AND rh.dow_bucket = p_dow
            AND rh.hour_of_day = p_hour AND rh.sample_count > 0) AS hw
  FROM xfer x
  GROUP BY x.b_route, x.b_name, x.transfer_stop, x.board_parent, x.a_route, x.a_name
)
SELECT
  b_route AS dest_route_id, b_name AS dest_short_name, transfer_stop, board_parent,
  array_agg(a_name              ORDER BY a_name)              AS boarding_lines,
  array_agg(a_route             ORDER BY a_name)              AS boarding_route_ids,
  array_agg(hw::double precision ORDER BY a_name)             AS boarding_headways_sec,
  array_agg(COALESCE(ride_sec, 0)::double precision ORDER BY a_name) AS boarding_ride_sec,
  ROUND(MIN(xwalk))::double precision                        AS transfer_walk_m
FROM per_route
WHERE hw IS NOT NULL          -- only lines that actually run at this day/hour
GROUP BY b_route, b_name, transfer_stop, board_parent
HAVING count(DISTINCT a_name) >= p_min_lines;
$$;
-- Real-schedule trip construction for recovered corridor bundles. OTP prunes the bundle's member lines, so the bundle card has no real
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
