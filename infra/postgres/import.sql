SET datestyle = 'ISO, YMD';

\timing on

COPY agency  FROM '/tmp/gtfs/agency.txt'   WITH (FORMAT csv, HEADER true);
COPY routes  FROM '/tmp/gtfs/routes.txt'   WITH (FORMAT csv, HEADER true);
COPY stops   FROM '/tmp/gtfs/stops.txt'    WITH (FORMAT csv, HEADER true);

CREATE TEMP TABLE calendar_raw (
  service_id text,
  sunday smallint, monday smallint, tuesday smallint, wednesday smallint,
  thursday smallint, friday smallint, saturday smallint,
  start_date text, end_date text
);
COPY calendar_raw FROM '/tmp/gtfs/calendar.txt' WITH (FORMAT csv, HEADER true);
INSERT INTO calendar
SELECT service_id, sunday, monday, tuesday, wednesday, thursday, friday, saturday,
       to_date(start_date, 'YYYYMMDD'), to_date(end_date, 'YYYYMMDD')
FROM calendar_raw;

COPY trips      FROM '/tmp/gtfs/trips.txt'      WITH (FORMAT csv, HEADER true);
COPY stop_times FROM '/tmp/gtfs/stop_times.txt' WITH (FORMAT csv, HEADER true);
