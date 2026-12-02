-- Sanity gate after a feed load. Fails loudly (non-zero exit) if the feed
-- looks broken, so the nightly stops before building a routing graph from it
-- (a 2026 feed once arrived with 2M stop_times instead of 12M).

DO $$
DECLARE
  n_stops bigint := (SELECT count(*) FROM stops);
  n_routes bigint := (SELECT count(*) FROM routes);
  n_trips bigint := (SELECT count(*) FROM trips);
  n_stop_times bigint := (SELECT count(*) FROM stop_times);
  today date := (now() AT TIME ZONE 'Asia/Jerusalem')::date;
  trips_today bigint;
  trips_tomorrow bigint;
  last_day date := (SELECT max(end_date) FROM calendar);
BEGIN
  SELECT count(*) INTO trips_today FROM trips t JOIN calendar c USING (service_id)
   WHERE today BETWEEN c.start_date AND c.end_date
     AND (ARRAY[c.sunday, c.monday, c.tuesday, c.wednesday, c.thursday, c.friday, c.saturday])[EXTRACT(DOW FROM today)::int + 1] = 1;
  SELECT count(*) INTO trips_tomorrow FROM trips t JOIN calendar c USING (service_id)
   WHERE today + 1 BETWEEN c.start_date AND c.end_date
     AND (ARRAY[c.sunday, c.monday, c.tuesday, c.wednesday, c.thursday, c.friday, c.saturday])[EXTRACT(DOW FROM today + 1)::int + 1] = 1;

  RAISE INFO 'stops=% routes=% trips=% stop_times=% trips_today=% trips_tomorrow=% calendar_ends=%',
    n_stops, n_routes, n_trips, n_stop_times, trips_today, trips_tomorrow, last_day;

  IF n_stops < 10000 OR n_routes < 1000 OR n_trips < 50000 OR n_stop_times < 5000000 THEN
    RAISE EXCEPTION 'feed looks truncated: stops=% routes=% trips=% stop_times=% (expected >10k, >1k, >50k, >5M)',
      n_stops, n_routes, n_trips, n_stop_times;
  END IF;
  -- Saturday service is legitimately thin, so only demand "some" trips.
  IF trips_tomorrow = 0 THEN
    RAISE EXCEPTION 'no trips run tomorrow (%); the feed calendar has expired or is broken', today + 1;
  END IF;
  IF last_day < today + 7 THEN
    RAISE WARNING 'feed calendar ends %, less than a week away', last_day;
  END IF;
END $$;
