// Add-candidate step: frequent multi-line transfers that OTP pruned.
//
// OTP returns the single fastest trip, so "25 > 347" hides that 24, 125 and
// 126 also reach the same transfer stop. Boarding whichever comes first is
// what riders do and what Moovit shows. For each line OTP used for the LAST
// ride, Postgres (recover_corridor_bundles) finds the lines near the origin
// that feed it, then build_bundle_trip finds the real next departures. Each
// result becomes a "bundle" card with a real, timetabled itinerary.
//
// This step only adds cards. Whether they are shown is decided later by the
// same rules and ranking as every other card. It also returns every route id
// the Postgres lookup named, so their headways are loaded with OTP's.

import { sql } from "../../db";
import type { Trace } from "../../trace";
import { attractiveSet, type CandidateLine } from "../common-lines";
import { facts } from "../facts";
import { DEFAULT_HEADWAY_SEC } from "../cost";
import { walkSeconds } from "../geo";
import { serviceSecToIso } from "../time";
import { isoOf, isRail, type Card, type Leg, type PlanContext } from "../types";

// recover_corridor_bundles: boarding stops within this many metres of the
// origin, transfers within this many metres between the two lines.
const ORIGIN_RADIUS_M = 400;
const TRANSFER_RADIUS_M = 150;
// Build at most this many bundles per request (each is one timetable query).
const MAX_BUNDLES = 16;
// Of which at most this many single-line feeders (e.g. 90 > 347).
const MAX_SINGLE_FEEDERS = 8;
// A direct line counts as "at your door" when its stop is this close; then a
// transfer bundle INTO that line is pointless.
const DOORSTEP_WALK_SEC = 300;
// A line counts as "boardable at the origin" when its stop is this close.
const ORIGIN_BOARD_WALK_SEC = 600;
// Earliest boarding: now plus a short walk.
const MIN_ACCESS_SEC = 240;
// Give up on a single timetable query after this long (a long intercity line
// can take 10-20 s); that bundle is simply not offered.
const BUILD_TIMEOUT_MS = 2500;

type BundleRow = {
  dest_route_id: string;
  dest_short_name: string;
  transfer_stop: string;
  board_parent: string;
  boarding_lines: string[];
  boarding_route_ids: string[];
  boarding_headways_sec: number[];
  boarding_ride_sec: number[];
};

type TripRow = {
  board_route: string; board_short: string; board_headsign: string | null;
  board_stop: string; board_stop_name: string; board_lat: number; board_lon: number;
  board_dep_sec: number; transfer_arr_sec: number;
  transfer_name: string; transfer_lat: number; transfer_lon: number;
  dest_headsign: string | null; dest_board_sec: number;
  alight_stop: string; alight_stop_name: string; alight_lat: number; alight_lon: number;
  alight_arr_sec: number;
};

const lineNames = (c: Card, slot: number) => (c.slots[slot]?.lines ?? []).map((l) => l.route_short_name).filter(Boolean);

