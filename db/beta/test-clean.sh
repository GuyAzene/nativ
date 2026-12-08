#!/usr/bin/env bash
# BETA. Proves the rules in db/beta/clean.sql catch what they say they catch.
#
#   db/beta/test-clean.sh
#
# It copies a small slice of the raw feed (1,000 trips, all stops, routes
# and catalog) into a separate database, nativ_beta_test, and builds the clean
# layer there. Then it breaks the slice on purpose, one fault per rule,
# builds again, and checks that every rule counted exactly one more row.
# Last, it breaks more than 1% of the trips and checks that the build stops
# (rule G1) and the previous clean layer stays. nativ_beta_test is dropped at
# the end. nativ_beta is only read. About 30 seconds.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
TABLES="agency stops routes route_networks_by_date calendar_dates trips stop_times"
SAMPLE="select trip_id from raw.trips order by trip_id::int limit 1000"

on() { local db=$1; shift; docker exec -i nativ-db psql -U nativ -d "$db" -v ON_ERROR_STOP=1 -qAt "$@"; }
cleanup() { docker exec nativ-db dropdb -U nativ --if-exists nativ_beta_test; }
trap cleanup EXIT

# 1. A small copy of the feed.
cleanup
docker exec nativ-db createdb -U nativ nativ_beta_test
on nativ_beta_test -c "create schema raw"
docker exec nativ-db pg_dump -U nativ -d nativ_beta --schema-only $(printf -- '-t raw.%s ' $TABLES) | on nativ_beta_test > /dev/null
slice() { on nativ_beta -c "\\copy ($2) to stdout" | on nativ_beta_test -c "\\copy raw.$1 from stdin"; }
for t in agency stops routes route_networks_by_date calendar_dates; do slice "$t" "select * from raw.$t"; done
slice trips      "select * from raw.trips where trip_id in ($SAMPLE)"
slice stop_times "select * from raw.stop_times where trip_id in ($SAMPLE)"

# 2. Build it as it is, and remember what each rule counted.
on nativ_beta_test < "$HERE/clean.sql"
on nativ_beta_test -c "create table public.before as select id, count from clean.rules"

# 3. Break it: one fault per rule. Each should add exactly 1 to its rule,
#    and nothing to the others.
on nativ_beta_test > /dev/null <<'SQL'
create table public.faults (rule text primary key, fault text not null, expected int not null default 1);
insert into public.faults values
  ('N1', 'a headsign with doubled quotes and repeated spaces'),
  ('A1', 'an operator whose id is not a number'),
  ('S1', 'a stop whose id is not a number'),
  ('S2', 'a stop at 0,0, in the sea off Africa'),
  ('S3', 'a stop with location_type 2 (an entrance)'),
  ('S4', 'a platform whose parent is a plain stop'),
  ('R1', 'a route with mode 4 (ferry)'),
  ('R2', 'a catalog row with direction 9'),
  ('R3', 'a bus route missing from the catalog'),
  ('D1', 'a service_id with two dates'),
  ('T1', 'a trip on a route that does not exist'),
  ('T2', 'a trip with a time written 9:00:00'),
  ('T3', 'a trip with one stop'),
  ('T4', 'an exact copy of a trip under a new trip_id'),
  ('T6', 'a trip whose third stop is at 00:00:00'),
  ('T7', 'a stop with pickup_type 5'),
  ('T8', 'a trip with continuous pickup'),
  ('W1', 'a bus trip that starts at 03:00');
-- G1 adds up the trips the rules dropped: the T1, T2 and T3 faults. Under
-- 1%, so this build goes on.
insert into public.faults values ('G1', 'counts the 3 trips dropped above, under 1%', 3);

-- The model for the broken trips: a plain bus trip with at least 5 stops,
-- times in order, a tidy headsign, and an operator that never changes.
create temp table model as
select t.trip_id, t.route_id, t.service_id, t.trip_headsign
from raw.trips t join raw.routes r using (route_id)
where r.route_type = '3'
  and t.trip_headsign !~ '""|\s{2,}|^\s|\s$'
  and not exists (select 1 from raw.route_networks_by_date c where c.route_id = t.route_id and c.agency_id <> r.agency_id)
  and (select count(*) from raw.stop_times s where s.trip_id = t.trip_id) >= 5
  and (select min(departure_time) from raw.stop_times s where s.trip_id = t.trip_id) between '05:00:00' and '22:00:00'
  and not exists (
    select 1 from (
      select s.arrival_time a, s.departure_time d, lag(s.departure_time) over (order by s.stop_sequence::int) p,
             s.pickup_type, s.drop_off_type, s.continuous_pickup, s.continuous_drop_off
      from raw.stop_times s where s.trip_id = t.trip_id) x
    where x.d < x.a or x.a < x.p
       or coalesce(x.pickup_type, '0') not in ('0', '1', '2', '3') or coalesce(x.drop_off_type, '0') not in ('0', '1', '2', '3')
       or x.continuous_pickup in ('0', '2', '3') or x.continuous_drop_off in ('0', '2', '3'))
order by t.trip_id::int limit 1;

