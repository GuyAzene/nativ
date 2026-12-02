// Add-candidate step: one-seat rides that OTP pruned.
//
// OTP keeps a ride only if nothing beats it on every criterion, so "24 then
// 47" arriving 3 minutes earlier hides the plain 24. Riders want the one-seat
// ride ("where is 24 by itself?") and every other app shows it. This step
// reads the timetable directly: a trip that boards near the origin and drops
// off near the destination, soonest departure in the next 45 minutes.
//
// This step only adds cards; the rules and ranking decide if they are shown.
// It runs after the bundles, because "competitive" is judged against OTP's
// and the bundles' arrivals.

import { sql } from "../../db";
import { facts } from "../facts";
import { walkSeconds } from "../geo";
import { serviceSecToIso } from "../time";
import { isoOf, type Card, type Leg, type PlanContext } from "../types";

const ORIGIN_RADIUS_M = 350; // boarding stops this close to the origin
const DESTINATION_RADIUS_M = 400; // drop-off stops this close to the destination
const WINDOW_SEC = 45 * 60; // departures from now (+ a short walk) to this much later
const MIN_ACCESS_SEC = 240; // earliest boarding: now plus a short walk
const MAX_DIRECT = 3;
// Only offer a direct ride that arrives at most this much later than the
// earliest arrival so far; beyond that it is a slow detour, not an alternative.
const COMPETITIVE_SEC = 25 * 60;

type Row = {
  route_id: string; route_short_name: string; trip_headsign: string | null;
  board_stop: string; bname: string; blat: number; blon: number; dep_sec: number;
  alight_stop: string; aname: string; alat: number; alon: number; arr_sec: number;
};

