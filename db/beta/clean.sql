-- The clean layer: MoT's timetable the way the router and the API read it.
--
-- BETA: the future feed (Gtfs_10_days.zip), in the database nativ_beta.
-- Built from raw.* (MoT's files as shipped) by db/beta/build-clean.sh, as one
-- transaction: if anything fails, the previous clean layer stays.
--
-- How it works. The rules are listed once, in the table clean.rules below.
-- Each comes from MoT's document "GTFS - Developer Information V4" (page
-- given) or from the GTFS standard, and each does one of three things:
--   drop    a row Nativ can't trust (and whatever depends on it)
--   fix     a value that has exactly one right answer
--   report  something worth knowing that needs no change
-- The same rules run on every feed. Each build writes how many rows every
-- rule touched into clean.rules, and check-clean.sql prints it.
-- If the rules drop more than 1% of the trips, the build stops (rule G1):
-- the feed is probably broken, and the previous clean layer is kept.

set client_min_messages = warning;
set work_mem = '1GB';
set maintenance_work_mem = '1GB';

-- "25:30:00" -> 91800 seconds.
create function pg_temp.seconds(t text) returns int language sql immutable as $$
  select split_part(t, ':', 1)::int * 3600 + split_part(t, ':', 2)::int * 60 + split_part(t, ':', 3)::int
$$;

-- Rule N1, applied to every name: undo CSV-style doubled quote marks, trim,
-- and squeeze repeated spaces. An empty name becomes NULL.
create function pg_temp.tidy(t text) returns text language sql immutable as $$
  select nullif(regexp_replace(btrim(replace(t, '""', '"')), '\s{2,}', ' ', 'g'), '')
$$;

-- An id Nativ can store: a whole number of 1 to 9 digits, so it fits an int.
-- An empty id is not an id.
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
  id     text primary key,
  rule   text not null,       -- what must hold
  source text not null,       -- where the rule comes from
  action text not null,       -- what happens when it doesn't hold
  unit   text not null,       -- what the count below counts
  count  bigint not null default 0  -- filled in by this build
);

insert into clean.rules (id, rule, source, action, unit) values
  ('N1', 'A name has no doubled quote marks (""), no spaces at its ends and no repeated spaces',
         'MoT doc p1 and p33: comma-separated UTF-8, fields never quoted, so "" is a leftover escape', 'fix', 'names'),
  ('A1', 'An operator has a unique numeric agency_id and a name',
         'MoT doc p4', 'drop the operator', 'operators'),
  ('S1', 'A stop has a unique numeric stop_id, a numeric stop_code and a name',
         'MoT doc p15', 'drop the stop', 'stops'),
  ('S2', 'A stop has WGS 84 coordinates inside Israel (lat 29.3 to 33.5, lon 34.2 to 35.95)',
         'MoT doc p16', 'drop the stop', 'stops'),
  ('S3', 'A stop''s location_type is 0 (stop or platform) or 1 (central station)',
         'MoT doc p16', 'drop the stop', 'stops'),
  ('S4', 'A platform''s parent_station is a central station (location_type 1)',
         'MoT doc p16', 'keep the stop, forget the parent', 'stops'),
  ('R1', 'A route has a unique numeric route_id, a known operator, and a mode MoT uses: 0, 2, 3, 6 or 7',
         'MoT doc p6 and p7', 'drop the route', 'routes'),
  ('R2', 'A catalog row has a known route, a 5-digit catalog code (מק"ט), direction 1, 2 or 3, dates, an operator, and line_type 1, 2, 3 or empty',
         'MoT doc p24', 'ignore the catalog row', 'catalog rows'),
  ('R3', 'Every route except trains is in the line catalog',
         'MoT doc p6 and p24', 'report', 'routes'),
  ('D1', 'A service_id is one date: exactly one calendar_dates row, exception_type 1',
         'MoT doc p10 and p12', 'drop the service day', 'service ids'),
  ('T1', 'A trip has a unique numeric trip_id, a known route and a known service day',
         'MoT doc p10', 'drop the trip', 'trips'),
  ('T2', 'Every stop of a trip is a known stop, with times written HH:MM:SS and a whole-number stop_sequence used once',
         'MoT doc p13 and p14', 'drop the trip', 'trips'),
  ('T3', 'A trip has at least two stops',
         'GTFS', 'drop the trip', 'trips'),
  ('T4', 'Runs that are the same in everything (route, date, headsign, stops, times, boarding) are one departure',
         'MoT doc p9', 'keep one, drop the copies', 'trips'),
  ('T5', 'A trip''s operator is the one the catalog gives for its date, when the catalog has one',
         'MoT doc p6: routes.txt keeps today''s operator even when it changes within the 10 days', 'fix', 'trips'),
  ('T6', 'Along a trip, time never goes backwards, and a vehicle never leaves a stop before it arrives',
         'GTFS', 'move the time forward to the previous departure', 'stop times'),
  ('T7', 'Boarding: pickup_type and drop_off_type are empty, 0, 1, 2 or 3. Nativ lets riders on or off only at empty, 0 (regular) or 3 (tell the driver)',
         'MoT doc p14', 'any other value counts as not allowed', 'stop times'),
  ('T8', 'Continuous pickup and drop-off are not used: riders get on and off only at stops',
         'MoT doc p8 and p15 (all trains claim riders can get off anywhere)', 'ignore the fields', 'routes and trips setting them'),
  ('W1', 'Buses, light rail, cable car and Carmelit start between 04:00 and 27:59 of their service day; trains between 00:00 and 23:59',
         'MoT doc p13', 'report', 'trips outside'),
  ('G1', 'The rules drop at most 1% of the trips',
         'Nativ: more than that means the feed itself is broken', 'stop the build, keep the previous clean layer', 'trips dropped');