create function pg_temp.copy_model(new_id text, headsign text, route text default null) returns void language sql as $$
  insert into raw.trips (route_id, service_id, trip_id, trip_headsign)
  select coalesce(route, route_id), service_id, new_id, headsign from model;
  insert into raw.stop_times (trip_id, arrival_time, departure_time, stop_id, stop_sequence, pickup_type, drop_off_type)
  select new_id, s.arrival_time, s.departure_time, s.stop_id, s.stop_sequence, s.pickup_type, s.drop_off_type
  from raw.stop_times s join model using (trip_id);
$$;
-- The n-th stop of a copied trip, in stop order.
create function pg_temp.nth_stop(trip text, n int) returns text language sql as $$
  select stop_sequence from raw.stop_times where trip_id = trip order by stop_sequence::int offset n - 1 limit 1
$$;

select pg_temp.copy_model('910000008', 'test  N1 ""x""');

insert into raw.agency (agency_id, agency_name) values ('x', 'test A1');

insert into raw.stops (stop_id, stop_code, stop_name, stop_lat, stop_lon, location_type, parent_station) values
  ('s1',        '1', 'test S1', '32.0', '34.8', '0', null),
  ('900000001', '1', 'test S2', '0',    '0',    '0', null),
  ('900000002', '1', 'test S3', '32.0', '34.8', '2', null),
  ('900000003', '1', 'test S4', '32.0', '34.8', '0',
     (select stop_id from raw.stops where coalesce(location_type, '0') = '0' order by stop_id limit 1));

insert into raw.routes (route_id, agency_id, route_short_name, route_long_name, route_type)
select '900001', agency_id, '1', 'test R1', '4' from raw.agency where agency_id ~ '^[0-9]+$' limit 1;
insert into raw.routes (route_id, agency_id, route_short_name, route_long_name, route_type)
select '900002', agency_id, '2', 'test R3', '3' from raw.agency where agency_id ~ '^[0-9]+$' limit 1;

insert into raw.route_networks_by_date (route_id, office_line_id, direction, from_date, to_date, agency_id, line_type)
select route_id, office_line_id, '9', from_date, to_date, agency_id, line_type
from raw.route_networks_by_date where route_id = (select route_id from model) limit 1;

insert into raw.calendar_dates (service_id, date, exception_type) values
  ('test-D1', '20261209', '1'), ('test-D1', '20261210', '1');

select pg_temp.copy_model('910000001', 'test T1', '999999');

select pg_temp.copy_model('910000002', 'test T2');
update raw.stop_times set arrival_time = '9:00:00' where trip_id = '910000002' and stop_sequence = pg_temp.nth_stop('910000002', 2);

select pg_temp.copy_model('910000003', 'test T3');
delete from raw.stop_times where trip_id = '910000003' and stop_sequence <> pg_temp.nth_stop('910000003', 1);

select pg_temp.copy_model('910000004', (select trip_headsign from model));

select pg_temp.copy_model('910000005', 'test T6');
update raw.stop_times set arrival_time = '00:00:00', departure_time = '00:00:00'
where trip_id = '910000005' and stop_sequence = pg_temp.nth_stop('910000005', 3);

select pg_temp.copy_model('910000006', 'test T7');
update raw.stop_times set pickup_type = '5' where trip_id = '910000006' and stop_sequence = pg_temp.nth_stop('910000006', 2);

select pg_temp.copy_model('910000009', 'test T8');
update raw.stop_times set continuous_pickup = '0' where trip_id = '910000009' and stop_sequence = pg_temp.nth_stop('910000009', 2);

select pg_temp.copy_model('910000007', 'test W1');
update raw.stop_times set arrival_time = '03:00:00', departure_time = '03:00:00'
where trip_id = '910000007' and stop_sequence = pg_temp.nth_stop('910000007', 1);
SQL

# 4. Build again and compare.
on nativ_beta_test < "$HERE/clean.sql"
echo "rule  caught  expected  fault"
on nativ_beta_test -F $'\t' -c "
  select r.id, r.count - b.count, coalesce(f.expected, 0), coalesce(f.fault, '(no fault added)')
  from clean.rules r join public.before b using (id) left join public.faults f on f.rule = r.id
  order by r.ord" | awk -F'\t' '{ printf "%-5s %-7s %-9s %s%s\n", $1, $2, $3, $4, ($2 == $3 ? "" : "   <-- WRONG") } $2 != $3 { bad = 1 } END { exit bad }' \
  || { echo "FAIL: a rule did not catch exactly its fault"; exit 1; }

# 5. G1: break 2% of the trips. The build must stop and keep the last clean layer.
trips_before=$(on nativ_beta_test -c "select count(*) from clean.trips")
on nativ_beta_test -c "update raw.stop_times set arrival_time = 'broken' where trip_id in (select trip_id from raw.trips order by trip_id::int limit 21)"
if out=$(on nativ_beta_test < "$HERE/clean.sql" 2>&1); then
  echo "FAIL: G1 let a build through with more than 1% of the trips broken"; exit 1
fi
trips_after=$(on nativ_beta_test -c "select count(*) from clean.trips")
grep -q 'G1:' <<< "$out" || { echo "FAIL: the build stopped, but not because of G1: $out"; exit 1; }
[ "$trips_before" = "$trips_after" ] || { echo "FAIL: the previous clean layer changed"; exit 1; }
echo "G1    the build stopped with 2% of trips broken, and the previous clean layer stayed ($trips_after trips)"
echo "PASS: every rule caught its fault"
