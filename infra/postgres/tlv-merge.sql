-- Merge the TLV Busofash feed (tlv schema) INTO the national public
-- tables so it routes and enriches exactly like the national feed.
-- The two feeds share physical stations, so TLV stop references are
-- reconciled onto national stop_ids rather than duplicated.
--
-- Runs AFTER the national import (public is freshly reloaded each
-- national refresh) and AFTER tlv-import.sql (tlv schema populated).
-- Idempotent: ON CONFLICT DO NOTHING guards re-runs; the stop_map is
-- recomputed from scratch every time.
--
-- Reconciliation key: stop_code (the MoT national station number),
-- NOT stop_id. Verified empirically:
--   * stop_id is unreliable: 57 TLV stop_ids collide with a national
--     stop_id at a DIFFERENT physical location (>50 m apart).
--   * stop_code matches a national stop for ~990 of 1027 TLV stops.
--   * national stop_code is not unique (one code maps to up to 40
--     poles), so we disambiguate by nearest geometry within 100 m.
--   * 37 TLV stops have no national counterpart and are added new.
--
-- No route_id / service_id / agency_id collisions exist between the
-- feeds (verified: 0 each), so those append directly. TLV trip_ids are
-- UUIDs, also collision-free.

\timing on

-- ── 0. Idempotent cleanup ───────────────────────────────────────────
-- Remove any prior TLV contribution to public before re-merging. In
-- the normal chain this is a no-op (public was just reloaded national-
-- only by schema.sql), but it makes a manual double-run safe instead
-- of accumulating duplicate stops. Routes/agency/calendar/trips are
-- removed by TLV id-set (verified zero-collision with national, so
-- these ids are TLV-only); stop_times by TLV trip_id; added stops by
-- the zone_id sentinel set in step 2 (joint stops are national rows
-- and must NOT be deleted).
DELETE FROM public.stop_times WHERE trip_id IN (SELECT trip_id FROM tlv.trips);
DELETE FROM public.trips      WHERE trip_id IN (SELECT trip_id FROM tlv.trips);
DELETE FROM public.routes     WHERE route_id IN (SELECT route_id FROM tlv.routes);
DELETE FROM public.calendar   WHERE service_id IN (SELECT service_id FROM tlv.calendar);
DELETE FROM public.agency     WHERE agency_id IN (SELECT agency_id FROM tlv.agency);
DELETE FROM public.stops      WHERE zone_id = '__tlv_added__';

-- ── 1. Build the stop reconciliation map ────────────────────────────
DROP TABLE IF EXISTS tlv.stop_map;
CREATE TABLE tlv.stop_map (
  tlv_stop_id text PRIMARY KEY,
  pub_stop_id text NOT NULL,   -- canonical id used in public.*
  is_new      boolean NOT NULL -- true => a stop we add to public
);

-- 1a. Joint stops: same stop_code, nearest national pole within 100 m.
INSERT INTO tlv.stop_map (tlv_stop_id, pub_stop_id, is_new)
SELECT tlv_stop_id, nat_stop_id, false
FROM (
  SELECT t.stop_id AS tlv_stop_id,
         n.stop_id AS nat_stop_id,
         row_number() OVER (
           PARTITION BY t.stop_id ORDER BY ST_Distance(t.geom, n.geom)
         ) AS rn
  FROM tlv.stops t
  JOIN public.stops n ON n.stop_code = t.stop_code
  WHERE t.geom IS NOT NULL AND n.geom IS NOT NULL
    AND ST_DWithin(t.geom, n.geom, 100)
) ranked
WHERE rn = 1;

-- 1b. New stops: no in-range code match. Reuse the TLV stop_id when it
-- is free in public; otherwise mint a 'tlv:'-prefixed id so it can't
-- shadow a national stop (the 57-collision case).
INSERT INTO tlv.stop_map (tlv_stop_id, pub_stop_id, is_new)
SELECT t.stop_id,
       CASE WHEN EXISTS (SELECT 1 FROM public.stops p WHERE p.stop_id = t.stop_id)
            THEN 'tlv:' || t.stop_id
            ELSE t.stop_id
       END,
       true
FROM tlv.stops t
WHERE NOT EXISTS (SELECT 1 FROM tlv.stop_map m WHERE m.tlv_stop_id = t.stop_id);

-- ── 2. Add the genuinely-new stops to public ────────────────────────
INSERT INTO public.stops
  (stop_id, stop_code, stop_name, stop_desc, stop_lat, stop_lon,
   location_type, parent_station, zone_id, geom)
SELECT m.pub_stop_id, t.stop_code, t.stop_name, t.stop_desc,
       t.stop_lat, t.stop_lon, t.location_type,
       NULL,                       -- drop TLV parent refs; national grouping uses COALESCE(parent_station, stop_id)
       '__tlv_added__',            -- sentinel: marks TLV-added stops for idempotent cleanup (TLV stops carry no real zone_id)
       t.geom
FROM tlv.stops t
JOIN tlv.stop_map m ON m.tlv_stop_id = t.stop_id
WHERE m.is_new
ON CONFLICT (stop_id) DO NOTHING;

-- ── 3. Append agency / routes / calendar / trips (no id collisions) ──
INSERT INTO public.agency
SELECT agency_id, agency_name, agency_url, agency_timezone,
       agency_lang, agency_phone, agency_fare_url
FROM tlv.agency
ON CONFLICT (agency_id) DO NOTHING;

INSERT INTO public.routes
SELECT route_id, agency_id, route_short_name, route_long_name,
       route_desc, route_type, route_color
FROM tlv.routes
ON CONFLICT (route_id) DO NOTHING;

INSERT INTO public.calendar
SELECT service_id, sunday, monday, tuesday, wednesday, thursday,
       friday, saturday, start_date, end_date
FROM tlv.calendar
ON CONFLICT (service_id) DO NOTHING;

INSERT INTO public.trips
SELECT route_id, service_id, trip_id, trip_headsign,
       direction_id, shape_id, wheelchair_accessible
FROM tlv.trips
ON CONFLICT (trip_id) DO NOTHING;

-- ── 4. Append stop_times with stop_id remapped to canonical ─────────
INSERT INTO public.stop_times
  (trip_id, arrival_time, departure_time, stop_id, stop_sequence,
   pickup_type, drop_off_type, shape_dist_traveled)
SELECT st.trip_id, st.arrival_time, st.departure_time,
       m.pub_stop_id, st.stop_sequence,
       st.pickup_type, st.drop_off_type, st.shape_dist_traveled
FROM tlv.stop_times st
JOIN tlv.stop_map m ON m.tlv_stop_id = st.stop_id
ON CONFLICT (trip_id, stop_sequence) DO NOTHING;

-- ── 5. Re-analyze the touched tables ────────────────────────────────
ANALYZE public.stops;
ANALYZE public.routes;
ANALYZE public.trips;
ANALYZE public.stop_times;

-- ── 6. Report ───────────────────────────────────────────────────────
\echo 'stop_map: joint vs new'
SELECT is_new, count(*) FROM tlv.stop_map GROUP BY is_new ORDER BY is_new;
