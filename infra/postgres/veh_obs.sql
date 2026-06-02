-- Raw vehicle-position archive (Stage 2 foundation for congestion-aware ETA).
--
-- The SIRI bridge writes one row per live vehicle per snapshot poll (~30s).
-- This is the training data for per-segment historical travel times
-- (seg_tt), built by a nightly batch that snaps these raw positions to the
-- GTFS shapes and attributes motion to stop-to-stop segments. We store RAW
-- lat/lon (not snapped) at ingest because:
--   * snapping ~7k vehicles to PostGIS every 30s would be far too heavy;
--   * raw points re-snap fine offline against that day's shapes;
--   * raw is future-proof if the segmentation scheme changes.
--
-- VOLUME / DISK: ~7k vehicles x ~2 polls/min x ~19 active h ≈ 16M rows/day,
-- ~1.5 GB/day with indexes. The box has limited disk, so raw is RETENTION-
-- BOUNDED: partitioned BY DAY, and a nightly job drops partitions older than
-- RAW_RETENTION_DAYS after they've been rolled up into seg_tt. The model
-- table stays tiny; only the raw firehose is bounded.
--
-- Idempotent: creates parent + a rolling set of daily partitions if missing.

CREATE TABLE IF NOT EXISTS veh_obs (
  ts            timestamptz       NOT NULL,   -- SIRI RecordedAtTime (vehicle clock)
  vehicle_ref   text              NOT NULL,   -- SIRI VehicleRef (physical vehicle)
  line_ref      text,                         -- == GTFS route_id
  dated_ref     text,                         -- DatedVehicleJourneyRef ("0" => unscheduled)
  origin_dep    text,                         -- OriginAimedDepartureTime "HH:MM"
  lat           double precision  NOT NULL,
  lon           double precision  NOT NULL,
  bearing       smallint,
  velocity_kmh  smallint,                     -- MoT reports km/h
  PRIMARY KEY (ts, vehicle_ref)
) PARTITION BY RANGE (ts);

-- Helper: ensure the daily partition for a given date exists. Called from the
-- nightly maintenance job (and defensively at ingest start). Postgres has no
-- native "auto-create partition", so we create today + tomorrow ahead of time.
CREATE OR REPLACE FUNCTION veh_obs_ensure_partition(p_day date)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  part text := 'veh_obs_' || to_char(p_day, 'YYYYMMDD');
BEGIN
  IF to_regclass(part) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE %I PARTITION OF veh_obs FOR VALUES FROM (%L) TO (%L)',
      part, p_day::timestamptz, (p_day + 1)::timestamptz);
    -- per-partition index for the nightly snap/attribution batch
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON %I (line_ref, vehicle_ref, ts)',
      part || '_line_veh_ts', part);
  END IF;
END;
$$;

-- Drop partitions older than the retention window (called nightly AFTER rollup).
CREATE OR REPLACE FUNCTION veh_obs_drop_old(p_keep_days int)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  cutoff date := (now() AT TIME ZONE 'Asia/Jerusalem')::date - p_keep_days;
  r record;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'veh_obs'
      AND c.relname ~ '^veh_obs_\d{8}$'
      AND to_date(right(c.relname, 8), 'YYYYMMDD') < cutoff
  LOOP
    EXECUTE format('DROP TABLE IF EXISTS %I', r.relname);
    RAISE NOTICE 'dropped old partition %', r.relname;
  END LOOP;
END;
$$;

-- Seed today + tomorrow so ingest never hits a missing partition at midnight.
SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date);
SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date + 1);
