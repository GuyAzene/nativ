import { Hono } from "hono";
import { z } from "zod";
import { sql } from "../db";

const app = new Hono();

const stopsNearbyQuery = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
  radius: z.coerce.number().min(1).max(5000).default(500),
  limit: z.coerce.number().min(1).max(100).default(20),
});

app.get("/", async (c) => {
  const parsed = stopsNearbyQuery.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
  }
  const { lat, lon, radius, limit } = parsed.data;

  // Exclude synthetic parent stations (location_type=1). The GTFS
  // enrichment script adds those so MOTIS treats clustered poles as one
  // logical station for transfer purposes — they share their averaged
  // location with their member poles, but have NO stop_times rows. If
  // we surface them in the nearby list, the user sees a stop with zero
  // upcoming departures and the home screen renders empty.
  const stops = await sql`
    SELECT
      stop_id,
      stop_code,
      stop_name,
      stop_lat,
      stop_lon,
      ROUND(
        ST_Distance(geom, ST_MakePoint(${lon}, ${lat})::geography)::numeric,
        1
      ) AS distance_m
    FROM stops
    WHERE ST_DWithin(geom, ST_MakePoint(${lon}, ${lat})::geography, ${radius})
      AND COALESCE(location_type, 0) = 0
    ORDER BY distance_m
    LIMIT ${limit}
  `;

  return c.json({
    realtime: false,
    count: stops.length,
    stops,
  });
});

app.get("/:id", async (c) => {
  const id = c.req.param("id");
  if (!id || id.length > 64) {
    return c.json({ error: "invalid_id" }, 400);
  }

  const result = await sql`
    SELECT
      stop_id,
      stop_code,
      stop_name,
      stop_desc,
      stop_lat,
      stop_lon,
      location_type,
      parent_station,
      zone_id
    FROM stops
    WHERE stop_id = ${id}
    LIMIT 1
  `;

  if (result.length === 0) {
    return c.json({ error: "not_found" }, 404);
  }

  return c.json({ realtime: false, stop: result[0] });
});

const upcomingQuery = z.object({
  minutes: z.coerce.number().min(1).max(360).default(60),
  limit: z.coerce.number().min(1).max(100).default(20),
});

app.get("/:id/upcoming", async (c) => {
  const id = c.req.param("id");
  if (!id || id.length > 64) {
    return c.json({ error: "invalid_id" }, 400);
  }

  const parsed = upcomingQuery.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
  }
  const { minutes, limit } = parsed.data;

  const departures = await sql`
    WITH now_local AS (
      SELECT
        CURRENT_DATE AS today,
        TO_CHAR(NOW() AT TIME ZONE 'Asia/Jerusalem', 'HH24:MI:SS') AS now_str,
        TO_CHAR(NOW() AT TIME ZONE 'Asia/Jerusalem' + (${minutes}::int || ' minutes')::interval, 'HH24:MI:SS') AS until_str,
        EXTRACT(DOW FROM CURRENT_DATE)::int AS dow
    )
    SELECT
      st.trip_id,
      st.departure_time,
      r.route_short_name,
      r.route_long_name,
      r.route_type,
      t.trip_headsign,
      t.direction_id
    FROM stop_times st
    JOIN trips t ON t.trip_id = st.trip_id
    JOIN routes r ON r.route_id = t.route_id
    JOIN calendar c ON c.service_id = t.service_id
    CROSS JOIN now_local n
    WHERE st.stop_id = ${id}
      AND n.today BETWEEN c.start_date AND c.end_date
      AND CASE n.dow
            WHEN 0 THEN c.sunday
            WHEN 1 THEN c.monday
            WHEN 2 THEN c.tuesday
            WHEN 3 THEN c.wednesday
            WHEN 4 THEN c.thursday
            WHEN 5 THEN c.friday
            WHEN 6 THEN c.saturday
          END = 1
      AND st.departure_time >= n.now_str
      AND st.departure_time <= n.until_str
    ORDER BY st.departure_time
    LIMIT ${limit}
  `;

  return c.json({
    realtime: false,
    stop_id: id,
    window_minutes: minutes,
    count: departures.length,
    departures,
  });
});

export default app;
