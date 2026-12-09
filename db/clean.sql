-- The clean layer: MoT's current timetable the way the router and the API
-- read it.
--
-- Built from raw.* (israel-public-transportation.zip as shipped) by
-- db/build-clean.sh, as one transaction: if anything fails, the previous
-- clean layer stays.
--
-- How it works. The rules are listed once, in the table clean.rules below,
-- each with a name that says what it checks. Each comes from the GTFS
-- standard or from MoT's document "GTFS - Developer Information V4" (page
-- given) where it describes what both of MoT's feeds share. Each rule does
-- one of three things:
--   drop    a row Nativ can't trust (and whatever depends on it)
--   fix     a value that has exactly one right answer
--   report  something worth knowing that needs no change
-- The same rules run on every feed. Each build writes how many rows every
-- rule touched into clean.rules, and check-clean.sql prints it.
-- If the rules drop more than 1% of the runs, the build stops: the feed is
-- probably broken, and the previous clean layer is kept.

set client_min_messages = warning;
set work_mem = '1GB';
set maintenance_work_mem = '1GB';

-- "25:30:00" -> 91800 seconds.
create function pg_temp.seconds(t text) returns int language sql immutable as $$
  select split_part(t, ':', 1)::int * 3600 + split_part(t, ':', 2)::int * 60 + split_part(t, ':', 3)::int
$$;