export async function addBundles(ctx: PlanContext, otpCards: Card[], trace: Trace): Promise<{ cards: Card[]; routeIds: string[] }> {
  const accessWalk = (c: Card) => facts(c, ctx).accessWalkSec;

  // The last-ride lines OTP chose. Trains are skipped: a train line spans the
  // country, the timetable query for it is the slow path, and OTP already
  // returns the feeder > train trips.
  const destRoutes = new Set<string>();
  for (const c of otpCards) {
    const last = c.slots[c.slots.length - 1];
    if (!last || isRail(last.mode)) continue;
    for (const l of last.lines) if (l.route_id) destRoutes.add(l.route_id);
  }
  if (destRoutes.size === 0) return { cards: [], routeIds: [] };

  // Lines you can ride directly from your door: a bundle into one of them is pointless.
  const doorstepDirect = new Set(
    otpCards.filter((c) => c.transfers === 0 && accessWalk(c) <= DOORSTEP_WALK_SEC).flatMap((c) => lineNames(c, 0)),
  );
  // Lines that board near the origin: "25/125 > 24" is pointless when 24 boards right there too.
  const boardableHere = new Set(otpCards.filter((c) => accessWalk(c) <= ORIGIN_BOARD_WALK_SEC).flatMap((c) => lineNames(c, 0)));
  // Line combinations OTP already shows.
  const shown = new Set(otpCards.map((c) => `${[...lineNames(c, 0)].sort().join(",")}|${c.slots[c.slots.length - 1]?.lines[0]?.route_short_name ?? ""}`));

  const rows = (await sql`
    SELECT dest_route_id, dest_short_name, transfer_stop, board_parent,
           boarding_lines, boarding_route_ids, boarding_headways_sec, boarding_ride_sec
    FROM recover_corridor_bundles(${ctx.from.lat}, ${ctx.from.lon}, ${ctx.to.lat}, ${ctx.to.lon},
                                  ${ctx.dayType}, ${ctx.hour}, ${[...destRoutes].join(",")},
                                  ${ORIGIN_RADIUS_M}, ${TRANSFER_RADIUS_M}, 1)
  `) as BundleRow[];
  const routeIds = rows.flatMap((r) => [...(r.boarding_route_ids ?? []), r.dest_route_id]).filter(Boolean);

  // One row per (boarding station, transfer, destination line); a single
  // feeder line keeps only its fastest transfer.
  const fastestRide = (r: BundleRow) => Math.min(...(r.boarding_ride_sec ?? []).map((s) => Number(s) || Infinity));
  const byKey = new Map<string, BundleRow>();
  for (const r of rows) {
    const single = (r.boarding_lines?.length ?? 0) === 1;
    const k = single ? `S|${r.board_parent}|${r.dest_route_id}` : `${r.board_parent}|${r.transfer_stop}|${r.dest_route_id}`;
    const prev = byKey.get(k);
    if (!prev) byKey.set(k, r);
    else if (single ? fastestRide(r) < fastestRide(prev) : r.boarding_lines.length > prev.boarding_lines.length) byKey.set(k, r);
  }
  // Multi-line bundles first, then the fastest feeders.
  const ordered = [...byKey.values()].sort((a, b) => {
    const sa = a.boarding_lines.length === 1 ? 1 : 0;
    const sb = b.boarding_lines.length === 1 ? 1 : 0;
    return sa !== sb ? sa - sb : fastestRide(a) - fastestRide(b);
  });

  type Spec = { row: BundleRow; members: CandidateLine[]; combinedHeadway: number; waitSec: number };
  const specs: Spec[] = [];
  const seen = new Set<string>();
  let singles = 0;
  for (const row of ordered) {
    if (specs.length >= MAX_BUNDLES) break;
    if (doorstepDirect.has(row.dest_short_name) || boardableHere.has(row.dest_short_name)) continue;
    const candidates: CandidateLine[] = row.boarding_route_ids.map((id, i) => ({
      route_id: id,
      route_short_name: row.boarding_lines[i] ?? "",
      headwaySec: Number(row.boarding_headways_sec[i]) || DEFAULT_HEADWAY_SEC,
      rideSec: Number(row.boarding_ride_sec[i]) || 0,
    }));
    // Two route ids can share a number (the "32 problem"); show each number once.
    const names = new Set<string>();
    const set = attractiveSet(candidates);
    const members = set.members.filter((m) => !names.has(m.route_short_name) && !!names.add(m.route_short_name));
    if (members.length === 0) continue;
    if (members.length === 1 && singles >= MAX_SINGLE_FEEDERS) continue;
    const sig = `${members.map((m) => m.route_short_name).sort().join(",")}|${row.dest_short_name}`;
    if (shown.has(sig) || seen.has(sig)) continue;
    seen.add(sig);
    if (members.length === 1) singles++;
    const F = members.reduce((a, m) => a + 1 / m.headwaySec, 0);
    specs.push({ row, members, combinedHeadway: 1 / F, waitSec: set.waitSec });
  }

  // The real next journey for every bundle, in parallel. No connection in the
  // window (or too slow to find, or a failed query) = no card for that bundle;
  // never an invented one.
  const after = ctx.nowSec + MIN_ACCESS_SEC;
  const trips = await Promise.all(
    specs.map((s) =>
      Promise.race([
        (sql`
          SELECT * FROM build_bundle_trip(${ctx.from.lat}, ${ctx.from.lon}, ${ctx.to.lat}, ${ctx.to.lon},
            ${s.members.map((m) => m.route_id).join(",")}, ${s.row.transfer_stop}, ${s.row.dest_route_id},
            ${ctx.serviceDate}::date, ${after})
        ` as Promise<TripRow[]>).then(
          (rows) => rows[0] ?? null,
          (err) => {
            trace.skipped("bundle_trip", err);
            return null;
          },
        ),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), BUILD_TIMEOUT_MS)),
      ]),
    ),
  );

  const at = (sec: number) => serviceSecToIso(ctx.serviceMidnightMs, sec);
  const cards: Card[] = [];
  specs.forEach((s, i) => {
    const t = trips[i];
    if (!t) return;
    const board = { name: t.board_stop_name, lat: t.board_lat, lon: t.board_lon, stop_id: t.board_stop };
    const transfer = { name: t.transfer_name, lat: t.transfer_lat, lon: t.transfer_lon, stop_id: s.row.transfer_stop };
    const alight = { name: t.alight_stop_name, lat: t.alight_lat, lon: t.alight_lon, stop_id: t.alight_stop };
    const boardMs = ctx.serviceMidnightMs + t.board_dep_sec * 1000;
    // Leave in time to walk to the stop, but never before the query time.
    const leaveMs = Math.max(ctx.queryMs, boardMs - walkSeconds(ctx.from.lat, ctx.from.lon, board.lat, board.lon) * 1000);
    const egress = walkSeconds(alight.lat, alight.lon, ctx.to.lat, ctx.to.lon);
    const legs: Leg[] = [
      { mode: "WALK", from: { name: "", lat: ctx.from.lat, lon: ctx.from.lon }, to: board,
        start_time: isoOf(leaveMs), end_time: at(t.board_dep_sec), duration_seconds: Math.round((boardMs - leaveMs) / 1000) },
      { mode: "BUS", from: board, to: transfer, start_time: at(t.board_dep_sec), end_time: at(t.transfer_arr_sec),
        duration_seconds: Math.max(0, t.transfer_arr_sec - t.board_dep_sec),
        route_short_name: t.board_short, route_id: t.board_route, headsign: t.board_headsign ?? undefined },
      { mode: "BUS", from: transfer, to: alight, start_time: at(t.dest_board_sec), end_time: at(t.alight_arr_sec),
        duration_seconds: Math.max(0, t.alight_arr_sec - t.dest_board_sec),
        route_short_name: s.row.dest_short_name, route_id: s.row.dest_route_id, headsign: t.dest_headsign ?? undefined },
      { mode: "WALK", from: alight, to: { name: "Destination", lat: ctx.to.lat, lon: ctx.to.lon },
        start_time: at(t.alight_arr_sec), end_time: at(t.alight_arr_sec + egress), duration_seconds: egress },
    ];
    const endMs = ctx.serviceMidnightMs + (t.alight_arr_sec + egress) * 1000;
    const idx = ctx.itineraries.push({
      duration_seconds: Math.round((endMs - leaveMs) / 1000),
      start_time: legs[0].start_time,
      end_time: isoOf(endMs),
      transfers: 1,
      legs,
    }) - 1;
    cards.push({
      key: `BUNDLE:${s.row.board_parent}>${s.row.transfer_stop}>${s.row.dest_route_id}`,
      kind: "bundle",
      mode_pattern: "BUS-BUS",
      transfers: 1,
      itinerary: idx,
      variants: [idx],
      combined_headway_sec: s.combinedHeadway,
      first_wait_sec: s.waitSec,
      transfer_stop: s.row.transfer_stop,
      gc: 0,
      slots: [
        { mode: "BUS", from_name: board.name, to_name: transfer.name, from_stop_id: board.stop_id, to_stop_id: transfer.stop_id,
          lines: s.members.map((m) => ({ route_short_name: m.route_short_name, route_id: m.route_id, headsign: t.board_headsign ?? undefined })) },
        { mode: "BUS", from_name: transfer.name, to_name: alight.name, from_stop_id: transfer.stop_id, to_stop_id: alight.stop_id,
          lines: [{ route_short_name: s.row.dest_short_name, route_id: s.row.dest_route_id, headsign: t.dest_headsign ?? undefined }] },
      ],
    });
  });
  return { cards, routeIds };
}
