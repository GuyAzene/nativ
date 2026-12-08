-- Checks on the clean layer. db/build-clean.sh runs them after every build.
-- Each block says what the numbers should be.

\pset footer off
set work_mem = '1GB';

\echo '== the rules, and how many rows each one touched in this build'
select name, action, count, unit from clean.rules order by ord;

\echo '== what was built'
select (select count(*) from clean.agencies) operators,
       (select count(*) from clean.stops) stops,
       (select count(*) from clean.routes) routes,
       (select count(*) from clean.trips) runs,
       (select count(*) from raw.trips) - (select count(*) from clean.trips) runs_dropped,
       (select count(*) from clean.stop_times) stop_times,
       (select min(day) || ' to ' || max(day) from clean.service_days) days;

\echo '== runs per day (fewer on Friday, fewest on Saturday)'
select d.day, to_char(d.day, 'Dy') weekday, count(*) runs
from clean.service_days d join clean.trips t using (service_id) group by 1 order by 1;

\echo '== all of these should be 0'
select
  -- every run has stops
  (select count(*) from clean.trips t
   where not exists (select 1 from clean.stop_times s where s.trip_id = t.trip_id)) runs_without_stops,
  -- at a stop, you leave after you arrive
  (select count(*) from clean.stop_times where departure < arrival) leaves_before_arriving,
  -- between stops, time never goes backwards
  (select count(*) from (
     select arrival, lag(departure) over (partition by trip_id order by seq) as previous_departure
     from clean.stop_times) x
   where arrival < previous_departure) time_goes_backwards,
  -- two runs of one route never leave at the same time on the same day
  -- (checked on the first Wednesday of the feed)
  (select count(*) from (
     select t.route_id, s.departure
     from clean.trips t
     join clean.service_days d on d.service_id = t.service_id
       and d.day = (select min(day) from clean.service_days where extract(dow from day) = 3)
     join clean.stop_times s on s.trip_id = t.trip_id
       and s.seq = (select min(seq) from clean.stop_times x where x.trip_id = t.trip_id)
     group by 1, 2 having count(*) > 1) x) same_departure_twice;

\echo '== boarding (most stops allow both; first stops are board-only, last stops alight-only)'
select can_board, can_alight, count(*) from clean.stop_times group by 1, 2 order by 3 desc;

\echo '== catalog code by mode (every route has one except trains)'
select mode, count(*) routes, count(catalog_code) with_catalog_code
from clean.routes group by 1 order by 1;
