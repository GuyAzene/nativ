-- Bulk-load the TLV Busofash GTFS into the tlv schema.
--
-- Source files are docker-cp'd to /tmp/gtfs-tlv/ in the container by
-- tlv-refresh.sh (separate dir from the national /tmp/gtfs/ so the two
-- imports never step on each other).
--
-- Three files need special handling vs a plain positional COPY:
--   * calendar.txt   — YYYYMMDD date strings → DATE (raw temp + to_date)
--   * calendar_dates — YYYYMMDD date string  → DATE (raw temp + to_date)
--   * stop_times.txt — column order DIFFERS from the table AND carries
--                      an extra `location_id` column. COPY maps by
--                      POSITION (header names are ignored, the header
--                      row is merely skipped), so a naive COPY would
--                      scramble columns. Load through a raw temp table
--                      shaped exactly like the file, then INSERT-SELECT
--                      the columns we keep.
--   * trips.txt      — contains stray unquoted " inside trip_headsign
--                      (same MoT-style breakage the national import
--                      handles). QUOTE E'\b' disables CSV quoting so
--                      the bare " is treated as ordinary content.
--
-- agency / routes / stops files happen to match their table column
-- order exactly, so a direct COPY is safe for those.

SET datestyle = 'ISO, YMD';
\timing on

COPY tlv.agency FROM '/tmp/gtfs-tlv/agency.txt' WITH (FORMAT csv, HEADER true);
COPY tlv.routes FROM '/tmp/gtfs-tlv/routes.txt' WITH (FORMAT csv, HEADER true);
COPY tlv.stops  FROM '/tmp/gtfs-tlv/stops.txt'  WITH (FORMAT csv, HEADER true);

-- calendar: convert YYYYMMDD → date
CREATE TEMP TABLE tlv_calendar_raw (
  service_id text,
  sunday smallint, monday smallint, tuesday smallint, wednesday smallint,
  thursday smallint, friday smallint, saturday smallint,
  start_date text, end_date text
);
COPY tlv_calendar_raw FROM '/tmp/gtfs-tlv/calendar.txt' WITH (FORMAT csv, HEADER true);
INSERT INTO tlv.calendar
SELECT service_id, sunday, monday, tuesday, wednesday, thursday, friday, saturday,
       to_date(start_date, 'YYYYMMDD'), to_date(end_date, 'YYYYMMDD')
FROM tlv_calendar_raw;

-- calendar_dates: convert YYYYMMDD → date
CREATE TEMP TABLE tlv_calendar_dates_raw (
  service_id text,
  date text,
  exception_type smallint
);
COPY tlv_calendar_dates_raw FROM '/tmp/gtfs-tlv/calendar_dates.txt' WITH (FORMAT csv, HEADER true);
INSERT INTO tlv.calendar_dates
SELECT service_id, to_date(date, 'YYYYMMDD'), exception_type
FROM tlv_calendar_dates_raw;

-- trips: disable quoting so stray " in trip_headsign doesn't swallow rows
COPY tlv.trips FROM '/tmp/gtfs-tlv/trips.txt' WITH (FORMAT csv, HEADER true, QUOTE E'\b');

-- stop_times: file column order differs + extra location_id. Load raw
-- (exact file shape) then project the columns the table keeps.
CREATE TEMP TABLE tlv_stop_times_raw (
  trip_id text,
  stop_sequence integer,
  stop_id text,
  arrival_time text,
  departure_time text,
  pickup_type smallint,
  drop_off_type smallint,
  shape_dist_traveled double precision,
  location_id text
);
COPY tlv_stop_times_raw FROM '/tmp/gtfs-tlv/stop_times.txt' WITH (FORMAT csv, HEADER true);
INSERT INTO tlv.stop_times
  (trip_id, arrival_time, departure_time, stop_id, stop_sequence,
   pickup_type, drop_off_type, shape_dist_traveled)
SELECT trip_id, arrival_time, departure_time, stop_id, stop_sequence,
       pickup_type, drop_off_type, shape_dist_traveled
FROM tlv_stop_times_raw;
