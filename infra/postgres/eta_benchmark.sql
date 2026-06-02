-- ETA accuracy benchmark — how we PROVE the additive model is better, instead
-- of eyeballing busnearby. Replays the veh_obs archive as-if-live and scores
-- predictions with the Transit ETA-Accuracy-Benchmark (RTD-Denver / Arcadis,
-- the de-facto industry yardstick) plus academic MAE/RMSE/P85/early-rate.
--
-- METHOD (research §Q4, strict hold-out):
--   * GROUND TRUTH: a vehicle's actual arrival at each stop = its nearest-
--     approach crossing time (same reconstruction the seg_runtime rollup uses).
--   * REPLAY: for each decision instant t (an archived observation) and each
--     downstream stop the bus reaches within 15 min, ask rt_position_eta what
--     it WOULD have predicted given only the vehicle's position at t, then
--     compare to the reconstructed actual arrival.
--   * err_sec = actual - predicted  (negative => predicted too late i.e. the
--     bus came EARLY vs our prediction; positive => bus came later than we said)
--
-- THE TRANSIT BENCHMARK — four time-to-arrival buckets with ASYMMETRIC,
-- narrowing tolerances (early penalised harder than late, since arriving early
-- makes a rider miss the bus). accurate iff err_sec ∈ [-early_tol, +late_tol]:
--     0-3 min away : [-30s , +90s ]
--     3-6 min away : [-60s , +150s]
--     6-10 min away: [-60s , +210s]
--     10-15 min away:[-90s , +270s]
-- Per-bucket accuracy % = accurate/total; OVERALL = straight average of the
-- four bucket %s (deliberately up-weights the small near-term buckets).
--
-- Idempotent (CREATE OR REPLACE). Read-only: computes a report, writes nothing.
-- Until the archive accrues trip-tagged (origin_dep) data the replay simply
-- returns few/zero rows; the scoring is exercised by the synthetic test.

-- Transit-benchmark accuracy classifier. err = actual - predicted (seconds).
CREATE OR REPLACE FUNCTION eta_accurate(p_horizon_sec double precision,
                                        p_err_sec     double precision)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_horizon_sec <= 180 THEN p_err_sec BETWEEN -30 AND 90
    WHEN p_horizon_sec <= 360 THEN p_err_sec BETWEEN -60 AND 150
    WHEN p_horizon_sec <= 600 THEN p_err_sec BETWEEN -60 AND 210
    WHEN p_horizon_sec <= 900 THEN p_err_sec BETWEEN -90 AND 270
    ELSE NULL                                  -- outside the 15-min window
  END;
$$;

CREATE OR REPLACE FUNCTION eta_horizon_bucket(p_horizon_sec double precision)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_horizon_sec <= 180 THEN '0-3'
    WHEN p_horizon_sec <= 360 THEN '3-6'
    WHEN p_horizon_sec <= 600 THEN '6-10'
    WHEN p_horizon_sec <= 900 THEN '10-15'
    ELSE NULL END;
$$;

-- Replay + score one service day. Returns one row per horizon bucket plus an
-- 'OVERALL' row (straight average of the bucket accuracy %s, per the benchmark).
CREATE OR REPLACE FUNCTION eta_benchmark(p_day date)
RETURNS TABLE(
  horizon_bucket text,
  n              bigint,
  within_pct     numeric,   -- Transit benchmark accuracy
  mae_s          numeric,
  rmse_s         numeric,
  p85_err_s      numeric,
  early_rate_pct numeric    -- share predicted later than actual (bus came early)
) LANGUAGE plpgsql AS $$
DECLARE
  v_dow int := EXTRACT(DOW FROM p_day)::int;
