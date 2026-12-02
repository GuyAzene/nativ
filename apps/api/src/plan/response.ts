// The /plan response ("PlanV2"), exactly as the iOS app decodes it:
// apps/ios/NativCore/Sources/NativCore/Models/Plan.swift. Change both together.
//
//   { realtime, pipeline, count,
//     cards: [{ group_key, mode_pattern, representative_idx, score,
//               effective_headway_seconds,
//               transit_slots: [{ mode, truncated_count,
//                                 lines: [{ route_short_name, route_ids, headway_seconds,
//                                           agency_id, route_type, headsign, source? }] }] }],
//     itineraries: [{ duration_seconds, start_time, end_time, transfers, legs: [...] }] }
//
// Only the itineraries the cards show are sent; representative_idx points
// into that list.

import { sql } from "../db";
import type { Trace } from "../trace";
import { loadHeadways } from "./context";
import { compareLineNames } from "./merge";
import { isWalk, type Card, type Itinerary, type Leg, type Line, type PlanContext } from "./types";

export type PlanResponse = {
  realtime: false; // /plan is timetable based; live data is on /stops and /lines
  pipeline: string;
  count: number;
  cards: unknown[];
  itineraries: Itinerary[];
};

// Bundle and direct rides come from timetable rows, not from OTP, so they
// have no trip id (the trip details and live data key on it) and no map
// line. Take a real trip of the route and cut its shape between the two stops.
// One small query per ride: there are only a few, and bun:sql does not bind
// JS arrays as Postgres arrays reliably, so a batched form returned nothing.
// A ride whose lookup fails just goes without.
async function addTripAndShape(legs: Leg[], trace: Trace): Promise<void> {
  await Promise.all(
    legs.map(async (leg) => {
      const [row] = (await sql`
        WITH rep AS (
          SELECT trip_id, shape_id FROM trips WHERE route_id = ${leg.route_id!}
          ORDER BY (shape_id IS NULL), trip_id LIMIT 1
        )
        SELECT rep.trip_id,
               CASE WHEN sg.geom_geom IS NULL THEN NULL ELSE
                 ST_AsEncodedPolyline(ST_LineSubstring(sg.geom_geom, LEAST(f.b, f.a), GREATEST(f.b, f.a)))
               END AS geometry
        FROM rep
        LEFT JOIN shape_geom sg ON sg.shape_id = rep.shape_id
        LEFT JOIN LATERAL (
          SELECT ST_LineLocatePoint(sg.geom_geom, ST_SetSRID(ST_MakePoint(${leg.from.lon}, ${leg.from.lat}), 4326)) AS b,
                 ST_LineLocatePoint(sg.geom_geom, ST_SetSRID(ST_MakePoint(${leg.to.lon}, ${leg.to.lat}), 4326)) AS a
        ) f ON TRUE
      `) as Array<{ trip_id: string; geometry: string | null }>;
      if (!row) return;
      leg.trip_id ??= row.trip_id;
      leg.geometry ??= row.geometry ?? undefined;
    }).map((p) => p.catch((err) => trace.skipped("trip_shape", err))),
  );
}

// Operator and vehicle type for lines that don't carry them yet (the badge
// colour); lines added from the timetable come without.
async function routeInfo(routeIds: string[]): Promise<Map<string, { agency_id: string | null; route_type: number | null }>> {
  if (routeIds.length === 0) return new Map();
  const rows = (await sql`
    SELECT route_id, agency_id, route_type FROM routes WHERE route_id IN ${sql(routeIds)}
  `) as Array<{ route_id: string; agency_id: string | null; route_type: number | null }>;
  return new Map(rows.map((r) => [r.route_id, r]));
}

// Every lookup here only completes the answer, so each one that fails is
// left out on its own instead of failing the request.
export async function buildResponse(cards: Card[], ctx: PlanContext, trace: Trace): Promise<PlanResponse> {
  // Keep only the itineraries the cards show, in card order.
  const itineraries = cards.map((c) => ctx.itineraries[c.itinerary]);

  const lines = cards.flatMap((c) => c.slots.flatMap((s) => s.lines));
  const missing = [...new Set(lines.filter((l) => l.route_id && (!l.agency_id || l.route_type == null)).map((l) => l.route_id!))];
  const legsWithoutTrip = itineraries.flatMap((it) => it.legs.filter((l) => !isWalk(l.mode) && l.route_id && (!l.trip_id || !l.geometry)));
  const [routes] = await Promise.all([
    trace.optional("route_info", () => routeInfo(missing), new Map()),
    addTripAndShape(legsWithoutTrip, trace),
    trace.optional("line_headways", () => loadHeadways(ctx, [], lines.map((l) => l.route_id).filter((id): id is string => !!id)), undefined),
  ]);

  const headway = (routeId: string | undefined) => {
    const h = routeId ? ctx.headways.get(routeId) : undefined;
    return h === undefined ? null : Math.round(h);
  };
  const lineJson = (l: Line) => {
    const r = l.route_id ? routes.get(l.route_id) : undefined;
    return {
      route_short_name: l.route_short_name,
      route_ids: l.route_id ? [l.route_id] : [],
      headway_seconds: headway(l.route_id),
      agency_id: l.agency_id ?? r?.agency_id ?? "",
      route_type: l.route_type ?? r?.route_type ?? 3,
      headsign: l.headsign ?? null,
      ...(l.source ? { source: l.source } : {}),
    };
  };

  return {
    realtime: false,
    pipeline: "otp2",
    count: cards.length,
    cards: cards.map((c, i) => ({
      group_key: c.key,
      kind: c.kind, // otp | bundle | direct (not read by the app; for debugging)
      mode_pattern: c.mode_pattern,
      representative_idx: i,
      score: Math.round(c.gc),
      effective_headway_seconds:
        c.combined_headway_sec !== undefined ? Math.round(c.combined_headway_sec) : headway(c.slots[0]?.lines[0]?.route_id),
      transit_slots: c.slots.map((s) => ({
        mode: s.mode,
        lines: [...s.lines].sort((a, b) => compareLineNames(a.route_short_name, b.route_short_name)).map(lineJson),
        // The app shows every line in `lines`; nothing is held back.
        truncated_count: 0,
      })),
    })),
    itineraries,
  };
}
