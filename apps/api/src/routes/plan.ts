import { Hono } from "hono";
import { z } from "zod";
import { sql } from "../db";
import { motisPlan } from "../motis";
import { extractStopId } from "../motis-helpers";
import { coordSchema } from "../schemas";

const app = new Hono();

const planRequest = z.object({
  from: coordSchema,
  to: coordSchema,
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

// Convert an ISO timestamp to a calendar date in Asia/Jerusalem (the
// timezone of the GTFS feed). Used to pick the correct calendar.txt row.
function dateInJerusalem(iso: string | undefined): string {
  const d = iso ? new Date(iso) : new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jerusalem",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

// For each (from_stop, to_stop) pair, return every distinct
// route_short_name that operates a trip visiting from→to (with
// from earlier in the trip's stop_sequence) on the given date. The
// MOTIS planner picks one specific line for its proposed itinerary,
// but the user expects to see ALL interchangeable alternatives that
// physically serve the same hop — even those whose schedule wasn't
// optimal for the requested time. (e.g. MOTIS picks 25, but 24/125/126
// also run the same A→B segment).
async function fetchAlternateLines(
  pairs: Array<{ fromId: string; toId: string }>,
  date: string,
): Promise<Map<string, string[]>> {
  if (pairs.length === 0) return new Map();

  // One batched query: scan stop_times for any row where stop_id is in
  // EITHER the from-set OR the to-set, then self-join on trip_id to pair
  // them up. Postgres-side filter on `(stop_id, stop_id) IN any of our
  // requested pairs` would be ideal, but Bun.SQL's bindings for jsonb /
  // unnest of pair tuples through template literals don't reliably wire
  // up to Postgres' typed parameter system. Querying with `ANY(${arr})`
  // bindings (which Bun.SQL handles correctly) and post-filtering in JS
  // is robust and still fast — the cross-product gets pruned by Postgres
  // because the trip_id self-join is the dominant filter.
  const fromIds = Array.from(new Set(pairs.map((p) => p.fromId)));
  const toIds = Array.from(new Set(pairs.map((p) => p.toId)));
  const wantedPairs = new Set(pairs.map((p) => `${p.fromId}|${p.toId}`));

  const rows = (await sql`
    WITH active_services AS (
      SELECT service_id FROM calendar
      WHERE ${date}::date BETWEEN start_date AND end_date
        AND CASE EXTRACT(DOW FROM ${date}::date)::int
              WHEN 0 THEN sunday
              WHEN 1 THEN monday
              WHEN 2 THEN tuesday
              WHEN 3 THEN wednesday
              WHEN 4 THEN thursday
              WHEN 5 THEN friday
              WHEN 6 THEN saturday
            END = 1
    )
    SELECT DISTINCT
      st1.stop_id AS from_stop,
      st2.stop_id AS to_stop,
      r.route_short_name
    FROM stop_times st1
    JOIN stop_times st2 ON st2.trip_id = st1.trip_id
      AND st2.stop_sequence > st1.stop_sequence
    JOIN trips t ON t.trip_id = st1.trip_id
      AND t.service_id IN (SELECT service_id FROM active_services)
    JOIN routes r ON r.route_id = t.route_id
    WHERE st1.stop_id IN ${sql(fromIds)}
      AND st2.stop_id IN ${sql(toIds)}
      AND r.route_short_name IS NOT NULL
  `) as Array<{
    from_stop: string;
    to_stop: string;
    route_short_name: string;
  }>;

  const byKey = new Map<string, string[]>();
  for (const row of rows) {
    const key = `${row.from_stop}|${row.to_stop}`;
    // Drop cross-product matches the requester didn't ask for (e.g.
    // fromIds[0] paired with toIds[3] when only fromIds[0]→toIds[0] was
    // a real leg).
    if (!wantedPairs.has(key)) continue;
    const list = byKey.get(key) ?? [];
    list.push(row.route_short_name);
    byKey.set(key, list);
  }
  return byKey;
}

app.post("/", async (c) => {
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

  // First pass: shape the legs and collect the unique (from, to) stop
  // pairs of every transit leg so we can fetch their alternate lines in
  // a single batched query.
  const shapedItineraries = (result.itineraries ?? []).map((it) => ({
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
      alternate_lines: undefined as string[] | undefined,
    })),
  }));

  const pairKeys = new Set<string>();
  const pairs: Array<{ fromId: string; toId: string }> = [];
  for (const it of shapedItineraries) {
    for (const leg of it.legs) {
      if (leg.mode.toUpperCase() === "WALK") continue;
      if (!leg.from.stop_id || !leg.to.stop_id) continue;
      const key = `${leg.from.stop_id}|${leg.to.stop_id}`;
      if (pairKeys.has(key)) continue;
      pairKeys.add(key);
      pairs.push({ fromId: leg.from.stop_id, toId: leg.to.stop_id });
    }
  }

  // Best-effort enrichment — if the SQL fails for any reason (DB blip,
  // long query) we still want to ship MOTIS's results. Just log.
  let alternateMap = new Map<string, string[]>();
  try {
    alternateMap = await fetchAlternateLines(
      pairs,
      dateInJerusalem(time ?? new Date().toISOString()),
    );
  } catch (err) {
    console.error("[plan] alternate-lines lookup failed:", err);
  }

  const itineraries = shapedItineraries.map((it) => ({
    ...it,
    legs: it.legs.map((leg) => {
      if (leg.mode.toUpperCase() === "WALK") return leg;
      if (!leg.from.stop_id || !leg.to.stop_id) return leg;
      const alts = alternateMap.get(
        `${leg.from.stop_id}|${leg.to.stop_id}`,
      );
      return alts && alts.length > 0
        ? { ...leg, alternate_lines: alts }
        : leg;
    }),
  }));

  return c.json({
    realtime: false,
    count: itineraries.length,
    itineraries,
  });
});

export default app;
