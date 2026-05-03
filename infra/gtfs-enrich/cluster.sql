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

COPY (
  WITH pairs AS (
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
  )
  SELECT u, v, sec FROM pairs
) TO '/tmp/transfers.csv' WITH (FORMAT csv);
