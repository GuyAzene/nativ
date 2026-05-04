-- Compute logical-station clusters from the loaded GTFS and write
-- three CSVs into /tmp inside the Postgres container. The Python
-- wrapper reads them and merges into stops.txt + transfers.txt of the
-- GTFS zip.
--
-- A cluster is a connected component over the relation:
--   (a, b) such that a.geom and b.geom are within 100 m AND
--   a.stop_name and b.stop_name share at least one slash-separated
--   token of length >= 3.
--
-- Once members share a parent_station, MOTIS won't count intra-station
-- footpaths as transfers — that fixes spurious "66 → walk → 7 → walk →
-- 347" itineraries that should logically be one transfer.

\set ON_ERROR_STOP on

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
  edges AS (
    SELECT DISTINCT a.stop_id AS u, b.stop_id AS v
    FROM stop_tokens a JOIN stop_tokens b
      ON a.stop_id <> b.stop_id
     AND a.token = b.token
     AND length(a.token) >= 3
     AND ST_DWithin(a.geom::geography, b.geom::geography, 100)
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
