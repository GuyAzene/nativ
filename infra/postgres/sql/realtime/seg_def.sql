-- seg_def: per-shape stop-to-stop segments with the schedule-implied travel
-- time. The base of the additive ETA (ETA = now + sum of segment times, see
-- rt_eta.sql) and of the seg_runtime observed-time rollup.
--
-- WHY THIS EXISTS
-- The current position ETA is algebraically `now + scheduled_remaining_time`.
-- seg_def makes that sum explicit per segment, so each segment's time can be
-- swapped from the SCHEDULED value (this table's scheduled_sec) to an OBSERVED
-- median (seg_runtime) once enough history accrues. Until then scheduled_sec
-- IS the fallback, and the additive ETA reproduces today's behaviour exactly.
--
-- SEGMENT = the stretch between two consecutive stops on a shape. We take the
-- stop sequence + distances from ONE representative trip per shape: the trip
-- with the most stops (ties -> min trip_id), so a short-turn / truncated
-- variant sharing the shape can't define a stunted segment list.
--
-- DISTANCES are stop_times.shape_dist_traveled (meters). rt_position_eta snaps
-- a vehicle to s_veh = ST_LineLocatePoint(geom)*length_m and compares it to
-- shape_dist_traveled directly (verified equal in meters), so a vehicle's
-- segment is found by start_m <= s_veh < end_m with no extra geometry here.
--
-- scheduled_sec = scheduled arrival at to_stop - scheduled arrival at from_stop
-- (ARRIVAL-to-ARRIVAL), parsed 28h-safe (GTFS allows 25:30:00 for the late
-- service day). This equals dwell_at_from + travel(from->to), which is exactly
-- what the observed rollup measures (nearest-approach to from_stop -> nearest-
-- approach to to_stop). Keeping both definitions arrival-to-arrival lets the
-- ETA COALESCE(observed_p50, scheduled_sec) mix the two apples-to-apples. At
-- our 30s cadence dwell can't be cleanly split from running time, so it stays
-- folded into the segment (research-sanctioned "combined stop-region time").
--
-- KEY: (shape_id, seg_seq). seg_def is rebuilt every refresh from the CURRENT
-- feed, so shape_id churn across MoT publications is a non-issue here. The
-- PERSISTENT observed store (seg_runtime) instead keys on the stable national
-- (from_stop_id, to_stop_id) pair so it survives republication.
--
-- Idempotent: dropped and rebuilt by every load (load-feed.sh), from the
-- loaded trips and stop_times.

DROP TABLE IF EXISTS seg_def CASCADE;

CREATE TABLE seg_def AS
WITH rep_trip AS (
  -- One trip per shape: the one with the most stops (ties -> min trip_id).
  SELECT DISTINCT ON (t.shape_id)
         t.shape_id, t.trip_id
  FROM trips t
  JOIN (SELECT trip_id, count(*) AS n FROM stop_times GROUP BY trip_id) cnt
    ON cnt.trip_id = t.trip_id
  WHERE t.shape_id IS NOT NULL
  ORDER BY t.shape_id, cnt.n DESC, t.trip_id
),
seq AS (
  SELECT rt.shape_id,
         st.stop_id,
         st.stop_sequence,
         st.shape_dist_traveled AS s,
         SPLIT_PART(st.arrival_time,  ':',1)::int*3600
           + SPLIT_PART(st.arrival_time,  ':',2)::int*60
           + SPLIT_PART(st.arrival_time,  ':',3)::int AS arr_sec,
         SPLIT_PART(st.departure_time,':',1)::int*3600
           + SPLIT_PART(st.departure_time,':',2)::int*60
           + SPLIT_PART(st.departure_time,':',3)::int AS dep_sec
  FROM rep_trip rt
  JOIN stop_times st ON st.trip_id = rt.trip_id
  WHERE st.shape_dist_traveled IS NOT NULL
),
paired AS (
  SELECT shape_id,
         row_number() OVER w           AS seg_seq,
         stop_id                       AS from_stop_id,
         arr_sec                       AS from_arr_sec,
         s                             AS start_m,
         LEAD(stop_id)  OVER w         AS to_stop_id,
         LEAD(arr_sec)  OVER w         AS to_arr_sec,
         LEAD(s)        OVER w         AS end_m
  FROM seq
  WINDOW w AS (PARTITION BY shape_id ORDER BY stop_sequence)
)
SELECT shape_id,
       seg_seq::int                       AS seg_seq,
       from_stop_id,
       to_stop_id,
       start_m,
       end_m,
       GREATEST(0, to_arr_sec - from_arr_sec) AS scheduled_sec
FROM paired
WHERE to_stop_id IS NOT NULL
  AND end_m IS NOT NULL
  AND end_m > start_m;   -- drop zero/negative-length artefacts (bad shape_dist)

ALTER TABLE seg_def ADD PRIMARY KEY (shape_id, seg_seq);
-- Vehicle-in-segment lookup (start_m <= s_veh < end_m) per shape.
CREATE INDEX seg_def_shape_start_idx ON seg_def (shape_id, start_m, end_m);
-- Stable stop-pair lookup (joins seg_def -> persistent seg_runtime).
CREATE INDEX seg_def_stoppair_idx    ON seg_def (from_stop_id, to_stop_id);

ANALYZE seg_def;