-- ---------------------------------------------------------------------------
-- Operators
-- ---------------------------------------------------------------------------

create temp table s_agencies as
select agency_id, pg_temp.tidy(agency_name) as name,
       case when not pg_temp.is_id(agency_id) or count(*) over (partition by agency_id) > 1
                 or pg_temp.tidy(agency_name) is null then 'A1' end as broken
from raw.agency;

update clean.rules r set count = r.count + x.n
from (select broken, count(*) n from s_agencies where broken is not null group by 1) x where r.id = x.broken;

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
           or not pg_temp.is_id(stop_code) or pg_temp.tidy(stop_name) is null then 'S1'
         when not coalesce(stop_lat ~ '^-?[0-9]+(\.[0-9]+)?$' and stop_lon ~ '^-?[0-9]+(\.[0-9]+)?$', false) then 'S2'
         when stop_lat::float8 not between 29.3 and 33.5 or stop_lon::float8 not between 34.2 and 35.95 then 'S2'
         when coalesce(location_type, '0') not in ('0', '1') then 'S3'
       end as broken
from raw.stops s;

update clean.rules r set count = r.count + x.n
from (select broken, count(*) n from s_stops where broken is not null group by 1) x where r.id = x.broken;

create temp table s_stations as
select stop_id from s_stops where broken is null and location_type = '1';

update clean.rules set count = (
  select count(*) from s_stops
  where broken is null and parent_station is not null
    and parent_station not in (select stop_id from s_stations))
where id = 'S4';

-- Places to board. A central station can have platforms, which point to it
-- with station_id. A station is boardable like any stop (buses stop at some
-- stations directly).
create table clean.stops (
  stop_id    int primary key,  -- MoT's internal id, used everywhere in the feed
  code       int not null,     -- the number on the sign at the stop
  name       text not null,
  lat        double precision not null,
  lon        double precision not null,
  is_station boolean not null, -- a central bus station or terminal
  station_id int,              -- for a platform: its station
  platform   text              -- for a platform: its number or letter
);
insert into clean.stops
select stop_id::int, stop_code::int, pg_temp.tidy(stop_name), stop_lat::float8, stop_lon::float8,
       coalesce(location_type, '0') = '1',
       case when parent_station in (select stop_id from s_stations) then parent_station::int end,
       pg_temp.tidy(platform_code)
from s_stops where broken is null;

-- ---------------------------------------------------------------------------
-- Routes and the line catalog
-- ---------------------------------------------------------------------------

