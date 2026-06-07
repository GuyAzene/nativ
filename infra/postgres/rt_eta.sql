-- Position-based realtime ETA for the stop board (CP2).
--
-- The MoT SIRI ExpectedArrivalTime is schedule-bound and goes stale (a stuck
-- bus keeps a frozen ETA; ETA is even inversely correlated with distance).
-- The vehicle POSITION, however, is real. So we ignore the agency's predicted
-- time and recompute from where the bus physically is, using the SCHEDULE's
-- own speed profile rather than an estimated speed (which the research says to
-- defer/tune). This is the standard "schedule + delay-propagation" model
-- (OTP2/OneBusAway), but with the delay DERIVED FROM POSITION:
--
--   1. Snap the vehicle's GPS onto its trip's shape  -> s_veh (m along route).
--   2. From stop_times (shape_dist_traveled = s, departure_time = scheduled),
--      interpolate the time the bus was SCHEDULED to be at s_veh -> t_sched.
--   3. deviation = now - t_sched           (positive = running late)
--   4. eta = scheduled_arrival_at_target + deviation
--
-- A stuck bus -> s_veh not advancing -> deviation grows -> eta pushes later
-- (correct), defeating the frozen-countdown lie. ETA is monotonic in position.
--
-- Guards:
--   - off-route > MAX_OFFROUTE_M  -> NULL (snap untrustworthy; caller keeps schedule)
--   - s_veh >= s_stop             -> bus already passed this stop -> NULL (suppress)
--   - pre-departure layover (vehicle at/near origin, now < origin departure)
--                                 -> deviation 0 (trust schedule, don't predict early)
--   - deviation clamped to [-120s, +3600s] so a bad snap can't produce garbage.
--
-- Rail has no shapes in the MoT feed, so shape_geom lookup misses -> NULL ->
-- caller falls back to the agency time. That naturally implements the mode
-- split (buses get position ETA; rail/LRT keep provider ETA) without a
-- route_type branch here. CP3 adds the explicit agency-ETA plausibility gate.

DROP FUNCTION IF EXISTS rt_position_eta(text, text, double precision, double precision, text, timestamptz);
DROP FUNCTION IF EXISTS rt_position_eta(text, text, double precision, double precision, text, boolean, timestamptz);
DROP FUNCTION IF EXISTS rt_position_eta(text, text, double precision, double precision, text, boolean, timestamptz, text, double precision);

CREATE FUNCTION rt_position_eta(
  p_route_id    text,
  p_origin_dep  text,               -- trip origin departure "HH:MM" (SIRI fallback key)
  p_lat         double precision,
  p_lon         double precision,
  p_target_stop text,               -- monitored stop_id
  p_departed    boolean DEFAULT true, -- false => vehicle has not started journey
  p_now         timestamptz DEFAULT now(),
  p_trip_id     text DEFAULT NULL,    -- exact GTFS trip_id (canonical; skips the
                                      -- (route_id, origin±tol) re-match when given)
  p_dist        double precision DEFAULT NULL  -- SIRI DistanceFromStop: cumulative
                                      -- metres from journey start. Same metric as
                                      -- shape_dist_traveled (verified ratio 1.000),
                                      -- so it IS the along-shape position — exact,
                                      -- and immune to GPS-snap error on self-
                                      -- crossing routes. Preferred over the snap.
) RETURNS TABLE(
  trip_id       text,
  s_veh         double precision,   -- meters along shape (snapped)
  off_route_m   double precision,
  s_stop        double precision,   -- meters along shape of the target stop
  sched_arr_sec integer,            -- scheduled arrival at target, sec-since-midnight
  sched_at_sveh double precision,   -- scheduled sec-since-midnight at s_veh (interpolated)
  deviation_sec double precision,
  eta_ts        timestamptz,        -- predicted arrival (NULL => use schedule/agency)
  reason        text
) LANGUAGE plpgsql STABLE AS $$
DECLARE
  MAX_OFFROUTE_M constant double precision := 100;   -- reject snaps beyond this
  DEV_MIN        constant double precision := -120;  -- allow up to 2 min early
  DEV_MAX        constant double precision := 3600;  -- cap lateness at 60 min
  MIN_N          constant int := 5;                  -- min seg_runtime samples to trust observed
  v_today        date;
  v_dow          int;
  v_now_sec      double precision;
  v_trip         text;
  v_shape        text;
  v_pt           geometry;
  v_frac         double precision;
  v_len          double precision;
  v_s_veh        double precision;
  v_off          double precision;
  v_s_stop       double precision;
  v_arr_sec      int;
  v_origin_sec   double precision;
  v_lo_s         double precision;
  v_lo_sec       double precision;
  v_hi_s         double precision;
  v_hi_sec       double precision;
  v_sched        double precision;
  v_dev          double precision;
  v_remaining    double precision;
  v_reason       text := 'ok';
BEGIN
  v_today   := (p_now AT TIME ZONE 'Asia/Jerusalem')::date;
  v_dow     := EXTRACT(DOW FROM (p_now AT TIME ZONE 'Asia/Jerusalem'))::int;
  v_now_sec := EXTRACT(EPOCH FROM (p_now AT TIME ZONE 'Asia/Jerusalem')::time);

  -- Resolve the trip via (route_id, origin departure) active today, matching
  -- the NEAREST origin within ORIGIN_TOL_SEC. SIRI's OriginAimedDepartureTime
  -- can drift ~1 min from our GTFS for the same physical run (feed-publication
  -- differences); the research uses ±5 min. We use ±180s — enough to absorb
  -- the drift but tight enough not to grab the next/previous run on a
  -- high-frequency line. Only trips that actually serve the target stop are
  -- considered, so a near origin on a different branch can't win.
  -- Canonical resolution: when the exact trip_id is given (reconstructed from
  -- SIRI FramedVehicleJourneyRef), use it directly — no (route_id, origin±tol)
  -- ambiguity. Falls back to the tolerance match when absent or not found.
  IF p_trip_id IS NOT NULL THEN
    SELECT t.trip_id, t.shape_id INTO v_trip, v_shape
    FROM trips t WHERE t.trip_id = p_trip_id;
  END IF;

  IF v_trip IS NULL THEN
  DECLARE
    ORIGIN_TOL_SEC constant int := 180;
    v_target_sec   int := SPLIT_PART(p_origin_dep,':',1)::int*3600
                          + SPLIT_PART(p_origin_dep,':',2)::int*60;
  BEGIN
    SELECT cand.trip_id, cand.shape_id
      INTO v_trip, v_shape
    FROM (
      SELECT t.trip_id, t.shape_id,
             (SELECT MIN(SPLIT_PART(st2.departure_time,':',1)::int*3600
                         + SPLIT_PART(st2.departure_time,':',2)::int*60
                         + SPLIT_PART(st2.departure_time,':',3)::int)
              FROM stop_times st2 WHERE st2.trip_id = t.trip_id) AS origin_sec
      FROM trips t
      JOIN calendar c ON c.service_id = t.service_id
      WHERE t.route_id = p_route_id
        AND v_today BETWEEN c.start_date AND c.end_date
        AND CASE v_dow WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
                       WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday WHEN 5 THEN c.friday
                       WHEN 6 THEN c.saturday END = 1
        AND EXISTS (SELECT 1 FROM stop_times st
                    WHERE st.trip_id = t.trip_id AND st.stop_id = p_target_stop)
    ) cand
    WHERE ABS(cand.origin_sec - v_target_sec) <= ORIGIN_TOL_SEC
    ORDER BY ABS(cand.origin_sec - v_target_sec) ASC
    LIMIT 1;
  END;
  END IF;

  IF v_trip IS NULL THEN
    reason := 'no_trip'; RETURN NEXT; RETURN;
  END IF;
  IF v_shape IS NULL THEN
    reason := 'no_shape'; RETURN NEXT; RETURN;   -- rail/LRT: caller keeps agency ETA
  END IF;

  -- Target stop's distance-along-shape + scheduled arrival.
  SELECT st.shape_dist_traveled,
         SPLIT_PART(st.arrival_time,':',1)::int*3600
           + SPLIT_PART(st.arrival_time,':',2)::int*60
           + SPLIT_PART(st.arrival_time,':',3)::int
    INTO v_s_stop, v_arr_sec
  FROM stop_times st
  WHERE st.trip_id = v_trip AND st.stop_id = p_target_stop
  LIMIT 1;

  IF v_s_stop IS NULL THEN
    reason := 'stop_not_on_trip'; RETURN NEXT; RETURN;
  END IF;

  -- NOT-DEPARTED short-circuit. A bus still at its origin is often parked off
  -- the line shape (depot/terminal), which would trip the off-route guard
  -- below — but its ETA is schedule-anchored and needs no snap. Compute it
  -- here from max(now, scheduled_origin) + full scheduled travel time, before
  -- any GPS-snap guard can drop it.
  IF NOT p_departed THEN
    SELECT MIN(SPLIT_PART(st.departure_time,':',1)::int*3600
               + SPLIT_PART(st.departure_time,':',2)::int*60
               + SPLIT_PART(st.departure_time,':',3)::int)
      INTO v_origin_sec
    FROM stop_times st WHERE st.trip_id = v_trip;
    DECLARE
      v_start_sec  double precision := GREATEST(v_now_sec, v_origin_sec);
      v_travel_sec double precision := GREATEST(0, v_arr_sec - v_origin_sec);
    BEGIN
      trip_id := v_trip; s_stop := v_s_stop; sched_arr_sec := v_arr_sec;
      deviation_sec := (v_start_sec + v_travel_sec) - v_arr_sec;
      eta_ts := ((v_today::timestamp AT TIME ZONE 'Asia/Jerusalem')
                 + make_interval(secs => v_start_sec + v_travel_sec));
      reason := 'not_departed';
      RETURN NEXT; RETURN;
    END;
  END IF;

  -- Snap vehicle to the shape.
  v_pt := ST_SetSRID(ST_MakePoint(p_lon, p_lat), 4326);
  SELECT sg.length_m,
         ST_LineLocatePoint(sg.geom_geom, v_pt),
         ST_Distance(sg.geom_geog, v_pt::geography)
    INTO v_len, v_frac, v_off
  FROM shape_geom sg WHERE sg.shape_id = v_shape;

  v_s_veh := v_frac * v_len;

  -- Prefer the operator odometer (SIRI DistanceFromStop) as the along-shape
  -- position when it's present and in range. It's an exact cumulative-distance
  -- measure in the same metric as the shape, so it (a) avoids GPS-snap error and
  -- (b) RESCUES a vehicle whose GPS snapped off-route (self-crossing route / noisy
  -- fix) but reports a valid distance — which would otherwise return 'off_route'
  -- and fall back to the agency ETA. Guard: only override when the GPS is itself
  -- off-route OR the two agree within ODO_TOL, so a good on-route snap is never
  -- second-guessed by a bad odometer reading.
  IF p_dist IS NOT NULL AND p_dist >= 0 AND p_dist <= v_len THEN
    DECLARE
      ODO_TOL constant double precision := 500;  -- metres
    BEGIN
      IF v_off > MAX_OFFROUTE_M OR ABS(p_dist - v_s_veh) <= ODO_TOL THEN
        v_s_veh := p_dist;
        v_off   := 0;       -- odometer is on-route by construction
        v_reason := 'odometer';
      END IF;
    END;
  END IF;

  IF v_off > MAX_OFFROUTE_M THEN
    trip_id:=v_trip; s_veh:=v_s_veh; off_route_m:=v_off; s_stop:=v_s_stop;
    sched_arr_sec:=v_arr_sec; reason:='off_route'; RETURN NEXT; RETURN;
  END IF;

  IF v_s_veh >= v_s_stop THEN
    trip_id:=v_trip; s_veh:=v_s_veh; off_route_m:=v_off; s_stop:=v_s_stop;
    sched_arr_sec:=v_arr_sec; reason:='passed'; RETURN NEXT; RETURN;
  END IF;

  trip_id       := v_trip;
  s_veh         := v_s_veh;
  off_route_m   := v_off;
  s_stop        := v_s_stop;
  sched_arr_sec := v_arr_sec;

  -- DEPARTED bus: ADDITIVE ETA (research "Stage 0"). Sum the distance-prorated
  -- travel time of every segment between the vehicle's snapped position and the
  -- target stop, preferring the OBSERVED time-of-day median (seg_runtime, when
  -- it has >= MIN_N samples for this day_type+bucket) and falling back to the
  -- SCHEDULED time (seg_def.scheduled_sec) per segment otherwise.
  --   eta = now + Σ segment_time · (prorated remaining fraction)
  --
  -- This is the congestion fix: a segment that historically takes 7 min at
  -- 08:30 contributes 7 min even when the schedule allots 2, and a bus stuck
  -- mid-segment can no longer freeze the countdown — every DOWNSTREAM segment
  -- still accrues its full historical time-of-day running time. With
  -- seg_runtime empty the sum reduces to scheduled remaining time, i.e. exactly
  -- today's behaviour (no regression until observed history matures).
  --
  -- Bucket/day_type are evaluated at p_now (current conditions); over a typical
  -- trip the bucket shifts by at most 1-2, refined in a later stage. The
  -- per-segment fraction handles both the partial CURRENT segment (overlap
  -- begins at s_veh) and the target stop landing on a segment boundary.
  SELECT COALESCE(SUM(
           COALESCE(sr.p50, sd.scheduled_sec)
           * (LEAST(sd.end_m, v_s_stop) - GREATEST(sd.start_m, v_s_veh))
             / NULLIF(sd.end_m - sd.start_m, 0)
         ), 0)
    INTO v_remaining
  FROM seg_def sd
  LEFT JOIN seg_runtime sr
    ON  sr.from_stop_id = sd.from_stop_id AND sr.to_stop_id = sd.to_stop_id
    AND sr.day_type = eta_day_type(p_now) AND sr.bucket = eta_bucket(p_now)
    AND sr.n >= MIN_N
  WHERE sd.shape_id = v_shape
    AND sd.end_m   > v_s_veh
    AND sd.start_m < v_s_stop;

  sched_at_sveh := NULL;   -- legacy field; the additive model does not interpolate
  eta_ts        := p_now + make_interval(secs => v_remaining);
  -- "deviation" reinterpreted as predicted-minus-scheduled remaining time
  -- (positive => we predict slower than the timetable).
  deviation_sec := v_remaining - (v_arr_sec - v_now_sec);
  reason        := v_reason;
  RETURN NEXT;
END;
$$;


-- ───────────────────────────────────────────────────────────────────────
-- CP3: board-level decision — trust the agency ETA, replace it with our
-- position ETA, or fall back to schedule. One call per live SIRI visit.
--
-- Inputs: the SIRI visit's (route_id, origin_dep, lat/lon, route_type, and
-- the agency's own ExpectedArrivalTime). Output: the single arrival time the
-- board should display, plus a `source` telling which path was chosen.
--
-- Decision policy (mirrors how mature apps treat unreliable agency ETAs):
--   * MODE SPLIT — rail (route_type 2) and light rail/tram (0) are signalled
--     and schedule-adherent, AND have no GTFS shapes (so position ETA is
--     impossible anyway): trust the agency ExpectedArrivalTime as-is.
--   * BUS (route_type 3) — compute the position ETA. Then PLAUSIBILITY-GATE
--     the agency ETA against position:
--       - if position ETA is unavailable (off-route / no trip / passed):
--         keep the agency ETA (best we have) -> source 'agency'.
--       - if the agency ETA implies an impossible average speed to cover the
--         remaining distance (too fast >120 km/h, or "arriving" while far),
--         or disagrees with the position ETA by more than DISAGREE_SEC:
--         the agency ETA is stale/implausible -> use position ETA ->
--         source 'position'.
--       - otherwise the two agree: keep the agency ETA (smoother, operator-
--         blessed) -> source 'agency'.
-- This makes the board self-correct exactly where the agency lies (the stale
-- frozen-ETA / far-but-soon case) while not second-guessing good agency data.

DROP FUNCTION IF EXISTS rt_board_eta(text, text, double precision, double precision, text, int, timestamptz, timestamptz);
DROP FUNCTION IF EXISTS rt_board_eta(text, text, double precision, double precision, text, int, timestamptz, boolean, timestamptz);
DROP FUNCTION IF EXISTS rt_board_eta(text, text, double precision, double precision, text, int, timestamptz, boolean, timestamptz, text, double precision);

CREATE FUNCTION rt_board_eta(
  p_route_id    text,
  p_origin_dep  text,
  p_lat         double precision,
  p_lon         double precision,
  p_target_stop text,
  p_route_type  int,
  p_agency_eta  timestamptz,        -- SIRI ExpectedArrivalTime (may be NULL)
  p_departed    boolean DEFAULT true,
  p_now         timestamptz DEFAULT now(),
  p_trip_id     text DEFAULT NULL,             -- exact GTFS trip_id (canonical)
  p_dist        double precision DEFAULT NULL  -- SIRI DistanceFromStop (metres)
) RETURNS TABLE(
  eta_ts        timestamptz,
  source        text,               -- 'agency' | 'position' | 'schedule'
  deviation_sec double precision,
  d_remain_m    double precision,
  detail        text
) LANGUAGE plpgsql STABLE AS $$
DECLARE
  DISAGREE_SEC  constant double precision := 180;   -- >3 min apart => distrust agency
  MAX_SPEED_MS  constant double precision := 33.3;  -- 120 km/h ceiling for buses
  r             record;
  v_agency_secs double precision;
  v_implied_v   double precision;
BEGIN
  -- Rail / light rail: trust the operator. (Also they have no shapes.)
  IF p_route_type IN (0, 2) THEN
    eta_ts := p_agency_eta; source := 'agency'; detail := 'mode_rail_lrt';
    RETURN NEXT; RETURN;
  END IF;

  SELECT * INTO r
  FROM rt_position_eta(p_route_id, p_origin_dep, p_lat, p_lon, p_target_stop,
                       p_departed, p_now, p_trip_id, p_dist);

  d_remain_m    := r.s_stop - r.s_veh;
  deviation_sec := r.deviation_sec;

  -- No usable position ETA -> keep the agency time (best available).
  IF r.eta_ts IS NULL THEN
    eta_ts := p_agency_eta; source := 'agency'; detail := COALESCE(r.reason,'no_position');
    RETURN NEXT; RETURN;
  END IF;

  -- No agency ETA at all -> use position.
  IF p_agency_eta IS NULL THEN
    eta_ts := r.eta_ts; source := 'position'; detail := 'no_agency'; RETURN NEXT; RETURN;
  END IF;

  -- Bus with a usable position ETA: PREFER it. MoT's ExpectedArrivalTime is
  -- schedule-bound, not position-derived, so it lies as the bus approaches (it
  -- says "1 min" when the bus is already here, or expires while the bus is
  -- still en route, which made the row vanish from the board prematurely). The
  -- GPS-snapped position ETA reflects where the vehicle actually is, so trust it
  -- whenever we have one. Fall back to the agency time only when the position
  -- ETA is implausible (a bad snap), bounded to [-2 min, +2 h].
  IF EXTRACT(EPOCH FROM (r.eta_ts - p_now)) BETWEEN -120 AND 7200 THEN
    eta_ts := r.eta_ts; source := 'position'; detail := 'position_preferred';
    RETURN NEXT; RETURN;
  END IF;

  eta_ts := p_agency_eta; source := 'agency'; detail := 'position_implausible';
  RETURN NEXT;
END;
$$;


-- ───────────────────────────────────────────────────────────────────────
-- CP4 fix: position-only ETA for a LIVE vehicle whose SIRI trip metadata
-- (OriginAimedDepartureTime / ExpectedArrivalTime) can't be trusted or
-- matched. The earlier "leftover-coverage orphan" path trusted SIRI's raw
-- ExpectedArrivalTime, so a bus physically 15 km from the stop (1.5 km into
-- a 17 km route) but tagged exp=13:44 showed as "3 min", duplicating the
-- real bus. Here we ignore SIRI's claimed times entirely and let the
-- vehicle's GPS decide:
--
--   1. Find the route's active trips today that serve the target stop.
--   2. Snap the GPS to each candidate shape; keep the best on-route match
--      (smallest perpendicular offset, within MAX_OFFROUTE_M) where the stop
--      is still AHEAD of the vehicle (s_veh < s_stop).
--   3. Interpolate the schedule time at s_veh and at the stop on that trip;
--      remaining_sched = sched_at_stop - sched_at_s_veh is the schedule's own
--      travel time for the distance the bus still has to cover.
--   4. eta = now + remaining_sched.   (Position-true; if the bus is far, the
--      remaining schedule time is large, so no false "arriving soon".)
--
-- Returns NULL when the GPS can't be placed on any serving trip's shape
-- (off-route / already past the stop on all candidates) -> caller drops the
-- orphan rather than inventing a time. No reliance on SIRI origin/exp.

DROP FUNCTION IF EXISTS rt_orphan_eta(text, double precision, double precision, text, timestamptz);

CREATE FUNCTION rt_orphan_eta(
  p_route_id    text,
  p_lat         double precision,
  p_lon         double precision,
  p_target_stop text,
  p_now         timestamptz DEFAULT now()
) RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
DECLARE
  MAX_OFFROUTE_M constant double precision := 100;
  v_today date := (p_now AT TIME ZONE 'Asia/Jerusalem')::date;
  v_dow   int  := EXTRACT(DOW FROM (p_now AT TIME ZONE 'Asia/Jerusalem'))::int;
  v_pt    geometry := ST_SetSRID(ST_MakePoint(p_lon, p_lat), 4326);
  r       record;
BEGIN
  -- Best on-route candidate trip for this vehicle right now.
  SELECT
    t.trip_id,
    sg.length_m * ST_LineLocatePoint(sg.geom_geom, v_pt) AS s_veh,
    ST_Distance(sg.geom_geog, v_pt::geography)            AS off_m,
    st_target.shape_dist_traveled                         AS s_stop,
    (SPLIT_PART(st_target.arrival_time,':',1)::int*3600
     + SPLIT_PART(st_target.arrival_time,':',2)::int*60
     + SPLIT_PART(st_target.arrival_time,':',3)::int)      AS arr_sec
  INTO r
  FROM trips t
  JOIN calendar c   ON c.service_id = t.service_id
  JOIN shape_geom sg ON sg.shape_id = t.shape_id
  JOIN stop_times st_target ON st_target.trip_id = t.trip_id
                           AND st_target.stop_id = p_target_stop
  WHERE t.route_id = p_route_id
    AND v_today BETWEEN c.start_date AND c.end_date
    AND CASE v_dow WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
                   WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday WHEN 5 THEN c.friday
                   WHEN 6 THEN c.saturday END = 1
    AND ST_Distance(sg.geom_geog, v_pt::geography) <= MAX_OFFROUTE_M
    AND sg.length_m * ST_LineLocatePoint(sg.geom_geom, v_pt)
        < st_target.shape_dist_traveled            -- stop still ahead
  ORDER BY ST_Distance(sg.geom_geog, v_pt::geography) ASC
  LIMIT 1;

  IF r.trip_id IS NULL THEN
    RETURN NULL;  -- can't place this vehicle on a serving trip -> drop orphan
  END IF;

  -- Schedule's own travel time from s_veh to the stop (interpolate sched at s_veh).
  DECLARE
    v_lo_s double precision; v_lo_sec double precision;
    v_hi_s double precision; v_hi_sec double precision;
    v_sched_at_veh double precision;
    v_remaining double precision;
  BEGIN
    SELECT st.shape_dist_traveled,
           SPLIT_PART(st.departure_time,':',1)::int*3600
             + SPLIT_PART(st.departure_time,':',2)::int*60
             + SPLIT_PART(st.departure_time,':',3)::int
      INTO v_lo_s, v_lo_sec
    FROM stop_times st
    WHERE st.trip_id = r.trip_id AND st.shape_dist_traveled <= r.s_veh
    ORDER BY st.shape_dist_traveled DESC LIMIT 1;

    SELECT st.shape_dist_traveled,
           SPLIT_PART(st.arrival_time,':',1)::int*3600
             + SPLIT_PART(st.arrival_time,':',2)::int*60
             + SPLIT_PART(st.arrival_time,':',3)::int
      INTO v_hi_s, v_hi_sec
    FROM stop_times st
    WHERE st.trip_id = r.trip_id AND st.shape_dist_traveled >= r.s_veh
    ORDER BY st.shape_dist_traveled ASC LIMIT 1;

    IF v_lo_s IS NULL THEN
      v_sched_at_veh := v_hi_sec;
    ELSIF v_hi_s IS NULL OR v_hi_s = v_lo_s THEN
      v_sched_at_veh := v_lo_sec;
    ELSE
      v_sched_at_veh := v_lo_sec + (r.s_veh - v_lo_s)/(v_hi_s - v_lo_s)*(v_hi_sec - v_lo_sec);
    END IF;

    v_remaining := r.arr_sec - v_sched_at_veh;        -- schedule travel time left
    IF v_remaining < 0 THEN v_remaining := 0; END IF;
    RETURN p_now + make_interval(secs => v_remaining);
  END;
END;
$$;
