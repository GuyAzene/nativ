// Which lines work for a ride, read from the timetable (the database's clean
// schema). A card shows them all, like Moovit's "47/48": the rider takes
// whichever comes first.
//
// A line works for a ride from stop A to stop B when one of its runs boards
// at A in the hour after the ride leaves and later lets riders off at B.
// Lines are taken fastest first, and a slower line joins only while its ride
// is shorter than the wait for the lines already in plus their average ride
// (Spiess and Florian, 1989, "attractive lines", with the wait at half the
// time between runs). So a line that crawls the long way round is left out.
//
// A line is its catalog code (מק"ט) plus direction, so all its variants count
// as one. Trains have no catalog code: each train route is its own line.

import { SQL } from "bun";
import type { Leg } from "./search";

export const db = new SQL(process.env.NATIV_DB ?? "postgres://nativ:nativ@127.0.0.1:5433/nativ");

// Per ride: line ids (the ridden line first) and the signs to show.
export type RideLines = { lines: string[]; signs: string[] };

export const rideKey = (l: Leg) => `${l.from.stopId}>${l.to.stopId}@${l.startTime}`;
const motisId = (id?: string) => (id && /^il_\d+$/.test(id) ? Number(id.slice(3)) : null);

export async function linesFor(rides: Leg[]): Promise<Map<string, RideLines>> {
  // One row per ride and service day. A run that started yesterday and is
  // still going after midnight has times past 24:00 on yesterday's day.
  const asks: { k: number; a: number; b: number; day: string; dep: number }[] = [];
  const keys = [...new Set(rides.map(rideKey))];
  const byKey = new Map(rides.map((l) => [rideKey(l), l]));
  keys.forEach((key, k) => {
    const l = byKey.get(key)!;
    const a = motisId(l.from.stopId), b = motisId(l.to.stopId);
    if (a == null || b == null) return;
    const { day, seconds } = israelDay(l.startTime);
    asks.push({ k, a, b, day, dep: seconds });
    asks.push({ k, a, b, day: dayBefore(day), dep: seconds + 86400 });
  });

  const rows: { k: number; route_id: number; line: string; sign: string | null; departure: number; arrival: number }[] = asks.length
    ? await db`
        select x.k, r.route_id, coalesce(r.catalog_code || '-' || r.direction, 'route ' || r.route_id) as line,
               r.sign, a.departure, b.arrival
        from jsonb_to_recordset(${JSON.stringify(asks)}::text::jsonb) as x(k int, a int, b int, day date, dep int)
        join clean.stop_times a on a.stop_id = x.a and a.departure >= x.dep and a.departure < x.dep + 3600 and a.can_board
        join clean.stop_times b on b.trip_id = a.trip_id and b.seq > a.seq and b.stop_id = x.b and b.can_alight
        join clean.trips t on t.trip_id = a.trip_id
        join clean.service_days d on d.service_id = t.service_id and d.day = x.day
        join clean.routes r on r.route_id = t.route_id`
    : [];

  const out = new Map<string, RideLines>();
  keys.forEach((key, k) => {
    const leg = byKey.get(key)!;
    const runs = rows.filter((r) => r.k === k);
    const ridden = runs.find((r) => r.route_id === motisId(leg.routeId));
    const riddenLine = ridden?.line ?? `route ${motisId(leg.routeId)}`;
    const attractive = attractiveLines(runs);
    const lines = [riddenLine, ...attractive.map((l) => l.line).filter((l) => l !== riddenLine)];
    const signs = [leg.routeShortName, ...attractive.filter((l) => l.line !== riddenLine).map((l) => l.sign)];
    out.set(key, { lines, signs: [...new Set(signs.filter((s): s is string => !!s))] });
  });
  return out;
}

// Spiess and Florian's rule. Each line: runs per minute f, typical ride c
// (the median). Sorted by c, a line joins while c < (0.5 + Σf·c) / Σf, the
// expected wait plus ride of the lines already in.
function attractiveLines(runs: { line: string; sign: string | null; departure: number; arrival: number }[]) {
  const byLine = new Map<string, { sign: string | null; rides: number[] }>();
  for (const r of runs) {
    const x = byLine.get(r.line) ?? { sign: r.sign, rides: [] };
    x.rides.push((r.arrival - r.departure) / 60);
    byLine.set(r.line, x);
  }
  const lines = [...byLine.entries()]
    .map(([line, x]) => ({ line, sign: x.sign, f: x.rides.length / 60, c: x.rides.sort((p, q) => p - q)[x.rides.length >> 1] }))
    .sort((p, q) => p.c - q.c);
  const set: typeof lines = [];
  let F = 0, FC = 0;
  for (const l of lines) {
    if (set.length && l.c >= (0.5 + FC) / F) break;
    set.push(l);
    F += l.f;
    FC += l.f * l.c;
  }
  return set;
}

// "2026-12-09T07:02:00Z" -> the date in Israel and seconds after its midnight.
function israelDay(iso: string): { day: string; seconds: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jerusalem",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]),
  );
  return { day: `${p.year}-${p.month}-${p.day}`, seconds: +p.hour * 3600 + +p.minute * 60 + +p.second };
}

const dayBefore = (day: string) => new Date(Date.parse(`${day}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