create temp table s_routes as
select r.*,
       case
         when not pg_temp.is_id(route_id) or count(*) over (partition by route_id) > 1 then 'R1'
         when agency_id is null or agency_id not in (select agency_id from s_agencies where broken is null) then 'R1'
         when coalesce(route_type, '') not in ('0', '2', '3', '6', '7') then 'R1'
       end as broken
from raw.routes r;

update clean.rules r set count = r.count + x.n
from (select broken, count(*) n from s_routes where broken is not null group by 1) x where r.id = x.broken;

create temp table s_catalog as
select c.*,
       case
         when coalesce(route_id, '') not in (select route_id from s_routes where broken is null) then 'R2'
         when coalesce(office_line_id, '') !~ '^[0-9]{5}$' then 'R2'
         when coalesce(direction, '') not in ('1', '2', '3') then 'R2'
         when not coalesce(from_date ~ '^[0-9]{8}$' and to_date ~ '^[0-9]{8}$', false) then 'R2'
         when not pg_temp.is_id(agency_id) then 'R2'
         when coalesce(line_type, '') not in ('', '1', '2', '3') then 'R2'
       end as broken
from raw.route_networks_by_date c;

update clean.rules set count = (select count(*) from s_catalog where broken = 'R2') where id = 'R2';
delete from s_catalog where broken is not null;
create index on s_catalog (route_id);

-- One row per route. For buses a route is one line, in one direction, in one
-- variant. For trains it's every train that stops at the same stations.
-- The catalog columns say which routes are the same line. Trains aren't in
-- the catalog, so theirs are empty.
create table clean.routes (
  route_id     int primary key,
  sign         text,          -- what's on the bus: "6", "35א". Empty for trains
  name         text,          -- "origin - destination"
  mode         smallint not null, -- 0 light rail, 2 train, 3 bus, 6 cable car, 7 Carmelit
  catalog_code int,           -- מק"ט: the same for every route of one line
  direction    smallint,      -- MoT's direction: 1 there, 2 back, 3 circular
  alternative  text,          -- MoT's label for the variant
  line_type    smallint       -- 1 urban, 2 regional, 3 intercity
);
insert into clean.routes
select r.route_id::int, pg_temp.tidy(r.route_short_name), pg_temp.tidy(r.route_long_name), r.route_type::smallint,
       c.office_line_id::int, c.direction::smallint, c.line_alternative, nullif(c.line_type, '')::smallint
from s_routes r
left join lateral (
  -- A route that changes network is in the catalog twice. The line fields
  -- are the same in both, so the latest row is used.
  select * from s_catalog c where c.route_id = r.route_id order by c.from_date desc limit 1
) c on true
where r.broken is null;

update clean.rules set count = (select count(*) from clean.routes where mode <> 2 and catalog_code is null)
where id = 'R3';

-- ---------------------------------------------------------------------------
-- Service days
-- ---------------------------------------------------------------------------

create temp table s_days as
select service_id, to_date(min(date), 'YYYYMMDD') as service_date
from raw.calendar_dates
where exception_type = '1' and date ~ '^20[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])$'
group by service_id having count(*) = 1;

update clean.rules set count = (
  select count(distinct service_id) from raw.calendar_dates
  where service_id not in (select service_id from s_days))
where id = 'D1';

-- ---------------------------------------------------------------------------
-- Trips and their stops
-- ---------------------------------------------------------------------------

create temp table s_trips as
select t.trip_id, t.route_id, t.trip_headsign, d.service_date,
       case
         when not pg_temp.is_id(t.trip_id) or count(*) over (partition by t.trip_id) > 1 then 'T1'
         when coalesce(t.route_id, '') not in (select route_id from s_routes where broken is null) then 'T1'
         when d.service_date is null then 'T1'
       end as broken
from raw.trips t left join s_days d using (service_id);

create index on s_trips (trip_id);
analyze s_trips;