BEGIN
  DROP TABLE IF EXISTS _ti, _gt, _pred;

  -- Trip instances resolved to a GTFS trip (durable route_id + nearest origin).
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
    FROM trips t JOIN calendar c ON c.service_id = t.service_id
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
      AND ABS(o.origin_sec - (SPLIT_PART(g.origin_dep,':',1)::int*3600
                              + SPLIT_PART(g.origin_dep,':',2)::int*60)) <= 180
    ORDER BY ABS(o.origin_sec - (SPLIT_PART(g.origin_dep,':',1)::int*3600
                                 + SPLIT_PART(g.origin_dep,':',2)::int*60)) ASC
    LIMIT 1
  ) m ON true;

  -- Ground-truth arrivals: nearest-approach crossing per (instance, stop).
  CREATE TEMP TABLE _gt ON COMMIT DROP AS
  SELECT DISTINCT ON (s.vehicle_ref, s.line_ref, s.origin_dep, s.stop_id)
         s.vehicle_ref, s.line_ref, s.origin_dep, s.stop_id, o.ts AS actual_ts
  FROM (
    SELECT ti.vehicle_ref, ti.line_ref, ti.origin_dep, st.stop_id,
           stp.geom::geography AS g
    FROM _ti ti
    JOIN stop_times st ON st.trip_id = ti.trip_id
    JOIN stops stp ON stp.stop_id = st.stop_id
  ) s
  JOIN veh_obs o
    ON o.vehicle_ref = s.vehicle_ref AND o.line_ref = s.line_ref
   AND o.origin_dep = s.origin_dep
   AND o.ts >= p_day::timestamptz AND o.ts < (p_day + 1)::timestamptz
   AND ST_DWithin(ST_SetSRID(ST_MakePoint(o.lon,o.lat),4326)::geography, s.g, 100)
  ORDER BY s.vehicle_ref, s.line_ref, s.origin_dep, s.stop_id,
           ST_Distance(ST_SetSRID(ST_MakePoint(o.lon,o.lat),4326)::geography, s.g) ASC;

  -- Replay: each decision obs x each downstream stop reached within 15 min.
  CREATE TEMP TABLE _pred ON COMMIT DROP AS
  SELECT EXTRACT(EPOCH FROM (g.actual_ts - d.ts))            AS horizon_sec,
         EXTRACT(EPOCH FROM (g.actual_ts - e.eta_ts))        AS err_sec
  FROM _ti ti
  JOIN veh_obs d
    ON d.vehicle_ref = ti.vehicle_ref AND d.line_ref = ti.line_ref
   AND d.origin_dep = ti.origin_dep
   AND d.ts >= p_day::timestamptz AND d.ts < (p_day + 1)::timestamptz
   AND d.lat IS NOT NULL AND d.lon IS NOT NULL
  JOIN _gt g
    ON g.vehicle_ref = ti.vehicle_ref AND g.line_ref = ti.line_ref
   AND g.origin_dep = ti.origin_dep
   AND g.actual_ts > d.ts
   AND EXTRACT(EPOCH FROM (g.actual_ts - d.ts)) BETWEEN 1 AND 900
  JOIN LATERAL rt_position_eta(ti.line_ref, ti.origin_dep, d.lat, d.lon,
                               g.stop_id, true, d.ts) e ON true
  WHERE e.eta_ts IS NOT NULL;

  RETURN QUERY
  WITH scored AS (
    SELECT eta_horizon_bucket(horizon_sec) AS hb, horizon_sec, err_sec,
           eta_accurate(horizon_sec, err_sec) AS ok
    FROM _pred WHERE eta_horizon_bucket(horizon_sec) IS NOT NULL
  ),
  per_bucket AS (
    SELECT hb,
           count(*)::bigint AS n,
           round(100.0*avg((ok)::int), 1) AS within_pct,
           round(avg(abs(err_sec))) AS mae_s,
           round(sqrt(avg(err_sec*err_sec))) AS rmse_s,
           round((percentile_cont(0.85) WITHIN GROUP (ORDER BY abs(err_sec)))::numeric) AS p85_err_s,
           round(100.0*avg((err_sec < 0)::int), 1) AS early_rate_pct
    FROM scored GROUP BY hb
  )
  SELECT * FROM per_bucket
  UNION ALL
  SELECT 'OVERALL', sum(per_bucket.n)::bigint,
         round(avg(per_bucket.within_pct), 1),  -- straight avg of bucket %s
         NULL::numeric, NULL::numeric, NULL::numeric, NULL::numeric
  FROM per_bucket
  ORDER BY 1;
END;
$$;
