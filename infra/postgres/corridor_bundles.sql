-- Corridor-bundle recovery for the OTP routing path.
--
-- WHY: any Pareto/shortest-path router (OTP RAPTOR, MOTIS) prunes a frequent
-- parallel-line bundle when a single faster line reaches the same transfer
-- sooner — so a rider's real daily route (e.g. "24/25/125/126 -> 347", a
-- zero-walk transfer) never appears. Moovit surfaces it because the BUNDLE is
-- high-frequency (you board whichever of the four comes first). This function
-- reconstructs those one-transfer bundles directly from the GTFS graph in
-- Postgres, independent of what the engine returned (Spiess-Florian
-- common-lines; combined frequency = the rider's true wait).
--
-- WHAT: given an origin and destination, find one-transfer journeys
--   A (board near origin) -> transfer stop S -> B (continue to near dest)
-- with ORDER validated on each route's representative trip (A reaches S AFTER
-- boarding; B reaches the destination AFTER S), then GROUP the boarding lines
-- A that share (boarding parent_station, transfer stop, destination line B)
-- into one bundle = one "take any of {…} to B" card.
--
-- Returns one row per bundle. Combined headway (1/sum(1/h_i)) gives the
-- bundle's effective wait; min scheduled travel time gives a duration estimate.
-- The caller (plan-otp.ts) turns these into cards, merges/dedupes with OTP's
-- real itineraries, scores, and caps.
--
-- Idempotent (CREATE OR REPLACE). Pure read. STABLE.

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
  boarding_lines  text[],
  boarding_route_ids text[],
  n_lines         int,
  combined_headway_sec double precision,
  transfer_walk_m double precision
) LANGUAGE sql STABLE AS $$
WITH
og AS (SELECT ST_SetSRID(ST_MakePoint(p_o_lon, p_o_lat), 4326)::geography g),
dg AS (SELECT ST_SetSRID(ST_MakePoint(p_d_lon, p_d_lat), 4326)::geography g),
o_stops AS (SELECT s.stop_id, s.geom, COALESCE(s.parent_station, s.stop_id) AS parent
            FROM stops s, og WHERE ST_DWithin(s.geom, og.g, p_walk_m)),