-- One pass over every stop time, per trip: is every row usable (T2), how
-- many stops (T3), odd boarding values (T7), continuous stopping (T8), and
-- a fingerprint of the whole run, to find copies (T4).
create temp table s_runs as
select st.trip_id,
       bool_and(coalesce(st.stop_id in (select stop_id from s_stops where broken is null)
                         and st.arrival_time ~ '^[0-9]{2}:[0-5][0-9]:[0-5][0-9]$'
                         and st.departure_time ~ '^[0-9]{2}:[0-5][0-9]:[0-5][0-9]$', false)) as rows_ok,
       count(*) as stops,
       count(distinct case when st.stop_sequence ~ '^[0-9]{1,4}$' then st.stop_sequence::int end) as sequences,
       count(*) filter (where coalesce(st.pickup_type, '0') not in ('0', '1', '2', '3')
                           or coalesce(st.drop_off_type, '0') not in ('0', '1', '2', '3')) as odd_boarding,
       count(*) filter (where st.continuous_pickup in ('0', '2', '3')
                           or st.continuous_drop_off in ('0', '2', '3')) as continuous,
       md5(string_agg(concat_ws('|', st.stop_id, st.arrival_time, st.departure_time, st.pickup_type, st.drop_off_type),
                      ',' order by st.stop_sequence)) as fingerprint
from raw.stop_times st
where st.trip_id in (select trip_id from s_trips where broken is null)
group by st.trip_id;

create index on s_runs (trip_id);
analyze s_runs;

-- T2: a stop that isn't usable, or a stop_sequence that isn't a number or
-- is used twice (then the distinct numbers are fewer than the stops).
update s_trips t set broken = 'T2'
from s_runs r where r.trip_id = t.trip_id and t.broken is null and (not r.rows_ok or r.sequences <> r.stops);
update s_trips t set broken = 'T3'
where t.broken is null and not exists (select 1 from s_runs r where r.trip_id = t.trip_id and r.stops >= 2);

-- T4: of runs that are the same in everything, keep the lowest trip_id.
update s_trips t set broken = 'T4'
from (
  select t.trip_id,
         row_number() over (partition by t.route_id, t.service_date, t.trip_headsign, r.fingerprint
                            order by t.trip_id::int) as copy
  from s_trips t join s_runs r using (trip_id) where t.broken is null
) c
where c.trip_id = t.trip_id and c.copy > 1;

update clean.rules r set count = r.count + x.n
from (select broken, count(*) n from s_trips where broken is not null group by 1) x where r.id = x.broken;

update clean.rules set count = (
  select coalesce(sum(r.odd_boarding), 0) from s_runs r join s_trips t using (trip_id) where t.broken is null)
where id = 'T7';

update clean.rules set count =
    (select count(*) from raw.routes where continuous_pickup in ('0', '2', '3') or continuous_drop_off in ('0', '2', '3'))
  + (select count(*) from s_runs where continuous > 0)
where id = 'T8';

-- One row per run of a vehicle on one date.
create table clean.trips (
  trip_id      int primary key,
  route_id     int not null,
  service_date date not null, -- the day the run belongs to. Buses: 04:00 to 03:59. Trains: the calendar day
  agency_id    int not null,  -- the operator on that date
  headsign     text           -- where it's going, as on the vehicle
);
-- T5: the operator from routes.txt, and the one the catalog gives for the
-- trip's date (empty when the catalog has none).
create temp table s_operators as
select t.trip_id, r.agency_id::int as route_agency, c.agency_id::int as catalog_agency
from s_trips t
join s_routes r on r.route_id = t.route_id
left join lateral (
  select c.agency_id from s_catalog c
  where c.route_id = t.route_id
    and to_char(t.service_date, 'YYYYMMDD') between c.from_date and c.to_date
    and c.agency_id in (select agency_id from s_agencies where broken is null)
  order by c.from_date desc limit 1
) c on true
where t.broken is null;

update clean.rules set count = (select count(*) from s_operators where catalog_agency <> route_agency)
where id = 'T5';

insert into clean.trips
select t.trip_id::int, t.route_id::int, t.service_date,
       coalesce(o.catalog_agency, o.route_agency),
       pg_temp.tidy(t.trip_headsign)
from s_trips t join s_operators o using (trip_id)
where t.broken is null;

