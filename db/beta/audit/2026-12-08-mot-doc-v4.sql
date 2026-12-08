-- Audit: MoT's "GTFS - Developer Information V4" (updated 2026-09-09) against
-- the raw tables loaded by db/load-raw.sh. Each block names the page it checks.
-- The write-up is next to this file (2026-12-08-mot-doc-v4.md).
--
--   docker exec -i nativ-db psql -U nativ -d nativ_beta < db/beta/audit/2026-12-08-mot-doc-v4.sql
--
-- Takes about 3 minutes (two passes over the 38.9M stop_times).

\pset footer off
set work_mem = '1GB';

\echo '== loader: nothing left of the CRLF line endings'
select (select count(*) from raw.agency where agency_email like E'%\r%') agency,
       (select count(*) from raw.stop_times where timepoint like E'%\r%') stop_times,
       (select count(*) from raw.route_networks_by_date where vehicle_type_desc like E'%\r%') route_networks;

\echo '== loader: quote marks kept as text'
select (select count(*) from raw.stops where stop_name like '%"%') stop_names_with_quote,
       (select count(*) from raw.trips where trip_headsign like '%"%') headsigns_with_quote;

\echo '== p3: the 13 files of the package'
select string_agg(table_name, ' ' order by table_name) from information_schema.tables where table_schema = 'raw';

\echo '== p4: agency timezone and language are fixed'
select agency_timezone, agency_lang, count(*) from raw.agency group by 1, 2;

\echo '== p4-5: a train route is every train with exactly the same stations'
\echo '== p9: trips with the same stops, start time and date'
-- One pass over stop_times: per trip, its stop pattern, its full schedule
-- and the facts pages 12 to 15 talk about.
create temp table trip_facts as
select st.trip_id,
       md5(string_agg(st.stop_id, ',' order by st.stop_sequence::int)) pattern,
       md5(string_agg(concat_ws('|', st.stop_id, st.arrival_time, st.departure_time,
                                st.pickup_type, st.drop_off_type, st.shape_dist_traveled),
                      ',' order by st.stop_sequence::int)) schedule,
       min(st.departure_time) first_dep, max(st.arrival_time) last_arr, count(*) n,
       min(st.stop_sequence::int) min_seq, max(st.stop_sequence::int) max_seq,
       count(distinct st.stop_sequence) distinct_seq,
       count(*) filter (where st.arrival_time <> st.departure_time) dwell_rows,
       count(*) filter (where st.arrival_time !~ '^[0-9]{2}:[0-5][0-9]:[0-5][0-9]$'
                           or st.departure_time !~ '^[0-9]{2}:[0-5][0-9]:[0-5][0-9]$') bad_time_format,
       count(*) filter (where st.stop_headsign is not null) headsign_rows,
       count(*) filter (where st.shape_dist_traveled is null) no_dist_rows,
       string_agg(distinct coalesce(st.continuous_pickup, '-') || '/' || coalesce(st.continuous_drop_off, '-'), ' ') continuous,
       string_agg(distinct coalesce(st.timepoint, '-'), ' ') timepoints
from raw.stop_times st group by st.trip_id;
create temp table trip_all as
select f.*, t.route_id, t.service_id, t.trip_headsign, t.shape_id, t.direction_id, r.route_type
from trip_facts f join raw.trips t using (trip_id) join raw.routes r using (route_id);

select count(*) train_routes,
       count(*) filter (where n_patterns > 1) routes_with_several_patterns,
       (select count(*) from (select pattern from trip_all where route_type = '2'
                              group by 1 having count(distinct route_id) > 1) x) patterns_split_across_routes
from (select route_id, count(distinct pattern) n_patterns
      from trip_all where route_type = '2' group by 1) x;

select route_type, count(*) groups, sum(n) trips_in_groups, sum(n - 1) extra_trips,
       count(*) filter (where n_schedules = 1 and n_trip_fields = 1) groups_exact_copies
from (select route_type, pattern, first_dep, service_id, count(*) n,
             count(distinct schedule) n_schedules,
             count(distinct (trip_headsign, shape_id, direction_id)) n_trip_fields
      from trip_all group by 1, 2, 3, 4 having count(*) > 1) d
group by 1 order by 1;

select service_id, sum(n - 1) extra_trips from (
  select service_id, count(*) n from trip_all group by service_id, route_id, pattern, first_dep having count(*) > 1) d
group by 1 order by 1;

\echo '== p6: one route_id per (catalog code, direction, alternative); catalog code is 5 digits'
select count(*) combinations, count(*) filter (where n > 1) with_several_route_ids from (
  select office_line_id, direction, line_alternative, count(distinct route_id) n
  from raw.route_networks_by_date group by 1, 2, 3) x;
select count(*) filter (where office_line_id !~ '^[0-9]{5}$') not_5_digits,
       count(*) filter (where line_id <> ltrim(right(office_line_id, 3), '0')) line_id_not_last_3
from raw.route_networks_by_date;

