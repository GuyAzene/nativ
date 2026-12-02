-- Group street poles that riders see as ONE stop into a synthetic parent
-- station ("SYN_<stop id>"), written to stops.parent_station.
--
-- Why: a busy junction has several poles (one per corner or direction) with
-- related names. The API groups lines by station, so "24 from the corner
-- pole and 25 from the pole across" can be one choice, and parallel-line
-- lookups search the whole junction. The feed only parents big stations
-- (location_type = 1); everything else arrives unparented.
--
-- Two poles join the same cluster when either holds:
--   (a) within 100 m and their names share a "/"-separated word of 3+ letters
--       (e.g. "אבן גבירול/פנקס" and "פנקס/אבן גבירול")
--   (b) within 300 m and exactly the same name (big junctions like
--       האוניברסיטה/חיים לבנון whose diagonal corners are ~140 m apart)
-- Clusters are connected components of those links. Stops the feed already
-- parents are left alone. Single-pole "clusters" get no parent. Stops added
-- from the Tel Aviv weekend feed ("tlv:...") are left out, so they never
-- change a national station.
--
-- OTP does not see these (it gets the feed as published); only the API's SQL
-- uses them.

DROP TABLE IF EXISTS pg_temp.cluster_of;

CREATE TEMP TABLE cluster_of AS
WITH RECURSIVE
  candidates AS (
    SELECT stop_id, stop_name, geom
      FROM stops
     WHERE parent_station IS NULL AND COALESCE(location_type, 0) = 0
       AND stop_id NOT LIKE 'tlv:%'
  ),
  name_words AS (
    SELECT c.stop_id, c.geom, btrim(w) AS word
      FROM candidates c, unnest(string_to_array(c.stop_name, '/')) AS w
  ),
  links AS (
    SELECT a.stop_id AS u, b.stop_id AS v
      FROM name_words a
      JOIN name_words b ON a.stop_id <> b.stop_id AND a.word = b.word
                       AND length(a.word) >= 3 AND ST_DWithin(a.geom, b.geom, 100)
    UNION
    SELECT a.stop_id, b.stop_id
      FROM candidates a
      JOIN candidates b ON a.stop_id <> b.stop_id AND a.stop_name = b.stop_name
                       AND ST_DWithin(a.geom, b.geom, 300)
  ),
  reach (root, stop_id) AS (
    SELECT stop_id, stop_id FROM candidates
    UNION
    SELECT r.root, l.v FROM reach r JOIN links l ON l.u = r.stop_id
  )
SELECT stop_id, 'SYN_' || MIN(root) AS cluster_id
  FROM reach
 GROUP BY stop_id;

-- Keep only real clusters (2+ poles).
DELETE FROM cluster_of
 WHERE cluster_id IN (SELECT cluster_id FROM cluster_of GROUP BY cluster_id HAVING count(*) < 2);

UPDATE stops s
   SET parent_station = c.cluster_id
  FROM cluster_of c
 WHERE s.stop_id = c.stop_id;

SELECT count(DISTINCT cluster_id) AS clusters, count(*) AS poles_in_clusters FROM cluster_of;
