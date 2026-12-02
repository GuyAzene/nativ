-- Israel day-type + time-of-day bucket for the observed travel-time model.
--
-- The seg_runtime rollup and the additive ETA both need to label an instant
-- with (day_type, bucket) so a Tuesday-08:30 observation only informs a
-- Tuesday-08:30 prediction. Two pieces:
--
--   eta_day_type(ts)  -> 'weekday' | 'friday' | 'shabbat'
--   eta_bucket(ts)    -> smallint 0..95  (15-minute bucket of local wall time)
--
-- DAY-TYPE — Israel-specific (a classic porting bug elsewhere):
--   * Sunday..Thursday = the weekday block. SUNDAY IS A WEEKDAY HERE.
--   * Friday / erev-chag = 'friday' (short service day).
--   * Saturday / chag  = 'shabbat' (most service suspended; partial evening).
-- Holidays move on the Gregorian calendar (lunar Hebrew dates), so they can't
-- be derived from day-of-week. We keep an `il_holidays` table that a small
-- @hebcal/core script populates ahead of time; the function LEFT JOINs it and
-- overrides the DOW label. With the table empty the function still works
-- (pure DOW) — holiday tagging is an additive refinement, not a dependency.
--
-- BUCKET — 15-minute wall-clock bins in Asia/Jerusalem (research's finest in
-- common use). The rollup widens effectively by borrowing neighbouring bins
-- when a bin is sparse; the bin granularity here stays fixed at 15 min.
-- Wall-clock (not GTFS 28h service-day) is correct for congestion: 01:00
-- traffic is 01:00 traffic regardless of which service day owns the trip.
--
-- Idempotent. STABLE (named-timezone conversion + table lookup, not IMMUTABLE).

CREATE TABLE IF NOT EXISTS il_holidays (
  d    date PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('chag', 'erev_chag'))  -- chag~shabbat, erev~friday
);

CREATE OR REPLACE FUNCTION eta_day_type(p_ts timestamptz)
RETURNS text LANGUAGE sql STABLE AS $$
  WITH loc AS (SELECT (p_ts AT TIME ZONE 'Asia/Jerusalem')::date AS d,
                      EXTRACT(DOW FROM (p_ts AT TIME ZONE 'Asia/Jerusalem'))::int AS dow)
  SELECT COALESCE(
    (SELECT CASE h.kind WHEN 'chag' THEN 'shabbat' WHEN 'erev_chag' THEN 'friday' END
       FROM il_holidays h, loc WHERE h.d = loc.d),
    (SELECT CASE WHEN dow = 6 THEN 'shabbat'
                 WHEN dow = 5 THEN 'friday'
                 ELSE 'weekday' END FROM loc)
  );
$$;

CREATE OR REPLACE FUNCTION eta_bucket(p_ts timestamptz)
RETURNS smallint LANGUAGE sql STABLE AS $$
  SELECT (FLOOR(EXTRACT(EPOCH FROM (p_ts AT TIME ZONE 'Asia/Jerusalem')::time) / 900))::smallint;
$$;
