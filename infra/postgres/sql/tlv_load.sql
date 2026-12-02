-- Tel Aviv weekend (Shabbat) bus feed, stage 1: load it into its own `tlv`
-- schema, untouched, so its ids can't collide with the national feed while
-- we look at them.
--
-- Publisher: the Tel Aviv municipality (operated by Ryde since late 2026; it
-- was HopOn before). Fri/Sat and holidays only, ~36 routes, ~900 trips.
-- Columns below match the feed as published on 2026-12-02. gtfs_load() warns
-- if that changes.

DROP SCHEMA IF EXISTS tlv CASCADE;
CREATE SCHEMA tlv;

CREATE TABLE tlv.agency (
  agency_id text PRIMARY KEY, agency_name text, agency_url text, agency_timezone text,
  agency_lang text, agency_phone text, agency_fare_url text
);
CREATE TABLE tlv.routes (
  route_id text PRIMARY KEY, agency_id text, route_short_name text,
  route_long_name text, route_type smallint, route_color text
);
CREATE TABLE tlv.stops (
  stop_id text PRIMARY KEY, stop_code text, stop_name text, stop_desc text,
  stop_lat double precision, stop_lon double precision, zone_id text,
  location_type smallint, parent_station text
);
CREATE TABLE tlv.calendar (
  service_id text PRIMARY KEY,
  sunday smallint, monday smallint, tuesday smallint, wednesday smallint,
  thursday smallint, friday smallint, saturday smallint,
  start_date date, end_date date
);
CREATE TABLE tlv.calendar_dates (service_id text, date date, exception_type smallint);
CREATE TABLE tlv.trips (
  route_id text, service_id text, trip_id text PRIMARY KEY, trip_headsign text,
  direction_id smallint, shape_id text, wheelchair_accessible smallint
);
CREATE TABLE tlv.stop_times (
  trip_id text, arrival_time text, departure_time text, stop_id text,
  stop_sequence integer, pickup_type smallint, drop_off_type smallint,
  shape_dist_traveled double precision
);
CREATE TABLE tlv.shapes (
  shape_id text, shape_pt_lat double precision, shape_pt_lon double precision,
  shape_pt_sequence integer
);

SELECT 'tlv.agency'         AS file, gtfs_load('tlv.agency',         '/tmp/gtfs/tlv/agency.txt')         AS rows;
SELECT 'tlv.routes'         AS file, gtfs_load('tlv.routes',         '/tmp/gtfs/tlv/routes.txt')         AS rows;
SELECT 'tlv.stops'          AS file, gtfs_load('tlv.stops',          '/tmp/gtfs/tlv/stops.txt')          AS rows;
SELECT 'tlv.calendar'       AS file, gtfs_load('tlv.calendar',       '/tmp/gtfs/tlv/calendar.txt')       AS rows;
SELECT 'tlv.calendar_dates' AS file, gtfs_load('tlv.calendar_dates', '/tmp/gtfs/tlv/calendar_dates.txt') AS rows;
SELECT 'tlv.trips'          AS file, gtfs_load('tlv.trips',          '/tmp/gtfs/tlv/trips.txt', no_quotes => true) AS rows;
SELECT 'tlv.stop_times'     AS file, gtfs_load('tlv.stop_times',     '/tmp/gtfs/tlv/stop_times.txt')     AS rows;
SELECT 'tlv.shapes'         AS file, gtfs_load('tlv.shapes',         '/tmp/gtfs/tlv/shapes.txt')         AS rows;

-- The national tables have no calendar_dates, so exceptions would be ignored.
-- Say so if the TLV feed ever starts using them.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM tlv.calendar_dates) THEN
    RAISE WARNING 'TLV feed has % calendar_dates exceptions; they are ignored (no calendar_dates support yet)',
      (SELECT count(*) FROM tlv.calendar_dates);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tlv.calendar WHERE end_date >= (now() AT TIME ZONE 'Asia/Jerusalem')::date) THEN
    RAISE WARNING 'TLV feed calendar has expired (latest end_date %); weekend lines will not run',
      (SELECT max(end_date) FROM tlv.calendar);
  END IF;
END $$;
