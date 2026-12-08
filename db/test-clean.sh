#!/usr/bin/env bash
# Proves the rules in db/clean.sql catch what they say they catch.
#
#   db/test-clean.sh
#
# It copies a small slice of the raw feed (1,000 runs, all stops, routes and
# services) into a throwaway database, nativ_test, and builds the clean
# layer there. Then it breaks the slice on purpose, one fault per rule,
# builds again, and checks that every rule counted exactly its fault and
# nothing else. Last, it breaks more than 1% of the runs and checks that the
# build stops and the previous clean layer stays. nativ_test is dropped at
# the end; the real database is only read. About 10 seconds.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
TABLES="agency stops routes calendar trips stop_times"
SAMPLE="select trip_id from raw.trips order by trip_id limit 1000"

on() { local db=$1; shift; docker exec -i nativ-db psql -U nativ -d "$db" -v ON_ERROR_STOP=1 -qAt "$@"; }
cleanup() { docker exec nativ-db dropdb -U nativ --if-exists nativ_test 2> /dev/null; }
trap cleanup EXIT

# 1. A small copy of the feed.
cleanup
docker exec nativ-db createdb -U nativ nativ_test
on nativ_test -c "create schema raw"
docker exec nativ-db pg_dump -U nativ -d nativ --schema-only $(printf -- '-t raw.%s ' $TABLES) | on nativ_test > /dev/null
slice() { on nativ -c "\\copy ($2) to stdout" | on nativ_test -c "\\copy raw.$1 from stdin"; }
for t in agency stops routes calendar; do slice "$t" "select * from raw.$t"; done
slice trips      "select * from raw.trips where trip_id in ($SAMPLE)"
slice stop_times "select * from raw.stop_times where trip_id in ($SAMPLE)"

# 2. Build it as it is, and remember what each rule counted.
on nativ_test < "$HERE/clean.sql"
on nativ_test -c "create table public.before as select name, count from clean.rules"

# 3. Break it: one fault per rule.
on nativ_test > /dev/null <<'SQL'
create table public.faults (rule text primary key, fault text not null, expected int not null default 1);
insert into public.faults values
  ('names_tidy',             'a headsign with two apostrophes and repeated spaces'),
  ('operator_complete',      'an operator whose id is not a number'),
  ('stop_complete',          'a stop whose id is not a number'),
  ('stop_in_israel',         'a stop at 0,0, in the sea off Africa'),
  ('stop_type_known',        'a stop with location_type 2 (an entrance)'),
  ('parent_is_station',      'a platform whose parent is a plain stop'),
  ('route_complete',         'a route with mode 4 (ferry)'),
  ('route_has_catalog_code', 'a bus route with no catalog code'),
  ('service_valid',          'a service that ends before it starts'),
  ('service_runs',           'a service with no weekday'),
  ('run_complete',           'a run on a route that does not exist'),
  ('run_stops_valid',        'a run with a time written 9:00:00'),
  ('run_has_two_stops',      'a run with one stop'),
  ('boarding_known',         'a stop with pickup_type 5'),
  ('early_by_seconds',       'a run whose third stop is 30 seconds before the second leaves'),
  ('early_by_minutes',       'a run whose third stop is 5 minutes before the second leaves'),
  ('starts_within_its_day',  'a run that starts at 24:00 or later');
-- too_much_dropped adds up the runs the rules dropped: the 4 faults that
-- drop a run. Under 1%, so this build goes on.
insert into public.faults values ('too_much_dropped', 'counts the 4 runs dropped above, under 1%', 4);

create function pg_temp.seconds(t text) returns int language sql immutable as $$
  select split_part(t, ':', 1)::int * 3600 + split_part(t, ':', 2)::int * 60 + split_part(t, ':', 3)::int $$;
create function pg_temp.hms(s int) returns text language sql immutable as $$
  select lpad((s / 3600)::text, 2, '0') || ':' || lpad((s / 60 % 60)::text, 2, '0') || ':' || lpad((s % 60)::text, 2, '0') $$;

-- The model for the broken runs: a plain bus run with at least 5 stops,
-- times in order, a tidy headsign, regular boarding, on a line with a
-- catalog code.
-- (Times written HH:MM:SS compare correctly as text.)
create temp table model as
with stops as (
  select s.trip_id, s.arrival_time a, s.departure_time d, s.pickup_type, s.drop_off_type,
         lag(s.departure_time) over (partition by s.trip_id order by s.stop_sequence::int) p
  from raw.stop_times s
), runs as (
  select trip_id, count(*) n, min(d) first_departure,
         bool_and(d >= a and (p is null or a >= p)
                  and coalesce(pickup_type, '0') in ('0', '1') and coalesce(drop_off_type, '0') in ('0', '1')) plain
  from stops group by 1
)
select t.trip_id, t.route_id, t.service_id
from raw.trips t join raw.routes r using (route_id) join runs using (trip_id)
where r.route_type = '3' and r.route_desc ~ '^[0-9]{5}-[123]-.+$'
  and t.trip_headsign !~ '''''|\s{2,}|^\s|\s$'
  and runs.n >= 5 and runs.first_departure between '05:00:00' and '22:00:00' and runs.plain
order by t.trip_id limit 1;

-- A copy of the model run under a new trip_id.
create function pg_temp.copy_model(new_id text, headsign text, route text default null) returns void language sql as $$
  insert into raw.trips (route_id, service_id, trip_id, trip_headsign)
  select coalesce(route, route_id), service_id, new_id, headsign from model;
  insert into raw.stop_times (trip_id, arrival_time, departure_time, stop_id, stop_sequence, pickup_type, drop_off_type)
  select new_id, s.arrival_time, s.departure_time, s.stop_id, s.stop_sequence, s.pickup_type, s.drop_off_type
  from raw.stop_times s join model using (trip_id);
$$;
-- The stop_sequence of a run's n-th stop.
create function pg_temp.nth(trip text, n int) returns text language sql as $$
  select stop_sequence from raw.stop_times where trip_id = trip order by stop_sequence::int offset n - 1 limit 1
$$;
-- Move a run's n-th stop to `by` seconds before its previous stop leaves.
create function pg_temp.make_early(trip text, n int, by int) returns void language sql as $$
  update raw.stop_times set
    arrival_time   = pg_temp.hms(pg_temp.seconds((select departure_time from raw.stop_times where trip_id = trip and stop_sequence = pg_temp.nth(trip, n - 1))) - by),
    departure_time = pg_temp.hms(pg_temp.seconds((select departure_time from raw.stop_times where trip_id = trip and stop_sequence = pg_temp.nth(trip, n - 1))) - by)
  where trip_id = trip and stop_sequence = pg_temp.nth(trip, n);
$$;

select pg_temp.copy_model('test_names_tidy', 'test  בי''''ח ');

