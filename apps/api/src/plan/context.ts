// The per-request context every /plan step reads: the query in Israel time
// and the headways of the lines involved.

import { sql } from "../db";
import { metresBetween } from "./geo";
import { dayTypeOf, israelDate, israelHour, israelSecondsOfDay } from "./time";
import { isWalk, type Coord, type Itinerary, type PlanContext } from "./types";

// Origin and destination this far apart (straight line) make an intercity
// trip: riders then pick among feeders to a far station and among the next
// few trains, so the rules keep more options (Tel Aviv-Jerusalem is ~55 km,
// trips inside the Tel Aviv metro stay under ~15 km).
const INTERCITY_M = 40_000;

export function newContext(from: Coord, to: Coord, time: Date): PlanContext {
  const serviceDate = israelDate(time);
  const nowSec = israelSecondsOfDay(time);
  return {
    from,
    to,
    queryMs: time.getTime(),
    serviceDate,
    // Israel midnight of the service day, as epoch ms (DST-safe: derived
    // from the query time itself, not from a fixed offset).
    serviceMidnightMs: Math.floor(time.getTime() / 1000) * 1000 - nowSec * 1000,
    nowSec,
    dayType: dayTypeOf(time),
    hour: israelHour(time),
    intercity: metresBetween(from.lat, from.lon, to.lat, to.lon) >= INTERCITY_M,
    itineraries: [],
    headways: new Map(),
  };
}

// Median headway at this hour for every line the itineraries ride (and any
// extra route ids, e.g. bundle members). One query.
export async function loadHeadways(ctx: PlanContext, its: Itinerary[], extraRouteIds: string[] = []): Promise<void> {
  const ids = new Set(extraRouteIds);
  for (const it of its) for (const l of it.legs) if (!isWalk(l.mode) && l.route_id) ids.add(l.route_id);
  for (const id of ctx.headways.keys()) ids.delete(id);
  if (ids.size === 0) return;
  const rows = (await sql`
    SELECT route_id, MIN(median_headway_seconds)::double precision AS headway
    FROM route_headway
    WHERE dow_bucket = ${ctx.dayType} AND hour_of_day = ${ctx.hour} AND sample_count > 0
      AND route_id IN ${sql([...ids])}
    GROUP BY route_id
  `) as Array<{ route_id: string; headway: number }>;
  for (const r of rows) ctx.headways.set(r.route_id, Number(r.headway));
}
