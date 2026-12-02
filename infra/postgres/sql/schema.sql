-- The GTFS tables, recreated empty on every feed load.
--
-- Columns match what the Ministry of Transport feed ships (checked against the
-- 2026-12-01 feed). Files we don't load: fare_attributes, fare_rules,
-- translations (no consumer yet). gtfs_load() warns if the feed adds, drops or
-- renames a column, so this file and the feed can't drift apart silently.
--
-- DROP ... CASCADE also drops everything derived from these tables (headway,
-- bundle matviews); the load script rebuilds them right after.
--
-- Foreign keys only on real relationships (trips -> routes, trips -> calendar).
-- stop_times -> trips is deliberately left out: it slows the 12M-row load and
-- buys nothing at this scale.

DROP TABLE IF EXISTS stop_aliases, shapes, stop_times, trips, calendar, routes, stops, agency CASCADE;

CREATE TABLE agency (
  agency_id        text PRIMARY KEY,
  agency_name      text NOT NULL,
  agency_url       text,
  agency_timezone  text,
  agency_lang      text,
  agency_phone     text,
  agency_fare_url  text
);

CREATE TABLE routes (
  route_id          text PRIMARY KEY,
  agency_id         text REFERENCES agency (agency_id),
  route_short_name  text,
  route_long_name   text,
  route_desc        text,
  route_type        smallint,   -- 0 light rail, 2 rail, 3 bus, 5 cable car, 8 sherut, 715 on-demand bus
  route_color       text
);

-- Since late 2026 the feed ships real stations: location_type = 1 rows that
-- are the parent_station of their platforms (central bus stations, train
-- stations). Street stops have no parent in the feed; stop_clusters.sql
-- groups those into synthetic SYN_ parents.
CREATE TABLE stops (
  stop_id         text PRIMARY KEY,
  stop_code       text,          -- the national stop number riders see on the pole
  stop_name       text,
  stop_desc       text,
  stop_lat        double precision,
  stop_lon        double precision,
  location_type   smallint,
  parent_station  text,
  zone_id         text
);

CREATE TABLE calendar (
  service_id  text PRIMARY KEY,
  sunday      smallint NOT NULL,
  monday      smallint NOT NULL,
  tuesday     smallint NOT NULL,
  wednesday   smallint NOT NULL,
  thursday    smallint NOT NULL,
  friday      smallint NOT NULL,
  saturday    smallint NOT NULL,
  start_date  date NOT NULL,
  end_date    date NOT NULL
);

CREATE TABLE trips (
  route_id              text REFERENCES routes (route_id),
  service_id            text REFERENCES calendar (service_id),
  trip_id               text PRIMARY KEY,
  trip_headsign         text,
  direction_id          smallint,
  shape_id              text,
  wheelchair_accessible smallint
);

CREATE TABLE stop_times (
  trip_id              text NOT NULL,
  arrival_time         text,   -- text: GTFS allows 25:30:00 on the late service day
  departure_time       text,
  stop_id              text NOT NULL,
  stop_sequence        integer NOT NULL,
  pickup_type          smallint,
  drop_off_type        smallint,
  shape_dist_traveled  double precision,   -- metres along the trip's shape
  PRIMARY KEY (trip_id, stop_sequence)
);

-- Route geometry points. No shape_dist_traveled in this feed; shapes.sql
-- builds one LineString per shape from these.
CREATE TABLE shapes (
  shape_id          text NOT NULL,
  shape_pt_lat      double precision NOT NULL,
  shape_pt_lon      double precision NOT NULL,
  shape_pt_sequence integer NOT NULL,
  PRIMARY KEY (shape_id, shape_pt_sequence)
);

-- Stop ids from the Tel Aviv weekend feed, mapped to ours ("tlv:<id>" ->
-- stop_id). Filled by tlv_merge.sql; exists (empty) even when that feed is
-- missing, so the API's lookups never hit a missing table.
CREATE TABLE stop_aliases (
  alias   text PRIMARY KEY,
  stop_id text NOT NULL
);
