// Parallel lines: OTP names the one fastest line per ride, but "25 > 347"
// usually means "24/25/125/126 > 347". For every bus ride on the cards that
// will be shown, add the other lines that run between the same two stations
// in the next hour, so the rider can take whichever comes first.
//
// Strict on both ends: a line must board at the same station AND get off at
// the same station. Lines that only share the boarding stop (66 vs 90) or
// only the destination area are not parallels.

import { sql } from "../db";
import { metresBetween } from "./geo";
import type { Card, PlanContext, Slot } from "./types";

const WINDOW_SEC = 60 * 60; // the line must leave in the next hour
// The other line must leave from (nearly) the same pole. A station can span
// ~100 m and two street corners; 24 from 83 m up the street is a different
// stop to the rider, a second pole 39 m away is the same stop.
const SAME_POLE_M = 50;
const MAX_LINES_PER_RIDE = 5; // keeps the badge readable

type Candidate = {
  route_id: string;
  route_short_name: string;
  agency_id: string | null;
  route_type: number;
  headsign: string | null;
  boarding_stop_id: string;
};

// Lines with a trip that boards at a pole of `board` and later gets off at
// a pole of `alight`, running on the service day, leaving inside the window.
// A "station" here is a parent station, or a single stop without one.
async function linesBetween(board: string, alight: string, ctx: PlanContext): Promise<Candidate[]> {
  return (await sql`
    WITH
    board AS (     -- first boarding of each trip at the station
      SELECT DISTINCT ON (st.trip_id) st.trip_id, st.stop_sequence, st.stop_id,
             EXTRACT(EPOCH FROM st.departure_time::interval)::int AS dep_sec
      FROM stop_times st
      WHERE st.stop_id IN (SELECT stop_id FROM stops WHERE parent_station = ${board} OR stop_id = ${board})
        AND COALESCE(st.pickup_type, 0) = 0
      ORDER BY st.trip_id, st.stop_sequence
    ),
    alight AS (    -- last drop-off of each trip at the other station
      SELECT trip_id, MAX(stop_sequence) AS stop_sequence
      FROM stop_times
      WHERE stop_id IN (SELECT stop_id FROM stops WHERE parent_station = ${alight} OR stop_id = ${alight})
        AND COALESCE(drop_off_type, 0) = 0
      GROUP BY trip_id
    ),
    leaving AS (   -- running today, in the window
      SELECT t.route_id, t.trip_headsign, b.stop_id, b.dep_sec
      FROM board b
      JOIN alight a ON a.trip_id = b.trip_id AND a.stop_sequence > b.stop_sequence
      JOIN trips t ON t.trip_id = b.trip_id
      JOIN calendar c ON c.service_id = t.service_id
      WHERE c.start_date <= ${ctx.serviceDate}::date AND c.end_date >= ${ctx.serviceDate}::date
        AND CASE EXTRACT(DOW FROM ${ctx.serviceDate}::date)::int
              WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
              WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday WHEN 5 THEN c.friday
              WHEN 6 THEN c.saturday END = 1
        AND b.dep_sec BETWEEN ${ctx.nowSec} AND ${ctx.nowSec + WINDOW_SEC}
    )
    SELECT l.route_id, r.route_short_name, r.agency_id, r.route_type::int AS route_type,
           (array_agg(l.trip_headsign ORDER BY l.dep_sec))[1] AS headsign,
           (array_agg(l.stop_id ORDER BY l.dep_sec))[1] AS boarding_stop_id,
           COUNT(*) AS trips
    FROM leaving l JOIN routes r ON r.route_id = l.route_id
    GROUP BY l.route_id, r.route_short_name, r.agency_id, r.route_type
    ORDER BY trips DESC, r.route_short_name
  `) as Candidate[];
}

export async function addParallelLines(cards: Card[], ctx: PlanContext): Promise<void> {
  const rides: Array<{ slot: Slot; key: string }> = [];
  const pairs = new Map<string, [string, string]>();
  for (const c of cards)
    for (const slot of c.slots) {
      if (slot.mode !== "BUS" || !slot.from_station || !slot.to_station) continue;
      const key = `${slot.from_station}|${slot.to_station}`;
      rides.push({ slot, key });
      pairs.set(key, [slot.from_station, slot.to_station]);
    }
  if (pairs.size === 0) return;

  const found = new Map<string, Candidate[]>();
  await Promise.all([...pairs].map(async ([key, [b, a]]) => found.set(key, await linesBetween(b, a, ctx))));

  // Where each pole is, for the same-pole check.
  const poleIds = new Set<string>();
  for (const { slot } of rides) if (slot.from_stop_id) poleIds.add(slot.from_stop_id);
  for (const list of found.values()) for (const c of list) poleIds.add(c.boarding_stop_id);
  const poles = new Map<string, { lat: number; lon: number }>();
  if (poleIds.size > 0) {
    const rows = (await sql`
      SELECT stop_id, ST_Y(geom::geometry) AS lat, ST_X(geom::geometry) AS lon FROM stops WHERE stop_id IN ${sql([...poleIds])}
    `) as Array<{ stop_id: string; lat: number; lon: number }>;
    for (const r of rows) poles.set(r.stop_id, { lat: Number(r.lat), lon: Number(r.lon) });
  }
  // Only proven-far poles are rejected; with a position missing, keep the line.
  const samePole = (a: string | undefined, b: string) => {
    if (!a || a === b) return true;
    const pa = poles.get(a);
    const pb = poles.get(b);
    return !pa || !pb || metresBetween(pa.lat, pa.lon, pb.lat, pb.lon) <= SAME_POLE_M;
  };

  for (const { slot, key } of rides) {
    const have = new Set(slot.lines.map((l) => l.route_short_name));
    for (const c of found.get(key) ?? []) {
      if (slot.lines.length >= MAX_LINES_PER_RIDE) break;
      if (have.has(c.route_short_name) || !samePole(slot.from_stop_id, c.boarding_stop_id)) continue;
      have.add(c.route_short_name);
      slot.lines.push({
        route_short_name: c.route_short_name,
        route_id: c.route_id,
        route_type: Number(c.route_type),
        agency_id: c.agency_id ?? undefined,
        headsign: c.headsign ?? undefined,
        source: "enriched",
      });
    }
  }
}

// A long line can be added as a parallel on two rides of the same card
// ("47/24 > 25/125/24"), which reads like a pointless 24 > 24. Remove an
// added line that repeats a route on another ride of the card; never empty
// a ride.
export function removeRepeatedParallels(cards: Card[]): void {
  for (const c of cards) {
    if (c.slots.length < 2) continue;
    const count = new Map<string, number>();
    for (const s of c.slots) for (const l of s.lines) if (l.route_id) count.set(l.route_id, (count.get(l.route_id) ?? 0) + 1);
    for (const s of c.slots) {
      const kept = s.lines.filter((l) => !(l.source === "enriched" && l.route_id && (count.get(l.route_id) ?? 0) > 1));
      if (kept.length > 0) s.lines = kept;
    }
  }
}
