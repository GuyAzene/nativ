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

-- The MoT feed embeds literal ASCII " inside trip_headsign without CSV
-- quoting (e.g. אוניברסיטת ת"א). Standard FORMAT csv interprets that as
-- the start of a quoted field and swallows several following rows until
-- the next stray ", corrupting ~4% of trip_headsign values. Setting QUOTE
-- to a byte that never appears in real text disables quoting entirely so
-- the bare " is treated as ordinary content. trips.txt is the only file
-- in the feed that contains stray quotes — the others stay on defaults.
COPY trips      FROM '/tmp/gtfs/trips.txt'      WITH (FORMAT csv, HEADER true, QUOTE E'\b');
COPY stop_times FROM '/tmp/gtfs/stop_times.txt' WITH (FORMAT csv, HEADER true);
COPY shapes     FROM '/tmp/gtfs/shapes.txt'     WITH (FORMAT csv, HEADER true);