d_stops AS (SELECT s.stop_id FROM stops s, dg WHERE ST_DWithin(s.geom, dg.g, p_walk_m)),
-- Only routes that actually touch the origin or destination area matter — scope
-- everything to them so we never scan all 12M stop_times (perf).
relevant_routes AS (
  SELECT DISTINCT t.route_id
  FROM trips t JOIN stop_times st ON st.trip_id = t.trip_id
  WHERE t.shape_id IS NOT NULL
    AND st.stop_id IN (SELECT stop_id FROM o_stops UNION SELECT stop_id FROM d_stops)
),
-- One representative trip per relevant route (most stops) for a stable order.
rep AS (
  SELECT DISTINCT ON (t.route_id) t.route_id, t.trip_id
  FROM trips t
  JOIN relevant_routes rr ON rr.route_id = t.route_id
  JOIN LATERAL (SELECT count(*) n FROM stop_times st WHERE st.trip_id = t.trip_id) c ON true
  ORDER BY t.route_id, c.n DESC, t.trip_id
),
rseq AS (   -- route_id -> stop_id -> sequence (+geom, +board/alight permissions)
  -- pu/du: GTFS pickup_type / drop_off_type. 1 = NOT allowed (e.g. 608 is
  -- drop-off-only until Glilot, so you cannot board it there). MIN keeps the
  -- most-permissive value if a stop recurs.
  SELECT rep.route_id, st.stop_id, MIN(st.stop_sequence) AS seq, s.geom,
         MIN(COALESCE(st.pickup_type, 0))   AS pu,
         MIN(COALESCE(st.drop_off_type, 0)) AS du
  FROM rep JOIN stop_times st ON st.trip_id = rep.trip_id
           JOIN stops s ON s.stop_id = st.stop_id
  GROUP BY rep.route_id, st.stop_id, s.geom
),
-- Destination lines: routes that reach a stop near the destination.
dest_lines AS (
  SELECT DISTINCT rq.route_id AS b_route, r.route_short_name AS b_name, rq.seq AS d_seq
  FROM rseq rq JOIN d_stops ds ON ds.stop_id = rq.stop_id JOIN routes r ON r.route_id = rq.route_id
  WHERE p_dest_routes IS NULL OR rq.route_id = ANY(string_to_array(p_dest_routes, ','))
),
-- Origin lines: routes you can actually BOARD near the origin (pickup allowed).
orig_lines AS (
  SELECT DISTINCT rq.route_id AS a_route, r.route_short_name AS a_name,
         os.parent AS board_parent, rq.seq AS board_seq
  FROM rseq rq JOIN o_stops os ON os.stop_id = rq.stop_id JOIN routes r ON r.route_id = rq.route_id
  WHERE rq.pu <> 1   -- boardable here (excludes drop-off-only stops, e.g. 608 near origin)
),
-- Valid one-transfer corridors: A goes board -> SA (forward); B goes SB -> dest
-- (forward); SA within p_xfer_m of SB. Transfer stop = B's boarding stop SB.
xfer AS (
  SELECT al.a_route, al.a_name, al.board_parent,
         dl.b_route, dl.b_name, rb.stop_id AS transfer_stop,
         ST_Distance(ra.geom, rb.geom) AS xwalk          -- alight(A) -> board(B) walk, meters
  FROM orig_lines al
  JOIN rseq ra ON ra.route_id = al.a_route AND ra.seq > al.board_seq           -- A after boarding
             AND ra.du <> 1                                                    -- can ALIGHT A here
  JOIN dest_lines dl ON dl.b_name <> al.a_name
  JOIN rseq rb ON rb.route_id = dl.b_route AND rb.seq < dl.d_seq               -- B before dest
             AND rb.pu <> 1                                                    -- can BOARD B here
  WHERE ST_DWithin(ra.geom, rb.geom, p_xfer_m)                                 -- A meets B
),
-- Attach each boarding route's median headway at the query day/hour (default
-- 30 min when the matview has no sample), de-duplicated to one row per
-- (bundle, boarding route).
per_route AS (
  -- One row per (bundle, boarding line A): its best (shortest) transfer walk and
  -- its real median headway at this day/hour (NULL => A does NOT run then, e.g.
  -- 699/425 at 09:00 -> dropped below).
  SELECT x.b_route, x.b_name, x.transfer_stop, x.board_parent, x.a_route, x.a_name,
         MIN(x.xwalk) AS xwalk,
         (SELECT MIN(rh.median_headway_seconds) FROM route_headway rh
          WHERE rh.route_id = x.a_route AND rh.dow_bucket = p_dow
            AND rh.hour_of_day = p_hour AND rh.sample_count > 0) AS hw
  FROM xfer x
  GROUP BY x.b_route, x.b_name, x.transfer_stop, x.board_parent, x.a_route, x.a_name
)
SELECT
  b_route, b_name, transfer_stop, board_parent,
  array_agg(DISTINCT a_name ORDER BY a_name)   AS boarding_lines,
  array_agg(DISTINCT a_route)                  AS boarding_route_ids,
  count(DISTINCT a_name)::int                  AS n_lines,
  -- bundle effective wait basis: combined frequency 1 / sum(1/h_i)
  (1.0 / NULLIF(SUM(1.0 / hw), 0))             AS combined_headway_sec,
  ROUND(MIN(xwalk))::double precision          AS transfer_walk_m
FROM per_route
WHERE hw IS NOT NULL          -- only lines that actually run at this day/hour
GROUP BY b_route, b_name, transfer_stop, board_parent
HAVING count(DISTINCT a_name) >= p_min_lines;
$$;
