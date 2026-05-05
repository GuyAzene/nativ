-- Per-route, per-direction, per-day-of-week-bucket, per-hour median
-- headway. Feeds the scoring function's risk_premium(headway) and the
-- missed-cycle buffer in the routing pipeline rebuild (Phase 1).
--
-- Sampling: pick the most-served stop per (route_id, direction_id) as
-- the representative; take all consecutive arrival deltas at that stop
-- across active services in each dow_bucket; bin each delta by the
-- midpoint hour (averages bucket-boundary noise out); aggregate
-- median + p25/p75 + count per bucket.
--
-- DOW buckets reflect Israeli service patterns:
--   weekday: any service with sun/mon/tue/wed/thu set
--   fri:     friday-running services (typically truncated)
--   sat:     saturday-running services (sparse, few operators)
--
-- Two-stage materialization. The first view (route_rep_stop) is small
-- and cheap; the second (route_headway) joins through it on indexed
-- columns. Combining into one materialized view forces Postgres into
-- a 4M-cost plan that runs ~10+ minutes — splitting cuts total
-- runtime to under a minute by letting each stage finish before the
-- next consumes it.
--
-- Idempotent: CREATE IF NOT EXISTS for first run; refresh.sh issues
-- subsequent REFRESH MATERIALIZED VIEW CONCURRENTLY (the unique
-- indexes satisfy CONCURRENTLY's requirement).

-- Stage 1: most-served stop per (route, direction). COUNT(*) is fine
-- here in place of COUNT(DISTINCT trip_id) — trips visit each stop
-- at most once normally, the small inaccuracy doesn't affect ranking.
-- DISTINCT ON avoids a window function for picking the top.
CREATE MATERIALIZED VIEW IF NOT EXISTS route_rep_stop AS
WITH per_stop_count AS (
  SELECT
    t.route_id,
    COALESCE(t.direction_id, 0) AS direction_id,
    st.stop_id,
    COUNT(*) AS visits,
    MIN(st.stop_sequence) AS min_seq
  FROM stop_times st
  JOIN trips t ON t.trip_id = st.trip_id
  GROUP BY t.route_id, COALESCE(t.direction_id, 0), st.stop_id
)
SELECT DISTINCT ON (route_id, direction_id)
  route_id,
  direction_id,
  stop_id AS representative_stop_id
FROM per_stop_count
ORDER BY route_id, direction_id, visits DESC, min_seq ASC;

CREATE UNIQUE INDEX IF NOT EXISTS route_rep_stop_pk
  ON route_rep_stop (route_id, direction_id);

-- Stage 2: median headway per (route, dir, dow_bucket, hour).
CREATE MATERIALIZED VIEW IF NOT EXISTS route_headway AS
WITH service_buckets AS (
  -- A single service_id can run in multiple buckets (e.g. a service
  -- that runs Sun-Fri provides samples to both weekday AND fri).
  SELECT service_id, 'weekday' AS dow_bucket
  FROM calendar
  WHERE sunday + monday + tuesday + wednesday + thursday >= 1
  UNION ALL
  SELECT service_id, 'fri' FROM calendar WHERE friday = 1
  UNION ALL
  SELECT service_id, 'sat' FROM calendar WHERE saturday = 1
),
arrivals AS (
  -- Arrivals at the rep stop for each (route, dir, dow_bucket).
  -- arrival_time is text because GTFS allows >24:00 for the 28h
  -- service day; ::interval handles that natively. EPOCH gives
  -- seconds-since-midnight (or seconds-since-yesterday-midnight for
  -- 24+h trips, which we mod 24 at the hour-binning step).
  -- pickup_type=1 means boarding forbidden — drop-off-only stops
  -- aren't real boarding points and don't count as headway samples.
  SELECT
    t.route_id,
    COALESCE(t.direction_id, 0) AS direction_id,
    sb.dow_bucket,
    rs.representative_stop_id,
    EXTRACT(EPOCH FROM st.arrival_time::interval)::int AS arr_sec
  FROM route_rep_stop rs
  JOIN trips t
    ON t.route_id = rs.route_id
    AND COALESCE(t.direction_id, 0) = rs.direction_id
  JOIN stop_times st
    ON st.trip_id = t.trip_id
    AND st.stop_id = rs.representative_stop_id
  JOIN service_buckets sb ON sb.service_id = t.service_id
  WHERE st.arrival_time IS NOT NULL
    AND COALESCE(st.pickup_type, 0) = 0
),
deltas AS (
  -- Consecutive arrival deltas at the rep stop per
  -- (route, dir, dow_bucket). Bin each delta by midpoint hour to
  -- average out hour-boundary artifacts. LAG is partition-bounded so
  -- the first arrival per partition gets NULL delta and is filtered
  -- downstream.
  SELECT
    route_id,
    direction_id,
    dow_bucket,
    representative_stop_id,
    (((arr_sec + LAG(arr_sec) OVER w) / 2) / 3600) % 24 AS hour_of_day,
    arr_sec - LAG(arr_sec) OVER w AS delta_sec
  FROM arrivals
  WINDOW w AS (
    PARTITION BY route_id, direction_id, dow_bucket
    ORDER BY arr_sec
  )
)
SELECT
  route_id,
  direction_id,
  dow_bucket,
  hour_of_day,
  PERCENTILE_DISC(0.50) WITHIN GROUP (ORDER BY delta_sec)::int
    AS median_headway_seconds,
  PERCENTILE_DISC(0.25) WITHIN GROUP (ORDER BY delta_sec)::int
    AS p25_headway_seconds,
  PERCENTILE_DISC(0.75) WITHIN GROUP (ORDER BY delta_sec)::int
    AS p75_headway_seconds,
  COUNT(*)::int AS sample_count,
  -- representative_stop_id is invariant within (route, direction).
  MAX(representative_stop_id) AS representative_stop_id
FROM deltas
WHERE delta_sec IS NOT NULL
  AND delta_sec > 0
  -- 6h cap. Anything longer is a service-end-to-service-start gap,
  -- not a real headway. Pure outlier filtering before percentile
  -- computation.
  AND delta_sec <= 21600
GROUP BY route_id, direction_id, dow_bucket, hour_of_day
HAVING COUNT(*) >= 3;

-- Unique index: (a) satisfies REFRESH ... CONCURRENTLY's requirement,
-- (b) supports the helper's hourly point lookup at sub-millisecond.
CREATE UNIQUE INDEX IF NOT EXISTS route_headway_pk
  ON route_headway (route_id, direction_id, dow_bucket, hour_of_day);
