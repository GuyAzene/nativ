-- Observed segment travel times — the engine that turns the veh_obs position
-- archive into the congestion knowledge the additive ETA consumes.
--
-- PIPELINE
--   veh_obs (raw GPS, 30s, ~30d retention)
--     -> eta_extract_seg_obs(day): per trip instance, reconstruct each stop's
--        crossing time (NEAREST-APPROACH: the observation closest to the stop,
--        within STOP_RADIUS_M), then each ADJACENT stop pair yields one
--        observed arrival-to-arrival travel time -> seg_obs (one row per
--        measured segment crossing, ~30d retention)
--     -> eta_rebuild_seg_runtime(): aggregate seg_obs into p15/p50/p85 per
--        (from_stop, to_stop, day_type, bucket) -> seg_runtime
--
-- WHY NEAREST-APPROACH (not shape-distance snapping):
--   * needs no shape -> works for RAIL (no shapes in the MoT feed) too;
--   * a vehicle off its route is simply never near its stops -> no crossing ->
--     no observation (self-filtering, no off-route gate needed);
--   * 30s cadence means the nearest obs is within ~15s of the true passing;
--     errors at the two segment ends largely cancel and wash out in the median.
--
-- WHY (from_stop_id, to_stop_id) AS THE KEY (not shape_id/seg_seq):
--   national stop ids are stable across MoT feed republications; shape ids and
--   trip ids are re-stamped. seg_def maps the CURRENT feed's shapes onto these
--   stable pairs; seg_runtime accrues against the pairs so a nightly feed
--   refresh never orphans accumulated history.
--
-- TRIP RESOLUTION: a vehicle's day is grouped into trip instances by
--   (vehicle_ref, line_ref, origin_dep) and resolved to a GTFS trip via the
--   durable (route_id == line_ref, nearest origin-departure within 180s) key —
--   the same join rt_position_eta uses. route_id is directional in the MoT
--   feed, so this picks the right direction.
--
-- seg_obs + seg_runtime live OUTSIDE schema.sql (like veh_obs) so the nightly
-- GTFS schema reset never wipes them. Idempotent: CREATE IF NOT EXISTS tables,
-- CREATE OR REPLACE functions.

CREATE TABLE IF NOT EXISTS seg_obs (
  from_stop_id text     NOT NULL,
  to_stop_id   text     NOT NULL,
  day_type     text     NOT NULL,   -- eta_day_type at the from-stop crossing
  bucket       smallint NOT NULL,   -- eta_bucket at the from-stop crossing
  observed_sec integer  NOT NULL,   -- arrival(from) -> arrival(to), dwell folded in
  source_date  date     NOT NULL    -- service day processed (retention key)
);
CREATE INDEX IF NOT EXISTS seg_obs_key_idx  ON seg_obs (from_stop_id, to_stop_id, day_type, bucket);
CREATE INDEX IF NOT EXISTS seg_obs_date_idx ON seg_obs (source_date);

CREATE TABLE IF NOT EXISTS seg_runtime (
  from_stop_id text     NOT NULL,
  to_stop_id   text     NOT NULL,
  day_type     text     NOT NULL,
  bucket       smallint NOT NULL,
  n            integer  NOT NULL,           -- sample count (trust gate)
  p15          double precision,
  p50          double precision,            -- the value the ETA uses
  p85          double precision,            -- conservative display / congestion gate
  updated_at   timestamptz NOT NULL,
  PRIMARY KEY (from_stop_id, to_stop_id, day_type, bucket)
);

