-- Checks on the clean layer. db/build-clean.sh runs them after every build.
-- Each block says what the numbers should be.

\pset footer off
set work_mem = '1GB';

\echo '== the rules, and how many rows each one touched in this build'
select id, action, count, unit, rule from clean.rules order by ord;

\echo '== what was built'
select (select count(*) from clean.agencies) agencies,
       (select count(*) from clean.stops) stops,
       (select count(*) from clean.routes) routes,
       (select count(*) from clean.trips) trips,
       (select count(*) from raw.trips) - (select count(*) from clean.trips) trips_dropped,
       (select count(*) from clean.stop_times) stop_times;

\echo '== trips per service date (fewer on Friday, fewest on Saturday)'
select service_date, to_char(service_date, 'Dy') weekday, count(*) trips
from clean.trips group by 1 order by 1;

\echo '== all of these should be 0'
select
  -- every run has stops
  (select count(*) from clean.trips t
   where not exists (select 1 from clean.stop_times s where s.trip_id = t.trip_id)) trips_without_stops,
  -- at a stop, you leave after you arrive
  (select count(*) from clean.stop_times where departure < arrival) leaves_before_arriving,
  -- between stops, time never goes backwards
  (select count(*) from (
     select arrival, lag(departure) over (partition by trip_id order by seq) as previous_departure
     from clean.stop_times) x
   where arrival < previous_departure) time_goes_backwards,
  -- no doubled quote marks left
  (select count(*) from clean.routes where name like '%""%')
    + (select count(*) from clean.trips where headsign like '%""%') doubled_quotes,
  -- no two runs of a route leave at the same time, on the same date, to the same place
  (select count(*) from (
     select t.route_id, t.service_date, t.headsign, s.departure
     from clean.trips t join clean.stop_times s on s.trip_id = t.trip_id and s.seq = 1
     group by 1, 2, 3, 4 having count(*) > 1) x) same_departure_twice;

\echo '== boarding rules (most stops allow both; first stops are board-only, last stops alight-only)'
select can_board, can_alight, count(*) from clean.stop_times group by 1, 2 order by 3 desc;

\echo '== catalog coverage by mode (every bus route has one; trains have none)'
select mode, count(*) routes, count(catalog_code) with_catalog
from clean.routes group by 1 order by 1;

\echo '== routes whose operator changes inside the feed'
select t.route_id, r.sign, string_agg(distinct a.name || ' from ' || first_day, ', ') operators
from (select route_id, agency_id, min(service_date)::text first_day from clean.trips group by 1, 2) t
join clean.agencies a using (agency_id) join clean.routes r using (route_id)
where t.route_id in (select route_id from clean.trips group by 1 having count(distinct agency_id) > 1)
group by 1, 2 order by 1;
