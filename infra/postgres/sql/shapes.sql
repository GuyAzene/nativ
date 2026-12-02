-- One LineString per route shape (shape_geom), used by the line map and by
-- the position-based ETA (snapping a live bus onto its route).
--
-- The MoT shapes.txt has only (shape_id, lat, lon, sequence), no distances,
-- so this builds:
--   geom_geom  geometry(LineString)   planar, for ST_LineLocatePoint (0..1)
--   geom_geog  geography(LineString)  for true metres (length, off-route gap)
--   length_m   total length in metres
--
-- Snapping a vehicle onto its route:
--   frac  = ST_LineLocatePoint(geom_geom, vehicle_point)      0..1
--   s_veh = frac * length_m                                   metres along route
--   off   = ST_Distance(geom_geog, vehicle_point::geography)  metres off route
-- s_veh compares directly with stop_times.shape_dist_traveled.
--
-- Rebuilt on every feed load.

DROP TABLE IF EXISTS shape_geom CASCADE;

CREATE TABLE shape_geom AS
SELECT
  shape_id,
  ST_MakeLine(
    ARRAY_AGG(ST_SetSRID(ST_MakePoint(shape_pt_lon, shape_pt_lat), 4326)
              ORDER BY shape_pt_sequence)
  ) AS geom_geom,
  COUNT(*) AS n_points
FROM shapes
GROUP BY shape_id
HAVING COUNT(*) >= 2;  -- a LineString needs >=2 points; drop degenerate shapes

ALTER TABLE shape_geom ADD PRIMARY KEY (shape_id);

-- Geography copy + precomputed length in meters.
ALTER TABLE shape_geom ADD COLUMN geom_geog geography(LineString, 4326);
ALTER TABLE shape_geom ADD COLUMN length_m  double precision;

UPDATE shape_geom
SET geom_geog = geom_geom::geography,
    length_m  = ST_Length(geom_geom::geography);

-- GIST index for nearest-shape / distance queries.
CREATE INDEX IF NOT EXISTS shape_geom_gix  ON shape_geom USING GIST (geom_geom);
CREATE INDEX IF NOT EXISTS shape_geom_ggix ON shape_geom USING GIST (geom_geog);

ANALYZE shape_geom;
