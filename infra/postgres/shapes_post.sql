-- Build a per-shape geometry table for the realtime ETA sidecar (CP1+).
--
-- The MoT shapes.txt has only (shape_id, lat, lon, sequence) with NO
-- shape_dist_traveled. To snap a live VehicleLocation onto its trip's route
-- we need each shape as a single LineString. We keep BOTH:
--   geom_geom  geometry(LineString,4326)  -- planar, for ST_LineLocatePoint
--                                            (returns 0..1 fraction along line)
--   geom_geog  geography(LineString,4326) -- for true-meters ST_Length /
--                                            ST_Distance (off-route gate)
-- length_m   total shape length in meters (geography) so a fraction can be
--            converted to meters-along-shape comparable to
--            stop_times.shape_dist_traveled (verified equal in meters).
--
-- Snapping recipe used downstream (CP1):
--   frac   = ST_LineLocatePoint(geom_geom, vehicle_point)   -- 0..1
--   s_veh  = frac * length_m                                -- meters along route
--   off    = ST_Distance(geom_geog, vehicle_point::geography) -- meters off route
-- s_veh is then directly comparable to a stop's shape_dist_traveled (s_stop).
--
-- Idempotent: DROP + rebuild each refresh.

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
