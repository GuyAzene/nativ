-- Load the national MoT feed. The files are copied to /tmp/gtfs/national in
-- the container by load-feed.sh. Each call prints the row count it loaded.
\set ON_ERROR_STOP on
SELECT 'agency'     AS file, gtfs_load('agency',     '/tmp/gtfs/national/agency.txt')     AS rows;
SELECT 'routes'     AS file, gtfs_load('routes',     '/tmp/gtfs/national/routes.txt')     AS rows;
SELECT 'stops'      AS file, gtfs_load('stops',      '/tmp/gtfs/national/stops.txt')      AS rows;
SELECT 'calendar'   AS file, gtfs_load('calendar',   '/tmp/gtfs/national/calendar.txt')   AS rows;
SELECT 'trips'      AS file, gtfs_load('trips',      '/tmp/gtfs/national/trips.txt', no_quotes => true) AS rows;
SELECT 'stop_times' AS file, gtfs_load('stop_times', '/tmp/gtfs/national/stop_times.txt') AS rows;
SELECT 'shapes'     AS file, gtfs_load('shapes',     '/tmp/gtfs/national/shapes.txt')     AS rows;
