import { Hono } from "hono";
import { logger } from "hono/logger";
import { z } from "zod";
import { sql } from "./db";
import { motisPlan } from "./motis";
import { extractStopId } from "./motis-helpers";

const app = new Hono();

app.use("*", logger());

app.get("/health", (c) =>
  c.json({
    status: "ok",
    timestamp: new Date().toISOString(),
  }),
);

// ---------- /stops ----------

const stopsNearbyQuery = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
  radius: z.coerce.number().min(1).max(5000).default(500),
  limit: z.coerce.number().min(1).max(100).default(20),
});

app.get("/stops", async (c) => {
  const parsed = stopsNearbyQuery.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
  }
  const { lat, lon, radius, limit } = parsed.data;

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
    ORDER BY distance_m
    LIMIT ${limit}
  `;

  return c.json({
    realtime: false,
    count: stops.length,
    stops,
  });
});

// ---------- /stops/:id ----------

app.get("/stops/:id", async (c) => {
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

// ---------- /stops/:id/upcoming ----------

const upcomingQuery = z.object({
  minutes: z.coerce.number().min(1).max(360).default(60),
  limit: z.coerce.number().min(1).max(100).default(20),
});

app.get("/stops/:id/upcoming", async (c) => {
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

// ---------- POST /plan ----------

const planRequest = z.object({
  from: z.object({
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
  }),
  to: z.object({
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
  }),
  time: z.string().datetime().optional(),
  arriveBy: z.boolean().default(false),
});

type MotisItinerary = {
  duration: number;
  startTime: string;
  endTime: string;
  transfers: number;
  legs: MotisLeg[];
};

type MotisLeg = {
  mode: string;
  from: { name: string; lat: number; lon: number; stopId?: string };
  to: { name: string; lat: number; lon: number; stopId?: string };
  startTime: string;
  endTime: string;
  duration: number;
  distance?: number;
  routeShortName?: string;
  routeLongName?: string;
  headsign?: string;
};

app.post("/plan", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = planRequest.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
  }
  const { from, to, time, arriveBy } = parsed.data;

  let result: { itineraries?: MotisItinerary[] };
  try {
    result = (await motisPlan({
      fromLat: from.lat,
      fromLon: from.lon,
      toLat: to.lat,
      toLon: to.lon,
      time: time ?? new Date().toISOString(),
      arriveBy,
    })) as { itineraries?: MotisItinerary[] };
  } catch (err) {
    return c.json(
      {
        error: "routing_failed",
        message: err instanceof Error ? err.message : "unknown",
      },
      502,
    );
  }

  const itineraries = (result.itineraries ?? []).map((it) => ({
    duration_seconds: it.duration,
    start_time: it.startTime,
    end_time: it.endTime,
    transfers: it.transfers,
    legs: it.legs.map((leg) => ({
      mode: leg.mode,
      from: {
        name: leg.from.name,
        lat: leg.from.lat,
        lon: leg.from.lon,
        stop_id: leg.from.stopId ? extractStopId(leg.from.stopId) : undefined,
      },
      to: {
        name: leg.to.name,
        lat: leg.to.lat,
        lon: leg.to.lon,
        stop_id: leg.to.stopId ? extractStopId(leg.to.stopId) : undefined,
      },
      start_time: leg.startTime,
      end_time: leg.endTime,
      duration_seconds: leg.duration,
      distance_m: leg.distance,
      route_short_name: leg.routeShortName,
      route_long_name: leg.routeLongName,
      headsign: leg.headsign,
    })),
  }));

  return c.json({
    realtime: false,
    count: itineraries.length,
    itineraries,
  });
});

const port = Number(process.env.PORT ?? 3000);

console.log(`API listening on http://localhost:${port}`);

export default {
  port,
  fetch: app.fetch,
};
