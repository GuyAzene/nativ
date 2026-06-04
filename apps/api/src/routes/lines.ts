import { Hono } from "hono";
import { z } from "zod";
import { sql } from "../db";
import { siriEnabled, getLineVehicles } from "../siri";

// Line-detail endpoints backing the mobile "live line" screen:
//   GET /lines/path?trip_id=X    -> the line's geographic path (encoded
//                                   polyline) + its ordered stops, in the
//                                   direction of the tapped trip.
//   GET /lines/vehicles?route_id -> live vehicle positions currently running
//                                   that route_id, proxied from the SIRI
//                                   bridge's in-memory snapshot.
//
// A "line" the rider sees (route_short_name like "33א") maps to many
// route_ids in the MoT feed (one per directional/variant). The screen is
// always anchored to a concrete trip, so we resolve trip -> route_id +
// shape_id and key everything off that single directional route_id. The
// polyline is the trip's GTFS shape; stops are that trip's stop_times in
// sequence. ST_AsEncodedPolyline emits a precision-5 Google polyline, which
// the client's Polyline.decode reads directly.

const app = new Hono();

// Same optional bridge the upcoming-departures overlay uses. Unset off the
// SIRI host => /lines/vehicles returns an empty list with realtime:false.
const SIRI_BRIDGE_URL = process.env.SIRI_BRIDGE_URL;

const pathQuery = z.object({
  trip_id: z.string().min(1),
});

app.get("/path", async (c) => {
  const parsed = pathQuery.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
  }
  const { trip_id } = parsed.data;

  // Resolve the trip's route + shape + display metadata in one shot.
  const [meta] = await sql`
    SELECT
      t.trip_id,
      t.route_id,
      t.shape_id,
      t.direction_id,
      t.trip_headsign,
      r.route_short_name,
      r.route_long_name,
      r.route_type,
      r.route_color,
      r.agency_id
    FROM trips t
    JOIN routes r ON r.route_id = t.route_id
    WHERE t.trip_id = ${trip_id}
  `;

  if (!meta) {
    return c.json({ error: "trip_not_found" }, 404);
  }

  // Encoded polyline of the shape (precision 5). Rail trips in the MoT feed
  // often have no shape -> geometry is null; the client falls back to drawing
  // straight segments between stops.
  let geometry: string | null = null;
  if (meta.shape_id) {
    const [shape] = await sql`
      SELECT ST_AsEncodedPolyline(geom_geom) AS polyline
      FROM shape_geom
      WHERE shape_id = ${meta.shape_id}
    `;
    geometry = shape?.polyline ?? null;
  }

  // Ordered stops of this trip's direction. stop_sequence gives the path
  // order; arrival/departure are GTFS text (may exceed 24h).
  const stops = await sql`
    SELECT
      st.stop_sequence,
      st.arrival_time,
      st.departure_time,
      s.stop_id,
      s.stop_code,
      s.stop_name,
      s.stop_lat,
      s.stop_lon
    FROM stop_times st
    JOIN stops s ON s.stop_id = st.stop_id
    WHERE st.trip_id = ${trip_id}
    ORDER BY st.stop_sequence
  `;

  return c.json({
    realtime: false,
    trip_id: meta.trip_id,
    route_id: meta.route_id,
    direction_id: meta.direction_id,
    route_short_name: meta.route_short_name,
    route_long_name: meta.route_long_name,
    route_type: meta.route_type,
    route_color: meta.route_color,
    agency_id: meta.agency_id,
    headsign: meta.trip_headsign,
    geometry,
    stops,
  });
});

const vehiclesQuery = z.object({
  // One or more route_ids (the directional ids whose vehicles to plot).
  // Comma-separated so the client can request both directions if it wants.
  route_id: z.string().min(1),
});

app.get("/vehicles", async (c) => {
  const parsed = vehiclesQuery.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
  }
  const { route_id } = parsed.data;
  const routeIds = route_id
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  try {
    if (siriEnabled()) {
      // Preferred: filter live vehicles straight out of the SIRI snapshot the
      // API fetches on demand (cached ~10s, shared across all viewers).
      const { vehicles, ageSeconds } = await getLineVehicles(routeIds);
      return c.json({
        realtime: vehicles.length > 0,
        route_id,
        age_seconds: ageSeconds,
        vehicles: vehicles.map((v) => ({
          vehicle_ref: v.vehicleRef,
          lat: v.lat,
          lon: v.lon,
          bearing: v.bearing ?? null,
          origin_departure: v.originDeparture ?? null,
        })),
      });
    }
    if (SIRI_BRIDGE_URL) {
      // Transitional: external bridge proxy.
      const res = await fetch(
        `${SIRI_BRIDGE_URL}/vehicles?line_ref=${encodeURIComponent(route_id)}`,
        { signal: AbortSignal.timeout(5000) },
      );
      if (res.ok) {
        const body = (await res.json()) as {
          vehicles?: Array<{
            vehicle_ref: string;
            lat: number;
            lon: number;
            bearing?: number;
            origin_departure?: string;
          }>;
          age_seconds?: number | null;
        };
        const vehicles = (body.vehicles ?? []).map((v) => ({
          vehicle_ref: v.vehicle_ref,
          lat: v.lat,
          lon: v.lon,
          bearing: v.bearing ?? null,
          origin_departure: v.origin_departure ?? null,
        }));
        return c.json({
          realtime: vehicles.length > 0,
          route_id,
          age_seconds: body.age_seconds ?? null,
          vehicles,
        });
      }
    }
  } catch {
    // SIRI/bridge unreachable or slow: degrade to empty, never fail the screen.
  }
  return c.json({ realtime: false, route_id, vehicles: [] });
});

export default app;