insert into raw.agency (agency_id, agency_name) values ('x', 'test operator');

insert into raw.stops (stop_id, stop_code, stop_name, stop_lat, stop_lon, location_type, parent_station) values
  ('s1',        '1', 'test stop_complete',     '32.0', '34.8', '0', null),
  ('900000001', '1', 'test stop_in_israel',    '0',    '0',    '0', null),
  ('900000002', '1', 'test stop_type_known',   '32.0', '34.8', '2', null),
  ('900000003', '1', 'test parent_is_station', '32.0', '34.8', '0',
     (select stop_id from raw.stops where coalesce(location_type, '0') = '0' order by stop_id limit 1));

insert into raw.routes (route_id, agency_id, route_short_name, route_long_name, route_desc, route_type)
select '900001', agency_id, '1', 'test route_complete', '99001-1-#', '4' from raw.agency where agency_id ~ '^[0-9]+$' limit 1;
insert into raw.routes (route_id, agency_id, route_short_name, route_long_name, route_desc, route_type)
select '900002', agency_id, '2', 'test route_has_catalog_code', 'none', '3' from raw.agency where agency_id ~ '^[0-9]+$' limit 1;

insert into raw.calendar values
  ('900001', '1', '1', '1', '1', '1', '0', '0', '20261210', '20261209'),
  ('900002', '0', '0', '0', '0', '0', '0', '0', '20261208', '20261231');

select pg_temp.copy_model('test_run_complete', 'test run_complete', '999999');

select pg_temp.copy_model('test_run_stops_valid', 'test run_stops_valid');
update raw.stop_times set arrival_time = '9:00:00' where trip_id = 'test_run_stops_valid' and stop_sequence = pg_temp.nth('test_run_stops_valid', 2);

select pg_temp.copy_model('test_run_has_two_stops', 'test run_has_two_stops');
delete from raw.stop_times where trip_id = 'test_run_has_two_stops' and stop_sequence <> pg_temp.nth('test_run_has_two_stops', 1);

select pg_temp.copy_model('test_boarding_known', 'test boarding_known');
update raw.stop_times set pickup_type = '5' where trip_id = 'test_boarding_known' and stop_sequence = pg_temp.nth('test_boarding_known', 2);

select pg_temp.copy_model('test_early_by_seconds', 'test early_by_seconds');
select pg_temp.make_early('test_early_by_seconds', 3, 30);

select pg_temp.copy_model('test_early_by_minutes', 'test early_by_minutes');
select pg_temp.make_early('test_early_by_minutes', 3, 300);

select pg_temp.copy_model('test_starts_within_its_day', 'test starts_within_its_day');
update raw.stop_times set arrival_time = pg_temp.hms(pg_temp.seconds(arrival_time) + 86400),
                          departure_time = pg_temp.hms(pg_temp.seconds(departure_time) + 86400)
where trip_id = 'test_starts_within_its_day';
SQL

# 4. Build again and compare.
on nativ_test < "$HERE/clean.sql"
echo "rule                    caught  expected  fault"
on nativ_test -F $'\t' -c "
  select r.name, r.count - b.count, coalesce(f.expected, 0), coalesce(f.fault, '(no fault added)')
  from clean.rules r join public.before b using (name) left join public.faults f on f.rule = r.name
  order by r.ord" | awk -F'\t' '{ printf "%-23s %-7s %-9s %s%s\n", $1, $2, $3, $4, ($2 == $3 ? "" : "   <-- WRONG") } $2 != $3 { bad = 1 } END { exit bad }' \
  || { echo "FAIL: a rule did not catch exactly its fault"; exit 1; }

# 5. Break 2% of the runs. The build must stop and keep the last clean layer.
runs_before=$(on nativ_test -c "select count(*) from clean.trips")
on nativ_test -c "update raw.stop_times set arrival_time = 'broken' where trip_id in (select trip_id from raw.trips order by trip_id limit 21)"
if out=$(on nativ_test < "$HERE/clean.sql" 2>&1); then
  echo "FAIL: the build went on with more than 1% of the runs broken"; exit 1
fi
runs_after=$(on nativ_test -c "select count(*) from clean.trips")
grep -q 'too_much_dropped:' <<< "$out" || { echo "FAIL: the build stopped, but not because of too_much_dropped: $out"; exit 1; }
[ "$runs_before" = "$runs_after" ] || { echo "FAIL: the previous clean layer changed"; exit 1; }
echo "too_much_dropped: with 2% of the runs broken the build stopped, and the previous clean layer stayed ($runs_after runs)"
echo "PASS: every rule caught its fault"