\echo '== p6: route_short_name is the sign on the bus, empty for trains'
select route_type, count(*), count(*) filter (where route_short_name is null) empty_short_name
from raw.routes group by 1 order by 1;
select count(*) routes, count(*) filter (where r.route_short_name = n.line_id) sign_equals_line_number
from raw.routes r join (select distinct route_id, line_id from raw.route_networks_by_date) n using (route_id);

\echo '== p7: route_desc and route_url empty; route_type values; doubled quotes in route_long_name'
select count(*) filter (where route_desc is not null) desc_set, count(*) filter (where route_url is not null) url_set,
       count(*) filter (where route_long_name like '%""%') long_name_doubled_quotes,
       count(*) filter (where route_long_name ~ '(^|[^"])"([^"]|$)') long_name_single_quotes
from raw.routes;

\echo '== p8: route colors; continuous pickup and drop-off by route type'
select route_color, route_text_color, count(*) from raw.routes group by 1, 2 order by 3 desc;
select route_type, agency_id, continuous_pickup, continuous_drop_off, count(*)
from raw.routes where continuous_pickup = '0' or continuous_drop_off = '0' group by 1, 2, 3, 4;

\echo '== p10: trip_id unique; every service_id and route_id resolves'
select count(*) trips, count(distinct trip_id) distinct_trip_ids,
       count(*) filter (where service_id not in (select service_id from raw.calendar_dates)) bad_service_id,
       count(*) filter (where route_id not in (select route_id from raw.routes)) bad_route_id
from raw.trips;

\echo '== p11-12: headsigns, shapes, direction mapping, wheelchair and bikes'
select route_type, count(*) trips,
       count(*) filter (where trip_headsign ~ '^[0-9]+$') numeric_headsign,
       count(*) filter (where trip_headsign like '%""%') doubled_quotes,
       count(*) filter (where shape_id is null) no_shape
from trip_all group by 1 order by 1;
select n.direction mot_direction, t.direction_id, count(*) trips
from raw.trips t join (select distinct route_id, direction from raw.route_networks_by_date) n using (route_id)
group by 1, 2 order by 1, 2;
select r.route_type, t.wheelchair_accessible, t.bikes_allowed, count(*)
from raw.trips t join raw.routes r using (route_id) group by 1, 2, 3 order by 1;

\echo '== p12: calendar_dates'
select count(*) dates, count(*) filter (where exception_type = '1') exception_1,
       bool_and(service_id = date) service_id_is_the_date from raw.calendar_dates;

\echo '== p13-15: times, sequences, headsigns, distances, timepoints by route type'
select route_type, count(*) trips,
       min(first_dep) earliest_start, max(first_dep) latest_start, max(last_arr) latest_arrival,
       count(*) filter (where first_dep < '04:00:00') start_before_4,
       count(*) filter (where first_dep >= '24:00:00') start_after_24,
       count(*) filter (where last_arr >= '28:00:00') end_after_28,
       sum(dwell_rows) arrival_ne_departure, sum(bad_time_format) bad_time_format,
       min(min_seq) first_seq, count(*) filter (where max_seq - min_seq + 1 <> n or distinct_seq <> n) seq_gaps,
       sum(headsign_rows) stop_headsigns, sum(no_dist_rows) no_distance
from trip_all group by 1 order by 1;
select route_type, continuous, timepoints, count(*) trips from trip_all group by 1, 2, 3 order by 1, 4 desc;
select coalesce(pickup_type, '-') pickup, coalesce(drop_off_type, '-') drop_off, count(*)
from raw.stop_times group by 1, 2 order by 3 desc;
select (select count(*) from raw.trips where trip_id not in (select trip_id from trip_facts)) trips_without_times,
       (select count(*) from (select distinct stop_id from raw.stop_times) s
        where stop_id not in (select stop_id from raw.stops)) unknown_stops;

\echo '== p15-17: stops'
select location_type, count(*), count(*) filter (where parent_station is not null) with_parent,
       count(*) filter (where stop_code is null) no_code, count(*) filter (where zone_id is null) no_zone,
       count(*) filter (where platform_code is not null) with_platform_code,
       count(*) filter (where level_id is not null) with_level,
       count(*) filter (where wheelchair_boarding is not null) wheelchair_set,
       count(*) filter (where stop_timezone <> 'Asia/Jerusalem') other_timezone,
       count(*) filter (where stop_desc !~ '^Street: .*City: .*Platform: .*Floor:') desc_not_template,
       min(stop_lat::float)::numeric(6,3) min_lat, max(stop_lat::float)::numeric(6,3) max_lat,
       min(stop_lon::float)::numeric(6,3) min_lon, max(stop_lon::float)::numeric(6,3) max_lon
from raw.stops group by 1 order by 1;
select (select count(*) from raw.stops c join raw.stops p on p.stop_id = c.parent_station
        where p.location_type <> '1') parent_not_a_station,
       (select count(*) from raw.stops where parent_station is not null
        and parent_station not in (select stop_id from raw.stops)) parent_missing,
       (select count(*) from raw.stops where level_id is not null
        and level_id not in (select level_id from raw.levels)) level_missing;