-- ── Extract one service day's segment-crossing observations ──────────────
-- Idempotent per day (re-running replaces that day's rows). Returns the row
-- count inserted. Best-effort caller (refresh.sh) treats failure as non-fatal.
CREATE OR REPLACE FUNCTION eta_extract_seg_obs(p_day date)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  STOP_RADIUS_M  constant double precision := 100;   -- nearest-approach gate
  SEG_MIN_SEC    constant int := 5;
  SEG_MAX_SEC    constant int := 3600;                -- 60 min ceiling per segment
  v_dow          int := EXTRACT(DOW FROM p_day)::int;
  v_n            int;
BEGIN
  DROP TABLE IF EXISTS _ti, _obs, _cross;

  -- 1. Trip instances seen on p_day, resolved to a GTFS trip via
  --    (route_id, nearest origin-departure <=180s) active that day.
  CREATE TEMP TABLE _ti ON COMMIT DROP AS
  WITH grp AS (
    SELECT vehicle_ref, line_ref, origin_dep
    FROM veh_obs
    WHERE ts >= p_day::timestamptz AND ts < (p_day + 1)::timestamptz
      AND origin_dep IS NOT NULL AND line_ref IS NOT NULL
      AND lat IS NOT NULL AND lon IS NOT NULL
    GROUP BY vehicle_ref, line_ref, origin_dep
  )
  SELECT g.vehicle_ref, g.line_ref, g.origin_dep, m.trip_id
  FROM grp g
  JOIN LATERAL (
    SELECT t.trip_id
    FROM trips t
    JOIN calendar c ON c.service_id = t.service_id
    CROSS JOIN LATERAL (
      SELECT MIN(SPLIT_PART(st2.departure_time,':',1)::int*3600
                 + SPLIT_PART(st2.departure_time,':',2)::int*60
                 + SPLIT_PART(st2.departure_time,':',3)::int) AS origin_sec
      FROM stop_times st2 WHERE st2.trip_id = t.trip_id
    ) o
    WHERE t.route_id = g.line_ref
      AND p_day BETWEEN c.start_date AND c.end_date
      AND CASE v_dow WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
                     WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday WHEN 5 THEN c.friday
                     WHEN 6 THEN c.saturday END = 1
      AND ABS(o.origin_sec
              - (SPLIT_PART(g.origin_dep,':',1)::int*3600
                 + SPLIT_PART(g.origin_dep,':',2)::int*60)) <= 180
    ORDER BY ABS(o.origin_sec
                 - (SPLIT_PART(g.origin_dep,':',1)::int*3600
                    + SPLIT_PART(g.origin_dep,':',2)::int*60)) ASC
    LIMIT 1
  ) m ON true;

  -- 2. The matched instances' observations, as geography points.
  CREATE TEMP TABLE _obs ON COMMIT DROP AS
  SELECT ti.vehicle_ref, ti.line_ref, ti.origin_dep, v.ts,
         ST_SetSRID(ST_MakePoint(v.lon, v.lat), 4326)::geography AS g
  FROM _ti ti
  JOIN veh_obs v
    ON v.vehicle_ref = ti.vehicle_ref AND v.line_ref = ti.line_ref
   AND v.origin_dep = ti.origin_dep
   AND v.ts >= p_day::timestamptz AND v.ts < (p_day + 1)::timestamptz
   AND v.lat IS NOT NULL AND v.lon IS NOT NULL;

  -- 3. Nearest-approach crossing time per (instance, stop on its trip).
  CREATE TEMP TABLE _cross ON COMMIT DROP AS
  SELECT DISTINCT ON (s.vehicle_ref, s.line_ref, s.origin_dep, s.stop_sequence)
         s.vehicle_ref, s.line_ref, s.origin_dep, s.stop_sequence, s.stop_id,
         o.ts AS cross_ts
  FROM (
    SELECT ti.vehicle_ref, ti.line_ref, ti.origin_dep,
           st.stop_sequence, st.stop_id, stp.geom::geography AS g
    FROM _ti ti
    JOIN stop_times st ON st.trip_id = ti.trip_id
    JOIN stops stp ON stp.stop_id = st.stop_id
  ) s
  JOIN _obs o
    ON o.vehicle_ref = s.vehicle_ref AND o.line_ref = s.line_ref
   AND o.origin_dep = s.origin_dep
   AND ST_DWithin(o.g, s.g, STOP_RADIUS_M)
  ORDER BY s.vehicle_ref, s.line_ref, s.origin_dep, s.stop_sequence,
           ST_Distance(o.g, s.g) ASC, o.ts ASC;

  -- 4. Adjacent crossed stop pairs -> one observed arrival-to-arrival time.
  DELETE FROM seg_obs WHERE source_date = p_day;   -- idempotent per day

  INSERT INTO seg_obs (from_stop_id, to_stop_id, day_type, bucket, observed_sec, source_date)
  SELECT tp.from_stop_id, tp.to_stop_id,
         eta_day_type(cf.cross_ts), eta_bucket(cf.cross_ts),
         EXTRACT(EPOCH FROM (ct.cross_ts - cf.cross_ts))::int,
         p_day
  FROM _ti ti
  JOIN LATERAL (
    SELECT st.stop_id AS from_stop_id, st.stop_sequence AS from_seq,
           LEAD(st.stop_id)       OVER w AS to_stop_id,
           LEAD(st.stop_sequence) OVER w AS to_seq
    FROM stop_times st WHERE st.trip_id = ti.trip_id
    WINDOW w AS (ORDER BY st.stop_sequence)
  ) tp ON tp.to_stop_id IS NOT NULL
  JOIN _cross cf ON cf.vehicle_ref = ti.vehicle_ref AND cf.line_ref = ti.line_ref
                AND cf.origin_dep = ti.origin_dep AND cf.stop_sequence = tp.from_seq
  JOIN _cross ct ON ct.vehicle_ref = ti.vehicle_ref AND ct.line_ref = ti.line_ref
                AND ct.origin_dep = ti.origin_dep AND ct.stop_sequence = tp.to_seq
  WHERE ct.cross_ts > cf.cross_ts
    AND EXTRACT(EPOCH FROM (ct.cross_ts - cf.cross_ts)) BETWEEN SEG_MIN_SEC AND SEG_MAX_SEC;

  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- ── Recompute seg_runtime percentiles from the retained seg_obs window ───
-- Prunes seg_obs beyond p_keep_days first, then rebuilds seg_runtime whole
-- (TRUNCATE + reinsert) so percentiles are always exact over the live window.
CREATE OR REPLACE FUNCTION eta_rebuild_seg_runtime(p_keep_days int DEFAULT 30)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM seg_obs
   WHERE source_date < (now() AT TIME ZONE 'Asia/Jerusalem')::date - p_keep_days;

  TRUNCATE seg_runtime;
  INSERT INTO seg_runtime (from_stop_id, to_stop_id, day_type, bucket, n, p15, p50, p85, updated_at)
  SELECT from_stop_id, to_stop_id, day_type, bucket,
         count(*),
         percentile_cont(0.15) WITHIN GROUP (ORDER BY observed_sec),
         percentile_cont(0.50) WITHIN GROUP (ORDER BY observed_sec),
         percentile_cont(0.85) WITHIN GROUP (ORDER BY observed_sec),
         now()
  FROM seg_obs
  GROUP BY from_stop_id, to_stop_id, day_type, bucket;
END;
$$;
