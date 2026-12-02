// The per-request context every /plan step reads: the query in Israel time,
// and the headways and headway variability of the lines involved.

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
    cvs: new Map(),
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

// line_reliability names its day buckets differently from route_headway.
const RELIABILITY_DAY = { weekday: "weekday", fri: "friday", sat: "saturday" } as const;

// Measured headway variability per line number (from historic vehicle
// positions). Lines without enough samples use DEFAULT_CV (common-lines.ts).
export async function loadHeadwayVariability(ctx: PlanContext): Promise<void> {
  const rows = (await sql`
    SELECT route_short_name, headway_cv
    FROM line_reliability
    WHERE dow_bucket = ${RELIABILITY_DAY[ctx.dayType]} AND headway_cv IS NOT NULL AND sample_count >= 20
  `) as Array<{ route_short_name: string; headway_cv: number }>;
  for (const r of rows) ctx.cvs.set(r.route_short_name, Number(r.headway_cv));
}
