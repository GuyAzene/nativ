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

CREATE FUNCTION rt_position_eta(
  p_route_id    text,
  p_origin_dep  text,               -- trip origin departure "HH:MM" (SIRI join key)
  p_lat         double precision,
  p_lon         double precision,
  p_target_stop text,               -- monitored stop_id
  p_now         timestamptz DEFAULT now()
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

  -- Snap vehicle to the shape.
  v_pt := ST_SetSRID(ST_MakePoint(p_lon, p_lat), 4326);
  SELECT sg.length_m,
         ST_LineLocatePoint(sg.geom_geom, v_pt),
         ST_Distance(sg.geom_geog, v_pt::geography)
    INTO v_len, v_frac, v_off
  FROM shape_geom sg WHERE sg.shape_id = v_shape;

  v_s_veh := v_frac * v_len;

  IF v_off > MAX_OFFROUTE_M THEN
    trip_id:=v_trip; s_veh:=v_s_veh; off_route_m:=v_off; s_stop:=v_s_stop;
    sched_arr_sec:=v_arr_sec; reason:='off_route'; RETURN NEXT; RETURN;
  END IF;

  IF v_s_veh >= v_s_stop THEN
    trip_id:=v_trip; s_veh:=v_s_veh; off_route_m:=v_off; s_stop:=v_s_stop;
    sched_arr_sec:=v_arr_sec; reason:='passed'; RETURN NEXT; RETURN;
  END IF;

  -- Interpolate the scheduled time at s_veh from the bracketing stops
  -- (by shape_dist_traveled). lower = last stop at/before s_veh.
  SELECT st.shape_dist_traveled,
         SPLIT_PART(st.departure_time,':',1)::int*3600
           + SPLIT_PART(st.departure_time,':',2)::int*60
           + SPLIT_PART(st.departure_time,':',3)::int
    INTO v_lo_s, v_lo_sec
  FROM stop_times st
  WHERE st.trip_id = v_trip AND st.shape_dist_traveled <= v_s_veh
  ORDER BY st.shape_dist_traveled DESC LIMIT 1;

  SELECT st.shape_dist_traveled,
         SPLIT_PART(st.arrival_time,':',1)::int*3600
           + SPLIT_PART(st.arrival_time,':',2)::int*60
           + SPLIT_PART(st.arrival_time,':',3)::int
    INTO v_hi_s, v_hi_sec
  FROM stop_times st
  WHERE st.trip_id = v_trip AND st.shape_dist_traveled >= v_s_veh
  ORDER BY st.shape_dist_traveled ASC LIMIT 1;

  -- Origin scheduled departure (first stop) for the layover guard.
  SELECT MIN(SPLIT_PART(st.departure_time,':',1)::int*3600
             + SPLIT_PART(st.departure_time,':',2)::int*60
             + SPLIT_PART(st.departure_time,':',3)::int)
    INTO v_origin_sec
  FROM stop_times st WHERE st.trip_id = v_trip;

  IF v_lo_s IS NULL THEN
    -- s_veh is before the first stop's distance: vehicle at/approaching origin.
    v_sched := v_origin_sec;
  ELSIF v_hi_s IS NULL OR v_hi_s = v_lo_s THEN
    v_sched := v_lo_sec;
  ELSE
    v_sched := v_lo_sec + (v_s_veh - v_lo_s) / (v_hi_s - v_lo_s) * (v_hi_sec - v_lo_sec);
  END IF;

  v_dev := v_now_sec - v_sched;

  -- Pre-departure layover: bus sitting at/near origin before it is due to
  -- leave -> trust the schedule, never predict an early arrival.
  IF v_s_veh <= COALESCE(v_lo_s, 0) + 50 AND v_now_sec < v_origin_sec THEN
    v_dev := 0; v_reason := 'layover';
  END IF;

  -- Clamp so a bad snap can't produce a wild ETA.
  v_dev := GREATEST(DEV_MIN, LEAST(DEV_MAX, v_dev));

  trip_id       := v_trip;
  s_veh         := v_s_veh;
  off_route_m   := v_off;
  s_stop        := v_s_stop;
  sched_arr_sec := v_arr_sec;
  sched_at_sveh := v_sched;
  deviation_sec := v_dev;
  -- Rebuild a timestamptz from today's Jerusalem midnight + (arr + dev) seconds.
  eta_ts := ((v_today::timestamp AT TIME ZONE 'Asia/Jerusalem')
             + make_interval(secs => v_arr_sec + v_dev));
  reason := v_reason;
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

CREATE FUNCTION rt_board_eta(
  p_route_id    text,
  p_origin_dep  text,
  p_lat         double precision,
  p_lon         double precision,
  p_target_stop text,
  p_route_type  int,
  p_agency_eta  timestamptz,        -- SIRI ExpectedArrivalTime (may be NULL)
  p_now         timestamptz DEFAULT now()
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
  FROM rt_position_eta(p_route_id, p_origin_dep, p_lat, p_lon, p_target_stop, p_now);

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

  -- Plausibility-gate the agency ETA against physical position.
  v_agency_secs := EXTRACT(EPOCH FROM (p_agency_eta - p_now));
  IF v_agency_secs > 5 THEN
    v_implied_v := (r.s_stop - r.s_veh) / v_agency_secs;   -- m/s the agency implies
  ELSE
    v_implied_v := NULL;  -- agency says ~now/past; judge by distance below
  END IF;

  IF v_implied_v IS NOT NULL AND v_implied_v > MAX_SPEED_MS THEN
    eta_ts := r.eta_ts; source := 'position'; detail := 'agency_too_fast'; RETURN NEXT; RETURN;
  END IF;
  -- Agency says arriving (<=60s) but bus is still far (>400m) => stale.
  IF v_agency_secs <= 60 AND (r.s_stop - r.s_veh) > 400 THEN
    eta_ts := r.eta_ts; source := 'position'; detail := 'agency_says_now_but_far'; RETURN NEXT; RETURN;
  END IF;
  -- Material disagreement => trust position over the (likely stale) agency ETA.
  IF ABS(EXTRACT(EPOCH FROM (p_agency_eta - r.eta_ts))) > DISAGREE_SEC THEN
    eta_ts := r.eta_ts; source := 'position'; detail := 'disagreement'; RETURN NEXT; RETURN;
  END IF;

  -- They agree: keep the operator's ETA.
  eta_ts := p_agency_eta; source := 'agency'; detail := 'agrees';
  RETURN NEXT;
END;
$$;
