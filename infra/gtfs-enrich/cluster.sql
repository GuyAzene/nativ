-- Compute logical-station clusters from the loaded GTFS and write
-- three CSVs into /tmp inside the Postgres container. The Python
-- wrapper reads them and merges into stops.txt + transfers.txt of the
-- GTFS zip.
--
-- A cluster is a connected component over two relations (OR'd):
--   (a) a.geom and b.geom are within 100 m AND a.stop_name and
--       b.stop_name share at least one slash-separated token of
--       length >= 3.
--   (b) a.geom and b.geom are within 300 m AND a.stop_name = b.stop_name
--       (identical name).
--
-- Rule (b) is the soft-cluster overlay added 2026-05-06 to handle
-- large intersections like TAU (האוניברסיטה/חיים לבנון) where four
-- corner-poles share an identical name but the diagonal pair is
-- ~137m apart — exceeding rule (a)'s 100m radius. Identical name is
-- a stronger signal than token-share, so the wider radius is safe.
-- Cross-city false-positive impossible: generic names like
-- "מועצה מקומית" appear in every town but the per-town instances
-- are >100km apart.
--
-- Once members share a parent_station, MOTIS won't count intra-station
-- footpaths as transfers — that fixes spurious "66 → walk → 7 → walk →
-- 347" itineraries that should logically be one transfer.

\set ON_ERROR_STOP on

-- Idempotence: clear any SYN_ parent_station assignments from a
-- previous refresh before recomputing clusters. The components CTE
-- below filters on `parent_station IS NULL OR ''`, so without this
-- reset a re-run would skip every stop we previously parented and
-- emit an empty stations table. Native (MoT-provided) non-SYN_
-- parent_stations are untouched.
UPDATE stops SET parent_station = NULL
WHERE parent_station LIKE 'SYN_%';

DROP TABLE IF EXISTS pg_temp.components;
DROP TABLE IF EXISTS pg_temp.stations;

CREATE TEMP TABLE components AS
WITH RECURSIVE
  stop_tokens AS (
    SELECT s.stop_id, s.geom, trim(t) AS token
    FROM stops s, unnest(string_to_array(s.stop_name, '/')) AS t
    WHERE COALESCE(s.parent_station, '') = ''
      AND COALESCE(s.location_type, 0) = 0
  ),
  candidate_stops AS (
    SELECT stop_id, stop_name, geom
    FROM stops
    WHERE COALESCE(parent_station, '') = ''
      AND COALESCE(location_type, 0) = 0
  ),
  edges AS (
    -- Rule (a): 100 m + shared name token of length >= 3.
    SELECT DISTINCT a.stop_id AS u, b.stop_id AS v
    FROM stop_tokens a JOIN stop_tokens b
      ON a.stop_id <> b.stop_id
     AND a.token = b.token
     AND length(a.token) >= 3
     AND ST_DWithin(a.geom::geography, b.geom::geography, 100)
    UNION
    -- Rule (b): 300 m + identical stop_name. The soft-cluster
    -- overlay for hubs like TAU where corner-poles share an exact
    -- name but split across rule (a)'s narrower radius.
    SELECT DISTINCT a.stop_id AS u, b.stop_id AS v
    FROM candidate_stops a JOIN candidate_stops b
      ON a.stop_id <> b.stop_id
     AND a.stop_name = b.stop_name
     AND ST_DWithin(a.geom::geography, b.geom::geography, 300)
  ),
  walk_(root, reached) AS (
    SELECT stop_id, stop_id FROM stops
    WHERE COALESCE(parent_station, '') = ''
      AND COALESCE(location_type, 0) = 0
    UNION
    SELECT w.root, e.v FROM walk_ w JOIN edges e ON e.u = w.reached
  )
SELECT reached AS stop_id, MIN(root) AS comp_id
FROM walk_
GROUP BY reached;

CREATE TEMP TABLE stations AS
SELECT
  'SYN_' || comp_id AS parent_id,
  comp_id,
  string_agg(DISTINCT s.stop_name, ' / ' ORDER BY s.stop_name) AS name,
  AVG(s.stop_lat)::float8 AS lat,
  AVG(s.stop_lon)::float8 AS lon
FROM components c
JOIN stops s USING (stop_id)
GROUP BY comp_id
HAVING COUNT(*) >= 2;

-- Conflict guard: every stop slated for SYN_ assignment must have NULL
-- (or formerly-SYN_, now reset to NULL) parent_station. The components
-- CTE already filters on this, so the count below should always be 0
-- — the guard is defense-in-depth in case the MoT feed ever populates
-- a native parent_station on a stop that also lands in a cluster.
-- Fail loudly so the conflict surfaces in refresh.sh's log instead of
-- silently overwriting (or silently being skipped by the UPDATE filter).
DO $$
DECLARE
  conflict_count int;
BEGIN
  SELECT COUNT(*) INTO conflict_count
  FROM components co
  JOIN stops s USING (stop_id)
  WHERE co.comp_id IN (SELECT comp_id FROM stations)
    AND s.parent_station IS NOT NULL
    AND s.parent_station NOT LIKE 'SYN_%';
  IF conflict_count > 0 THEN
    RAISE EXCEPTION
      'cluster.sql: % stop(s) would receive a SYN_ parent_station '
      'but already have a non-SYN_ parent. Investigate the feed.',
      conflict_count;
  END IF;
END $$;

-- Persist SYN_ assignments back to the stops table so the API's SQL
-- queries see the same parenting MOTIS sees through the enriched feed
-- (Phase 2 of the routing pipeline rebuild reads stops.parent_station
-- for aggregation). The defensive filter on the UPDATE row mirrors
-- the components CTE's input filter (NULL parent_station only) —
-- belt-and-suspenders given the conflict guard above.
UPDATE stops s
SET parent_station = 'SYN_' || c.comp_id
FROM components c
WHERE s.stop_id = c.stop_id
  AND c.comp_id IN (SELECT comp_id FROM stations)
  AND (s.parent_station IS NULL OR s.parent_station LIKE 'SYN_%');

-- Server-side COPY into the container's /tmp. The orchestrator script
-- docker-cps these out.
COPY (
  SELECT parent_id, replace(name, ',', ' '), lat, lon
  FROM stations ORDER BY parent_id
) TO '/tmp/stations.csv' WITH (FORMAT csv);

COPY (
  SELECT s.stop_id, 'SYN_' || c.comp_id
  FROM components c
  JOIN stops s USING (stop_id)
  WHERE c.comp_id IN (SELECT comp_id FROM stations)
) TO '/tmp/members.csv' WITH (FORMAT csv);

-- Two transfer sources unioned into transfers.csv:
--   1) intra-cluster: every pair of poles in the same synthetic station,
--      so MOTIS doesn't count an intra-station hop as a transfer.
--   2) bus↔rail: every bus pole within 500 m of a heavy-rail platform
--      (route_type=2). The MoT feed has no transfers.txt and our cluster
--      threshold is 100 m, so without this entry MOTIS doesn't know you
--      can walk from a bus stop near a station to the platform — which
--      is why "61 → walk 270 m → train" never surfaces even though it's
--      the obvious option. 500 m at 1.2 m/s is ~7 min, enough margin to
--      cover real-world signage / station entrances without inviting
--      absurd transfers across an interchange complex.
COPY (
  WITH cluster_pairs AS (
    SELECT
      a.stop_id AS u, b.stop_id AS v,
      GREATEST(60, CEIL(
        ST_Distance(a.geom::geography, b.geom::geography) / 1.2
      ))::int AS sec
    FROM components ca
    JOIN components cb ON ca.comp_id = cb.comp_id AND ca.stop_id <> cb.stop_id
    JOIN stops a ON a.stop_id = ca.stop_id
    JOIN stops b ON b.stop_id = cb.stop_id
    WHERE ca.comp_id IN (SELECT comp_id FROM stations)
  ),
  rail_stops AS (
    SELECT DISTINCT s.stop_id, s.geom
    FROM stops s
    WHERE COALESCE(s.location_type, 0) = 0
      AND s.stop_id IN (
        SELECT DISTINCT st.stop_id
        FROM stop_times st
        JOIN trips t ON t.trip_id = st.trip_id
        JOIN routes r ON r.route_id = t.route_id
        WHERE r.route_type = 2
      )
  ),
  bus_stops AS (
    SELECT DISTINCT s.stop_id, s.geom
    FROM stops s
    WHERE COALESCE(s.location_type, 0) = 0
      AND s.stop_id IN (
        SELECT DISTINCT st.stop_id
        FROM stop_times st
        JOIN trips t ON t.trip_id = st.trip_id
        JOIN routes r ON r.route_id = t.route_id
        WHERE r.route_type = 3
      )
  ),
  bus_rail_pairs AS (
    -- Multiplier 1.4 = Boscoe 2012 mean network-to-Euclidean circuity
    -- factor for urban grids (66k OD pairs, US road network).
    -- Without it MOTIS's OSR-routed walk (which respects sidewalks
    -- and street circuity) is much longer than the synthesized
    -- transfer (straight-line / 1.2), so MOTIS picks the OSR walk
    -- and the bus → rail transfer becomes 9 min instead of the
    -- realistic 4 min through the station's underground concourse.
    SELECT b.stop_id AS u, r.stop_id AS v,
      GREATEST(60, CEIL(
        ST_Distance(b.geom::geography, r.geom::geography) * 1.4 / 1.2
      ))::int AS sec
    FROM bus_stops b
    JOIN rail_stops r
      ON ST_DWithin(b.geom::geography, r.geom::geography, 500)
    UNION ALL
    SELECT r.stop_id AS u, b.stop_id AS v,
      GREATEST(60, CEIL(
        ST_Distance(b.geom::geography, r.geom::geography) * 1.4 / 1.2
      ))::int AS sec
    FROM bus_stops b
    JOIN rail_stops r
      ON ST_DWithin(b.geom::geography, r.geom::geography, 500)
  )
  SELECT u, v, sec FROM cluster_pairs
  UNION ALL
  SELECT u, v, sec FROM bus_rail_pairs
) TO '/tmp/transfers.csv' WITH (FORMAT csv);