-- One row per stop of a run. Times are seconds after midnight of the run's
-- service_date, so the real moment is service_date + seconds: a bus written
-- "25:30:00" is 91800, 01:30 the next morning.
create table clean.stop_times (
  trip_id    int not null,
  seq        smallint not null, -- MoT's stop_sequence: the order of stops in the run
  stop_id    int not null,
  arrival    int not null,      -- seconds after midnight of the service date
  departure  int not null,
  can_board  boolean not null,  -- rule T7
  can_alight boolean not null,
  primary key (trip_id, seq)
);
insert into clean.stop_times
select st.trip_id::int, st.stop_sequence::smallint, st.stop_id::int,
       pg_temp.seconds(st.arrival_time), pg_temp.seconds(st.departure_time),
       coalesce(st.pickup_type, '0') in ('0', '3'),
       coalesce(st.drop_off_type, '0') in ('0', '3')
from raw.stop_times st
join s_trips t on t.trip_id = st.trip_id and t.broken is null;

-- T6: move a time that goes backwards forward to the latest departure
-- before it, and never leave a stop before arriving.
with fixed as (
  update clean.stop_times st
  set arrival = f.fixed_arrival,
      departure = greatest(st.departure, f.fixed_arrival)
  from (
    select trip_id, seq,
           greatest(arrival, max(departure) over (partition by trip_id order by seq
                                                  rows between unbounded preceding and 1 preceding)) as fixed_arrival
    from clean.stop_times
  ) f
  where f.trip_id = st.trip_id and f.seq = st.seq
    and (f.fixed_arrival > st.arrival or st.departure < st.arrival)
  returning 1
)
update clean.rules set count = (select count(*) from fixed) where id = 'T6';

-- W1: report trips that start outside the service day MoT describes.
update clean.rules set count = (
  select count(*)
  from (select distinct on (trip_id) trip_id, departure from clean.stop_times order by trip_id, seq) f
  join clean.trips t using (trip_id) join clean.routes r using (route_id)
  where (r.mode <> 2 and f.departure not between 4 * 3600 and 28 * 3600 - 1)
     or (r.mode = 2 and f.departure not between 0 and 24 * 3600 - 1))
where id = 'W1';

-- N1: how many names the tidy rule changed.
update clean.rules set count =
    (select count(*) from raw.agency where pg_temp.tidy(agency_name) is distinct from agency_name)
  + (select count(*) from raw.stops where pg_temp.tidy(stop_name) is distinct from stop_name)
  + (select count(*) from raw.routes where pg_temp.tidy(route_long_name) is distinct from route_long_name
                                         or pg_temp.tidy(route_short_name) is distinct from route_short_name)
  + (select count(*) from raw.trips where pg_temp.tidy(trip_headsign) is distinct from trip_headsign)
where id = 'N1';

-- ---------------------------------------------------------------------------
-- Links between the tables, checked by Postgres on every row
-- ---------------------------------------------------------------------------

alter table clean.stops      add foreign key (station_id) references clean.stops;
alter table clean.trips      add foreign key (route_id)   references clean.routes;
alter table clean.trips      add foreign key (agency_id)  references clean.agencies;
alter table clean.stop_times add foreign key (trip_id)    references clean.trips;
alter table clean.stop_times add foreign key (stop_id)    references clean.stops;

-- The router loads one service date at a time.
create index on clean.trips (service_date);

-- ---------------------------------------------------------------------------
-- G1: stop the build if the rules dropped too much
-- ---------------------------------------------------------------------------

update clean.rules set count = (
  select count(*) from s_trips where broken in ('T1', 'T2', 'T3'))
where id = 'G1';

do $$
declare
  dropped bigint := (select count from clean.rules where id = 'G1');
  total   bigint := (select count(*) from raw.trips);
begin
  if dropped > total * 0.01 then
    raise exception 'G1: the rules dropped % of % trips, more than 1%%. The feed looks broken; the previous clean layer is kept.',
      dropped, total;
  end if;
end $$;

commit;

analyze clean.rules, clean.agencies, clean.stops, clean.routes, clean.trips, clean.stop_times;
