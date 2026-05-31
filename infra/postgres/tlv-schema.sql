-- Tel Aviv weekend ("Busofash") Shabbat-service GTFS feed.
--
-- Isolated in its own `tlv` schema so its GTFS IDs (numeric stop_id /
-- route_id / agency_id / service_id) never collide with the national
-- MoT feed in `public`. GTFS guarantees ID uniqueness only WITHIN a
-- single feed, and both publishers hand out numeric IDs in overlapping
-- ranges for entirely different physical entities — merging into the
-- national tables would silently shadow real stops/routes. (TLV
-- trip_ids are UUIDs, so those alone are collision-proof, but the rest
-- are not.) Keeping a separate schema lets us reuse the EXACT same
-- table shapes as the national feed while staying physically separate.
--
-- End-goal note: the rider-facing result list must eventually blend
-- both feeds (e.g. a Saturday-evening search shows the last Busofash
-- departures alongside the first national-feed departures). That
-- blending happens at the ROUTING layer (MOTIS multi-dataset) and the
-- API enrichment layer, NOT by merging storage. This schema is
-- deliberately a clean, separate source the routing/RT work can layer
-- on without a prefix scheme.
--
-- Idempotent: DROP SCHEMA CASCADE wipes everything so re-runs are safe,
-- mirroring schema.sql's DROP-and-recreate stance for the national feed.

DROP SCHEMA IF EXISTS tlv CASCADE;
CREATE SCHEMA tlv;

CREATE TABLE tlv.agency (
  agency_id        text PRIMARY KEY,
  agency_name      text NOT NULL,
  agency_url       text,
  agency_timezone  text,
  agency_lang      text,
  agency_phone     text,
  agency_fare_url  text
);

CREATE TABLE tlv.routes (
  route_id          text PRIMARY KEY,
  agency_id         text REFERENCES tlv.agency(agency_id),
  route_short_name  text,
  route_long_name   text,
  route_desc        text,
  route_type        smallint,
  route_color       text
);

CREATE TABLE tlv.stops (
  stop_id         text PRIMARY KEY,
  stop_code       text,
  stop_name       text,
  stop_desc       text,
  stop_lat        double precision,
  stop_lon        double precision,
  location_type   smallint,
  parent_station  text,
  zone_id         text
);

CREATE TABLE tlv.calendar (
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

-- calendar_dates exists in the TLV feed (the national MoT feed does
-- NOT publish it). It is load-bearing for this service: Busofash runs
-- on holidays as date-specific exceptions on top of the weekly
-- friday/saturday calendar pattern. No FK to tlv.calendar — GTFS
-- allows a service_id to appear only in calendar_dates, and the feed
-- does carry exception rows whose service_id may not be in calendar.
CREATE TABLE tlv.calendar_dates (
  service_id      text NOT NULL,
  date            date NOT NULL,
  exception_type  smallint NOT NULL,
  PRIMARY KEY (service_id, date)
);

CREATE TABLE tlv.trips (
  route_id              text REFERENCES tlv.routes(route_id),
  service_id            text REFERENCES tlv.calendar(service_id),
  trip_id               text PRIMARY KEY,
  trip_headsign         text,
  direction_id          smallint,
  shape_id              text,
  wheelchair_accessible smallint
);

CREATE TABLE tlv.stop_times (
  trip_id              text NOT NULL,
  arrival_time         text,        -- text: GTFS allows >24:00 for the rolling service day
  departure_time       text,
  stop_id              text NOT NULL,
  stop_sequence        integer NOT NULL,
  pickup_type          smallint,
  drop_off_type        smallint,
  shape_dist_traveled  double precision,
  PRIMARY KEY (trip_id, stop_sequence)
);