-- Rule names_tidy, applied to every name: one space between words, none at
-- the ends, and a Hebrew abbreviation written with a quote mark (בי"ח) even
-- where MoT typed two apostrophes (בי''ח). An empty name becomes NULL.
create function pg_temp.tidy(t text) returns text language sql immutable as $$
  select nullif(btrim(regexp_replace(replace(t, '''''', '"'), '\s+', ' ', 'g')), '')
$$;

-- An id Nativ can store: a whole number of 1 to 9 digits, so it fits an int.
create function pg_temp.is_id(t text) returns boolean language sql immutable as $$
  select coalesce(t ~ '^[0-9]{1,9}$', false)
$$;

begin;

drop schema if exists clean cascade;
create schema clean;

-- ---------------------------------------------------------------------------
-- The rulebook
-- ---------------------------------------------------------------------------

create table clean.rules (
  ord    int generated always as identity,
  name   text primary key,      -- says what the rule checks
  rule   text not null,         -- what must hold
  source text not null,         -- where the rule comes from
  action text not null,         -- what happens when it doesn't hold
  unit   text not null,         -- what the count below counts
  count  bigint not null default 0  -- filled in by this build
);

insert into clean.rules (name, rule, source, action, unit) values
  ('names_tidy',
   'A name has one space between words and none at the ends, and Hebrew abbreviations use a quote mark (בי"ח), not two apostrophes (בי''''ח)',
   'Names are shown to riders as is. The feed writes the abbreviation mark both ways, even within one name type', 'fix', 'names'),
  ('operator_complete', 'An operator has a unique numeric agency_id and a name',
   'GTFS; MoT doc p4', 'drop the operator', 'operators'),
  ('stop_complete', 'A stop has a unique numeric stop_id, a numeric stop_code and a name',
   'GTFS; MoT doc p15', 'drop the stop', 'stops'),
  ('stop_in_israel', 'A stop''s coordinates are inside Israel (lat 29.3 to 33.5, lon 34.2 to 35.95)',
   'MoT doc p16: WGS 84', 'drop the stop', 'stops'),
  ('stop_type_known', 'A stop''s location_type is empty or 0 (a stop or platform) or 1 (a station)',
   'MoT doc p16', 'drop the stop', 'stops'),
  ('parent_is_station', 'A platform''s parent_station is a station',
   'GTFS; MoT doc p16', 'keep the stop, forget the parent', 'stops'),
  ('route_complete',
   'A route has a unique numeric route_id, a known operator, and a mode this feed uses: 0 light rail, 2 train, 3 bus, 5 cable car or Carmelit, 8 shared taxi, 715 bus on demand',
   'GTFS route types, as MoT uses them in this feed', 'drop the route', 'routes'),
  ('route_has_catalog_code',
   'Every route except trains has its catalog code (מק"ט, 5 digits), direction (1, 2 or 3) and alternative in route_desc, written 11952-1-#',
   'MoT doc p6: the catalog code is what makes a line unique', 'report; the route keeps no catalog code', 'routes'),
  ('service_valid',
   'A service has a numeric id, a start and an end date (YYYYMMDD, start not after end) and seven weekday flags of 0 or 1',
   'GTFS calendar.txt', 'drop the service', 'services'),
  ('service_runs', 'A service runs on at least one day',
   'GTFS', 'report', 'services'),
  ('run_complete', 'A run has a unique trip_id, a known route and a known service',
   'GTFS; MoT doc p10', 'drop the run', 'runs'),
  ('run_stops_valid',
   'Every stop of a run is a known stop, with times written HH:MM:SS and a whole-number stop_sequence used once',
   'GTFS; MoT doc p13 and p14', 'drop the run', 'runs'),
  ('run_has_two_stops', 'A run has at least two stops',
   'GTFS', 'drop the run', 'runs'),
  ('boarding_known',
   'pickup_type and drop_off_type are empty, 0, 1, 2 or 3. Riders get on or off only at empty, 0 (regular) or 3 (tell the driver)',
   'MoT doc p14', 'any other value counts as not allowed', 'stop times'),
  ('early_by_seconds',
   'A vehicle never reaches a stop before it left the previous one, and never leaves a stop before it reaches it. Times after the first stop are MoT''s estimates, so a stop less than a minute early is rounding',
   'MoT doc p14: times after the first stop are estimated from the first', 'move the time to the previous departure', 'stop times'),
  ('early_by_minutes',
   'No stop is a minute or more earlier than the previous stop''s departure',
   'MoT doc p14: that is more than rounding, so the run''s times can''t be trusted', 'drop the run', 'runs'),
  ('starts_within_its_day', 'A run starts between 00:00 and 23:59 of the day it runs',
   'This feed uses the calendar day (MoT doc p13 describes the 28-hour day of the new format only)', 'report', 'runs'),
  ('too_much_dropped', 'The rules drop at most 1% of the runs',
   'Nativ: more than that means the feed itself is broken', 'stop the build, keep the previous clean layer', 'runs dropped');

-- ---------------------------------------------------------------------------
-- Operators
-- ---------------------------------------------------------------------------

create temp table s_agencies as
select agency_id, pg_temp.tidy(agency_name) as name,
       case when not pg_temp.is_id(agency_id) or count(*) over (partition by agency_id) > 1
                 or pg_temp.tidy(agency_name) is null then 'operator_complete' end as broken
from raw.agency;

-- Operators (Egged, Dan, Israel Railways, ...). Cards show who runs the ride.
create table clean.agencies (
  agency_id int primary key,
  name      text not null
);
insert into clean.agencies
select agency_id::int, name from s_agencies where broken is null;

-- ---------------------------------------------------------------------------
-- Stops
-- ---------------------------------------------------------------------------

create temp table s_stops as
select s.*,
       case
         when not pg_temp.is_id(stop_id) or count(*) over (partition by stop_id) > 1
           or not pg_temp.is_id(stop_code) or pg_temp.tidy(stop_name) is null then 'stop_complete'
         when not coalesce(stop_lat ~ '^-?[0-9]+(\.[0-9]+)?$' and stop_lon ~ '^-?[0-9]+(\.[0-9]+)?$', false) then 'stop_in_israel'
         when stop_lat::float8 not between 29.3 and 33.5 or stop_lon::float8 not between 34.2 and 35.95 then 'stop_in_israel'
         when coalesce(location_type, '0') not in ('', '0', '1') then 'stop_type_known'
       end as broken
from raw.stops s;

create temp table s_stations as
select stop_id from s_stops where broken is null and location_type = '1';

-- Places to board. A station can have platforms, which point to it with
-- station_id. A station is boardable like any stop (buses stop at some
-- stations directly).
create table clean.stops (
  stop_id    int primary key,  -- MoT's internal id, used everywhere in the feed
  code       int not null,     -- the number on the sign at the stop
  name       text not null,
  lat        double precision not null,
  lon        double precision not null,
  is_station boolean not null, -- a central bus station or terminal
  station_id int               -- for a platform: its station
);
insert into clean.stops
select stop_id::int, stop_code::int, pg_temp.tidy(stop_name), stop_lat::float8, stop_lon::float8,
       coalesce(location_type, '') = '1',
       case when parent_station in (select stop_id from s_stations) then parent_station::int end
from s_stops where broken is null;

update clean.rules set count = (
  select count(*) from s_stops
  where broken is null and coalesce(parent_station, '') <> ''
    and parent_station not in (select stop_id from s_stations))
where name = 'parent_is_station';

-- ---------------------------------------------------------------------------
-- Routes
-- ---------------------------------------------------------------------------

create temp table s_routes as
select r.*,
       case
         when not pg_temp.is_id(route_id) or count(*) over (partition by route_id) > 1 then 'route_complete'
         when coalesce(agency_id, '') not in (select agency_id from s_agencies where broken is null) then 'route_complete'
         when coalesce(route_type, '') not in ('0', '2', '3', '5', '8', '715') then 'route_complete'
       end as broken,
       -- "11952-1-#": catalog code 11952, direction 1, alternative "#"
       regexp_match(route_desc, '^([0-9]{5})-([123])-(.+)$') as catalog
from raw.routes r;

-- One row per route. For buses a route is one line, in one direction, in one
-- alternative. For trains it's every train that stops at the same stations.
-- Routes of one line share the catalog code; trains have none.
create table clean.routes (
  route_id     int primary key,
  sign         text,          -- what's on the vehicle: "6", "35א". Empty for trains
  name         text,          -- MoT's "origin<->destination" name
  mode         smallint not null, -- see rule route_complete
  catalog_code int,           -- מק"ט: the same for every route of one line
  direction    smallint,      -- 1 there, 2 back, 3 circular
  alternative  text           -- MoT's label for the variant ("#" for the main one)
);
insert into clean.routes
select route_id::int, pg_temp.tidy(route_short_name), pg_temp.tidy(route_long_name), route_type::smallint,
       catalog[1]::int, catalog[2]::smallint, catalog[3]
from s_routes where broken is null;

update clean.rules set count = (select count(*) from clean.routes where mode <> 2 and catalog_code is null)
where name = 'route_has_catalog_code';

-- ---------------------------------------------------------------------------
-- Service days
-- ---------------------------------------------------------------------------

create temp table s_services as
select c.*,
       case
         when not pg_temp.is_id(service_id) or count(*) over (partition by service_id) > 1 then 'service_valid'
         when not coalesce(start_date ~ '^20[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])$'
                       and end_date ~ '^20[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])$', false) then 'service_valid'
         when start_date > end_date then 'service_valid'
         when not coalesce(sunday || monday || tuesday || wednesday || thursday || friday || saturday ~ '^[01]{7}$', false) then 'service_valid'
       end as broken
from raw.calendar c;

-- The days each service runs: every date in its range whose weekday flag is
-- 1. The router loads one day at a time.
create table clean.service_days (
  service_id int not null,
  day        date not null,
  primary key (service_id, day)
);
insert into clean.service_days
select service_id::int, d::date
from s_services, generate_series(to_date(start_date, 'YYYYMMDD'), to_date(end_date, 'YYYYMMDD'), interval '1 day') d
where broken is null
  and substr(sunday || monday || tuesday || wednesday || thursday || friday || saturday, extract(dow from d)::int + 1, 1) = '1';
create index on clean.service_days (day);

update clean.rules set count = (
  select count(*) from s_services s
  where s.broken is null
    and not exists (select 1 from clean.service_days d
                    where d.service_id = case when s.broken is null then s.service_id::int end))
where name = 'service_runs';

-- ---------------------------------------------------------------------------
-- Runs and their stops
-- ---------------------------------------------------------------------------

create temp table s_trips as
select t.trip_id, t.route_id, t.service_id, t.trip_headsign,
       case
         when coalesce(t.trip_id, '') = '' or count(*) over (partition by t.trip_id) > 1 then 'run_complete'
         when coalesce(t.route_id, '') not in (select route_id from s_routes where broken is null) then 'run_complete'
         when coalesce(t.service_id, '') not in (select service_id from s_services where broken is null) then 'run_complete'
       end as broken
from raw.trips t;

create index on s_trips (trip_id);
analyze s_trips;

-- One pass over every stop time, per run: is every row usable
-- (run_stops_valid), how many stops (run_has_two_stops), and odd boarding
-- values (boarding_known).
create temp table s_runs as
select st.trip_id,
       bool_and(coalesce(st.stop_id in (select stop_id from s_stops where broken is null)
                         and st.arrival_time ~ '^[0-9]{2}:[0-5][0-9]:[0-5][0-9]$'
                         and st.departure_time ~ '^[0-9]{2}:[0-5][0-9]:[0-5][0-9]$', false)) as rows_ok,
       count(*) as stops,
       count(distinct case when st.stop_sequence ~ '^[0-9]{1,4}$' then st.stop_sequence::int end) as sequences,
       count(*) filter (where coalesce(st.pickup_type, '0') not in ('', '0', '1', '2', '3')
                           or coalesce(st.drop_off_type, '0') not in ('', '0', '1', '2', '3')) as odd_boarding
from raw.stop_times st
where st.trip_id in (select trip_id from s_trips where broken is null)
group by st.trip_id;

create index on s_runs (trip_id);
analyze s_runs;

-- A stop that isn't usable, or a stop_sequence that isn't a number or is
-- used twice (then the distinct numbers are fewer than the stops).
update s_trips t set broken = 'run_stops_valid'
from s_runs r where r.trip_id = t.trip_id and t.broken is null and (not r.rows_ok or r.sequences <> r.stops);
update s_trips t set broken = 'run_has_two_stops'
where t.broken is null and not exists (select 1 from s_runs r where r.trip_id = t.trip_id and r.stops >= 2);

update clean.rules set count = (
  select coalesce(sum(r.odd_boarding), 0) from s_runs r join s_trips t using (trip_id) where t.broken is null)
where name = 'boarding_known';

-- The stop times of the usable runs, in seconds, with how much earlier each
-- stop is than the latest departure before it (early_by).
create temp table s_times as
select x.*, coalesce(greatest(x.latest_before - x.arrival, 0), 0) as early_by
from (
  select st.trip_id, st.stop_sequence::smallint as seq, st.stop_id::int as stop_id,
         pg_temp.seconds(st.arrival_time) as arrival, pg_temp.seconds(st.departure_time) as departure,
         coalesce(st.pickup_type, '') in ('', '0', '3') as can_board,
         coalesce(st.drop_off_type, '') in ('', '0', '3') as can_alight,
         max(pg_temp.seconds(st.departure_time)) over (partition by st.trip_id order by st.stop_sequence::int
                                                       rows between unbounded preceding and 1 preceding) as latest_before
  from raw.stop_times st
  join s_trips t on t.trip_id = st.trip_id and t.broken is null
) x;

update s_trips t set broken = 'early_by_minutes'
where t.broken is null and t.trip_id in (select trip_id from s_times where early_by >= 60);

update clean.rules r set count = r.count + x.n
from (select broken, count(*) n from s_agencies where broken is not null group by 1
      union all select broken, count(*) from s_stops where broken is not null group by 1
      union all select broken, count(*) from s_routes where broken is not null group by 1
      union all select broken, count(*) from s_services where broken is not null group by 1
      union all select broken, count(*) from s_trips where broken is not null group by 1) x
where r.name = x.broken;

-- One row per run of a vehicle. Which days it runs is its service's days.
create table clean.trips (
  trip_id    text primary key, -- MoT's id, like "585893853_081226"
  route_id   int not null,
  service_id int not null,
  headsign   text              -- where it's going, as on the vehicle
);
insert into clean.trips
select trip_id, route_id::int, service_id::int, pg_temp.tidy(trip_headsign)
from s_trips where broken is null;

-- One row per stop of a run. Times are seconds after midnight of the day
-- the run starts: a run leaving at 23:50 and reaching a stop at 00:20 has
-- 85800 and then 87600 (written "24:20:00" in the feed).
create table clean.stop_times (
  trip_id    text not null,
  seq        smallint not null, -- MoT's stop_sequence: the order of stops in the run
  stop_id    int not null,
  arrival    int not null,      -- seconds after midnight of the day the run starts
  departure  int not null,
  can_board  boolean not null,  -- rule boarding_known
  can_alight boolean not null,
  primary key (trip_id, seq)
);

-- early_by_seconds: a stop less than a minute early arrives when the
-- vehicle left the previous stop, and never leaves before it arrives.
insert into clean.stop_times
select s.trip_id, s.seq, s.stop_id,
       s.arrival + s.early_by,
       greatest(s.departure, s.arrival + s.early_by),
       s.can_board, s.can_alight
from s_times s join s_trips t on t.trip_id = s.trip_id and t.broken is null;

update clean.rules set count = (
  select count(*) from s_times s join s_trips t on t.trip_id = s.trip_id and t.broken is null
  where s.early_by > 0 or s.departure < s.arrival)
where name = 'early_by_seconds';

update clean.rules set count = (
  select count(*) from clean.stop_times
  where (trip_id, seq) in (select trip_id, min(seq) from clean.stop_times group by 1)
    and departure not between 0 and 24 * 3600 - 1)
where name = 'starts_within_its_day';

-- names_tidy: how many names the rule changed.
update clean.rules set count =
    (select count(*) from raw.agency where pg_temp.tidy(agency_name) is distinct from agency_name)
  + (select count(*) from raw.stops where pg_temp.tidy(stop_name) is distinct from stop_name)
  + (select count(*) from raw.routes where pg_temp.tidy(route_long_name) is distinct from route_long_name
                                         or pg_temp.tidy(route_short_name) is distinct from nullif(route_short_name, ''))
  + (select count(*) from raw.trips where pg_temp.tidy(trip_headsign) is distinct from nullif(trip_headsign, ''))
where name = 'names_tidy';

-- ---------------------------------------------------------------------------
-- Links between the tables, checked by Postgres on every row
-- ---------------------------------------------------------------------------

alter table clean.stops      add foreign key (station_id) references clean.stops;
alter table clean.trips      add foreign key (route_id)   references clean.routes;
alter table clean.stop_times add foreign key (trip_id)    references clean.trips;
alter table clean.stop_times add foreign key (stop_id)    references clean.stops;

-- The router loads the runs of one day: their services, then their runs.
create index on clean.trips (service_id);

-- Which lines work for a ride (plan/src/lines.ts): the runs leaving a stop
-- in the next hour. Without it, each ride reads all of stop_times (170 ms);
-- with it, 7 ms. 233 MB.
create index on clean.stop_times (stop_id, departure);

-- ---------------------------------------------------------------------------
-- too_much_dropped: stop the build if the rules dropped too much
-- ---------------------------------------------------------------------------

update clean.rules set count = (
  select count(*) from s_trips where broken is not null)
where name = 'too_much_dropped';

do $$
declare
  dropped bigint := (select count from clean.rules where name = 'too_much_dropped');
  total   bigint := (select count(*) from raw.trips);
begin
  if dropped > total * 0.01 then
    raise exception 'too_much_dropped: the rules dropped % of % runs, more than 1%%. The feed looks broken; the previous clean layer is kept.',
      dropped, total;
  end if;
end $$;

commit;

analyze clean.rules, clean.agencies, clean.stops, clean.routes, clean.service_days, clean.trips, clean.stop_times;
