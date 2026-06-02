-- Drop in reverse-dependency order so re-runs work cleanly
DROP TABLE IF EXISTS shapes CASCADE;
DROP TABLE IF EXISTS stop_times CASCADE;
DROP TABLE IF EXISTS trips CASCADE;
DROP TABLE IF EXISTS calendar CASCADE;
DROP TABLE IF EXISTS routes CASCADE;
DROP TABLE IF EXISTS stops CASCADE;
DROP TABLE IF EXISTS agency CASCADE;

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
  agency_id         text REFERENCES agency(agency_id),
  route_short_name  text,
  route_long_name   text,
  route_desc        text,
  route_type        smallint,
  route_color       text
);

CREATE TABLE stops (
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
  route_id              text REFERENCES routes(route_id),
  service_id            text REFERENCES calendar(service_id),
  trip_id               text PRIMARY KEY,
  trip_headsign         text,
  direction_id          smallint,
  shape_id              text,
  wheelchair_accessible smallint
);

CREATE TABLE stop_times (
  trip_id              text NOT NULL,
  arrival_time         text,        -- text because GTFS allows >24:00 for the 28h service day
  departure_time       text,
  stop_id              text NOT NULL,
  stop_sequence        integer NOT NULL,
  pickup_type          smallint,
  drop_off_type        smallint,
  shape_dist_traveled  double precision,
  PRIMARY KEY (trip_id, stop_sequence)
);

-- Raw shape points (shapes.txt). One row per (shape_id, point). The MoT
-- feed's shapes.txt carries NO shape_dist_traveled column, only lat/lon/
-- sequence, so the cumulative distance per shape is built in shapes_post.sql.
-- Used by the realtime ETA sidecar (CP1+): snap a live VehicleLocation onto
-- its trip's shape to get distance-along-route, comparable in METERS to
-- stop_times.shape_dist_traveled (verified: shape geographic length and
-- stop_times max agree to ~0.5%).
CREATE TABLE shapes (
  shape_id          text NOT NULL,
  shape_pt_lat      double precision NOT NULL,
  shape_pt_lon      double precision NOT NULL,
  shape_pt_sequence integer NOT NULL,
  PRIMARY KEY (shape_id, shape_pt_sequence)
);