select count(distinct st.stop_id) stations_boarded_directly, count(*) stop_times
from raw.stop_times st join raw.stops s on s.stop_id = st.stop_id where s.location_type = '1';
select count(*) train_stops, count(*) filter (where stop_desc is null) train_stops_without_desc
from raw.stops where stop_id in (
  select distinct st.stop_id from raw.stop_times st join trip_all t using (trip_id) where t.route_type = '2');

\echo '== p18: shapes'
select count(*) shapes, count(*) filter (where mn <> 1) not_starting_at_1, count(*) filter (where mx <> n) with_gaps,
       (select count(*) from raw.shapes where shape_dist_traveled is null) points_without_distance,
       (select count(distinct shape_id) from raw.trips where shape_id is not null
        and shape_id not in (select shape_id from raw.shapes)) trip_shapes_missing
from (select shape_id, min(shape_pt_sequence::int) mn, max(shape_pt_sequence::int) mx, count(*) n
      from raw.shapes group by 1) x;

\echo '== p19: fare_attributes'
select count(*), count(*) filter (where fare_id <> agency_id || right(fare_id, 3)) fare_id_not_agency_plus_code,
       string_agg(distinct currency_type, ',') currency, string_agg(distinct payment_method, ',') payment,
       string_agg(distinct transfers, ',') transfers
from raw.fare_attributes;

\echo '== p20: fare_rules'
select count(*) rules, count(*) filter (where route_id is not null) by_route, count(*) filter (where route_id is null) by_zones,
       count(*) filter (where route_id is not null and (origin_id is not null or destination_id is not null)) both,
       count(*) filter (where contains_id is not null) contains_set,
       count(*) filter (where fare_id not in (select fare_id from raw.fare_attributes)) unknown_fare_id,
       count(*) filter (where origin_id not in (select zone_id from raw.stops)) unknown_origin_zone,
       count(*) filter (where destination_id not in (select zone_id from raw.stops)) unknown_destination_zone
from raw.fare_rules;
select count(*) zone_pairs, count(*) filter (where n > 1) repeated_pairs from (
  select origin_id, destination_id, count(*) n from raw.fare_rules where route_id is null group by 1, 2) x;

\echo '== p21-22: translations'
select table_name, field_name, language, count(*),
       count(*) filter (where record_sub_id is not null) sub_id_set, count(*) filter (where field_value is not null) field_value_set
from raw.translations group by 1, 2, 3 order by 1, 2, 3;
select count(*) filter (where table_name = 'stops' and record_id not in (select stop_id from raw.stops)) unknown_stop,
       count(*) filter (where table_name = 'routes' and record_id not in (select route_id from raw.routes)) unknown_route,
       count(*) filter (where table_name = 'trips' and record_id not in (select trip_id from raw.trips)) unknown_trip,
       count(*) filter (where table_name = 'agency' and record_id not in (select agency_id from raw.agency)) unknown_agency
from raw.translations;

\echo '== p23: networks and feed_info'
select count(*) networks, count(distinct network_id) distinct_ids,
       count(*) filter (where network_id not in (select network_id from raw.route_networks_by_date)) unused
from raw.networks;
select * from raw.feed_info;

\echo '== p24-25: RouteNetworksByDate'
select count(*) rows, count(distinct route_id) routes,
       count(*) filter (where route_id not in (select route_id from raw.routes)) unknown_route,
       (select count(*) from raw.routes where route_type = '2'
        and route_id not in (select route_id from raw.route_networks_by_date)) train_routes_absent,
       (select count(*) from raw.routes where route_type <> '2'
        and route_id not in (select route_id from raw.route_networks_by_date)) other_routes_absent,
       string_agg(distinct direction, ',') directions,
       count(*) filter (where to_date is null) to_date_empty, count(*) filter (where to_date = '22000101') to_date_2200,
       count(*) filter (where network_id not in (select network_id from raw.networks)) unknown_network,
       count(*) filter (where agency_id not in (select agency_id from raw.agency)) unknown_agency
from raw.route_networks_by_date;
select route_id, office_line_id, network_name, from_date, to_date from raw.route_networks_by_date
where route_id in (select route_id from raw.route_networks_by_date group by 1 having count(*) > 1) order by 1, from_date;
select line_type, line_type_desc, vehicle_type, vehicle_type_desc, count(*)
from raw.route_networks_by_date group by 1, 2, 3, 4 order by 5 desc;

\echo '== p33: answer 6.2 as written (trips at a stop in a time window on a date)'
select s.stop_code, s.stop_name, st.departure_time, r.route_short_name, t.trip_headsign
from raw.trips t
join raw.calendar_dates cd on cd.service_id = t.service_id and cd.date = '20261208'
join raw.stop_times st on st.trip_id = t.trip_id
join raw.stops s on s.stop_id = st.stop_id
join raw.routes r on r.route_id = t.route_id
where s.stop_code = '3105' and st.departure_time between '08:00:00' and '08:15:00'
order by st.departure_time;