export async function addDirectRides(ctx: PlanContext, otpCards: Card[], bundles: Card[]): Promise<Card[]> {
  const after = ctx.nowSec + MIN_ACCESS_SEC;
  const windowEnd = after + WINDOW_SEC;

  // One-seat lines OTP already shows in the window. A direct card leaving in
  // an hour doesn't count: it is cut later, and must not hide the one leaving now.
  const shown = new Set<string>();
  for (const c of otpCards) {
    if (c.transfers !== 0) continue;
    const depSec = (facts(c, ctx).departMs - ctx.serviceMidnightMs) / 1000;
    if (depSec > windowEnd) continue;
    for (const l of c.slots[0]?.lines ?? []) if (l.route_short_name) shown.add(l.route_short_name);
  }

  // The stop lists first, as plain id lists. With the coordinates inside the
  // main query, bun:sql's parameters made Postgres plan it generically (no
  // spatial index): 84 ms in psql became 21 s here.
  const [originStops, destStops] = await Promise.all([
    sql`SELECT stop_id FROM stops WHERE ST_DWithin(geom, ST_SetSRID(ST_MakePoint(${ctx.from.lon}, ${ctx.from.lat}), 4326)::geography, ${ORIGIN_RADIUS_M})` as Promise<Array<{ stop_id: string }>>,
    sql`SELECT stop_id FROM stops WHERE ST_DWithin(geom, ST_SetSRID(ST_MakePoint(${ctx.to.lon}, ${ctx.to.lat}), 4326)::geography, ${DESTINATION_RADIUS_M})` as Promise<Array<{ stop_id: string }>>,
  ]);
  if (originStops.length === 0 || destStops.length === 0) return [];

  const rows = (await sql`
    WITH
    running AS (   -- trips that run on the service day
      SELECT t.trip_id, t.route_id, t.trip_headsign
      FROM trips t JOIN calendar c ON c.service_id = t.service_id
      WHERE c.start_date <= ${ctx.serviceDate}::date AND c.end_date >= ${ctx.serviceDate}::date
        AND CASE EXTRACT(DOW FROM ${ctx.serviceDate}::date)::int
              WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
              WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday WHEN 5 THEN c.friday
              WHEN 6 THEN c.saturday END = 1
    ),
    board AS (     -- departures near the origin in the window
      SELECT r.route_id, r.trip_id, r.trip_headsign, st.stop_id AS board_stop, st.stop_sequence AS bseq,
             EXTRACT(EPOCH FROM st.departure_time::interval)::int AS dep_sec
      FROM running r JOIN stop_times st ON st.trip_id = r.trip_id
      WHERE st.stop_id IN ${sql(originStops.map((s) => s.stop_id))}
        AND COALESCE(st.pickup_type, 0) = 0
        AND EXTRACT(EPOCH FROM st.departure_time::interval)::int BETWEEN ${after} AND ${windowEnd}
    ),
    ride AS (      -- the same trip, later, near the destination
      SELECT b.route_id, b.trip_id, b.trip_headsign, b.board_stop, b.dep_sec, a.stop_id AS alight_stop,
             MIN(EXTRACT(EPOCH FROM a.arrival_time::interval)::int) AS arr_sec
      FROM board b JOIN stop_times a ON a.trip_id = b.trip_id AND a.stop_sequence > b.bseq
      WHERE a.stop_id IN ${sql(destStops.map((s) => s.stop_id))}
        AND COALESCE(a.drop_off_type, 0) = 0
      GROUP BY b.route_id, b.trip_id, b.trip_headsign, b.board_stop, b.dep_sec, a.stop_id
    )
    SELECT DISTINCT ON (x.route_id)
           x.route_id, r.route_short_name, x.trip_headsign,
           x.board_stop, bs.stop_name AS bname, ST_Y(bs.geom::geometry) AS blat, ST_X(bs.geom::geometry) AS blon, x.dep_sec,
           x.alight_stop, als.stop_name AS aname, ST_Y(als.geom::geometry) AS alat, ST_X(als.geom::geometry) AS alon, x.arr_sec
    FROM ride x
    JOIN routes r ON r.route_id = x.route_id
    JOIN stops bs ON bs.stop_id = x.board_stop
    JOIN stops als ON als.stop_id = x.alight_stop
    ORDER BY x.route_id, x.dep_sec, x.arr_sec
  `) as Row[];

  const bestArrMs = Math.min(...[...otpCards, ...bundles].map((c) => facts(c, ctx).arriveMs));
  const picks = rows
    .filter((r) => !shown.has(r.route_short_name))
    .map((r) => ({ r, arrMs: ctx.serviceMidnightMs + Number(r.arr_sec) * 1000 }))
    .filter((p) => !Number.isFinite(bestArrMs) || p.arrMs <= bestArrMs + COMPETITIVE_SEC * 1000)
    .sort((a, b) => a.arrMs - b.arrMs)
    .slice(0, MAX_DIRECT);

  const at = (sec: number) => serviceSecToIso(ctx.serviceMidnightMs, sec);
  return picks.map(({ r }) => {
    const dep = Number(r.dep_sec);
    const arr = Number(r.arr_sec);
    const board = { name: r.bname, lat: Number(r.blat), lon: Number(r.blon), stop_id: r.board_stop };
    const alight = { name: r.aname, lat: Number(r.alat), lon: Number(r.alon), stop_id: r.alight_stop };
    const boardMs = ctx.serviceMidnightMs + dep * 1000;
    const leaveMs = Math.max(ctx.queryMs, boardMs - walkSeconds(ctx.from.lat, ctx.from.lon, board.lat, board.lon) * 1000);
    const egress = walkSeconds(alight.lat, alight.lon, ctx.to.lat, ctx.to.lon);
    const endMs = ctx.serviceMidnightMs + (arr + egress) * 1000;
    const headsign = r.trip_headsign ?? undefined;
    const legs: Leg[] = [
      { mode: "WALK", from: { name: "", lat: ctx.from.lat, lon: ctx.from.lon }, to: board,
        start_time: isoOf(leaveMs), end_time: at(dep), duration_seconds: Math.round((boardMs - leaveMs) / 1000) },
      { mode: "BUS", from: board, to: alight, start_time: at(dep), end_time: at(arr), duration_seconds: Math.max(0, arr - dep),
        route_short_name: r.route_short_name, route_id: r.route_id, headsign },
      { mode: "WALK", from: alight, to: { name: "Destination", lat: ctx.to.lat, lon: ctx.to.lon },
        start_time: at(arr), end_time: isoOf(endMs), duration_seconds: egress },
    ];
    const idx = ctx.itineraries.push({
      duration_seconds: Math.round((endMs - leaveMs) / 1000),
      start_time: legs[0].start_time,
      end_time: isoOf(endMs),
      transfers: 0,
      legs,
    }) - 1;
    return {
      key: `DIRECT:${r.route_id}`,
      kind: "direct",
      mode_pattern: "BUS",
      transfers: 0,
      itinerary: idx,
      variants: [idx],
      gc: 0,
      slots: [{
        mode: "BUS", from_name: board.name, to_name: alight.name, from_stop_id: board.stop_id, to_stop_id: alight.stop_id,
        lines: [{ route_short_name: r.route_short_name, route_id: r.route_id, headsign }],
      }],
    } satisfies Card;
  });
}
