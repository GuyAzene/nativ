// The timetable for one answer, read from the database's clean schema in a
// few batched queries and kept in memory: every run between two stops in a
// time window, and the stops of a run. The cards read their lines and times
// from it (cards.ts), and the change stops their choices (changes.ts).

import { SQL } from "bun";
import type { Leg, Place } from "./search";

export const db = new SQL(process.env.NATIV_DB ?? "postgres://nativ:nativ@127.0.0.1:5433/nativ");

// One run from stop a to stop b. Times are seconds after midnight of the
// asked day in Israel; a run that started the day before has them earlier.
export type Run = { trip: string; line: string; sign: string; leaves: number; arrives: number };

// One stop of a run, times in seconds after midnight of the day the run
// starts (as the timetable has them).
export type RunStop = { stop: number; place: Place; arrives: number; leaves: number; board: boolean; alight: boolean };

// MoT's ids inside MOTIS's: stop "il_123" is 123, run "20261209_09:20_il_<trip_id>" is <trip_id>.
export const stopOf = (p: Place): number | null => (p.stopId && /^il_\d+$/.test(p.stopId) ? Number(p.stopId.slice(3)) : null);
export const runOf = (l: Leg): string => String(l.tripId).replace(/^\d{8}_\d\d:\d\d_il_/, "");

export class Timetable {
  readonly day: string; // the asked day in Israel, "2026-12-09"
  private readonly midnight: number; // its midnight, epoch ms
  private pairs = new Map<string, { from: number; to: number; runs: Run[] }>();
  private runs = new Map<string, RunStop[]>();

  constructor(at: Date) {
    const { day, seconds } = israelDay(at.toISOString());
    this.day = day;
    this.midnight = at.getTime() - seconds * 1000;
  }

  // An ISO time as seconds after the asked day's midnight, and back.
  sec = (iso: string) => Math.round((Date.parse(iso) - this.midnight) / 1000);
  iso = (sec: number) => new Date(this.midnight + sec * 1000).toISOString().replace(".000Z", "Z");

  // Runs from stop a to stop b leaving a in [from, to), by leaving time.
  // Only a window that loadPairs read.
  pair(a: number, b: number, from: number, to: number): Run[] {
    const p = this.pairs.get(`${a}>${b}`);
    if (!p) return [];
    if (from < p.from || to > p.to) throw new Error(`stops ${a}>${b}: asked ${from}-${to}, read ${p.from}-${p.to}`);
    return p.runs.filter((r) => r.leaves >= from && r.leaves < to);
  }

  // Reads the runs for many pairs of stops in one query. Runs of the asked
  // day, and of the day before that are still going (their times are past
  // 24:00 on that day).
  async loadPairs(asks: { a: number; b: number; from: number; to: number }[]) {
    const want = new Map<string, { a: number; b: number; from: number; to: number }>();
    for (const x of asks) {
      const k = `${x.a}>${x.b}`, w = want.get(k);
      if (!w) want.set(k, { ...x });
      else { w.from = Math.min(w.from, x.from); w.to = Math.max(w.to, x.to); }
    }
    const todo: { a: number; b: number; from: number; to: number }[] = [];
    for (const [k, w] of want) {
      const p = this.pairs.get(k);
      if (p && p.from <= w.from && p.to >= w.to) continue;
      todo.push({ a: w.a, b: w.b, from: Math.min(w.from, p?.from ?? w.from), to: Math.max(w.to, p?.to ?? w.to) });
    }
    if (!todo.length) return;
    // A line is its catalog code (מק"ט) plus direction, so all its variants
    // count as one. Trains have no catalog code: each train route is its own line.
    const rows: { a: number; b: number; trip_id: string; line: string; sign: string; leaves: number; arrives: number }[] = await db`
      select x.a, x.b, s.trip_id, coalesce(r.catalog_code || '-' || r.direction, 'route ' || r.route_id) as line,
             coalesce(r.sign, '') as sign, s.departure - y.back as leaves, e.arrival - y.back as arrives
      from jsonb_to_recordset(${JSON.stringify(todo)}::text::jsonb) as x(a int, b int, "from" int, "to" int)
      cross join (values (0), (86400)) as y(back)
      join clean.stop_times s on s.stop_id = x.a and s.departure >= x."from" + y.back and s.departure < x."to" + y.back and s.can_board
      join clean.stop_times e on e.trip_id = s.trip_id and e.seq > s.seq and e.stop_id = x.b and e.can_alight
      join clean.trips t on t.trip_id = s.trip_id
      join clean.service_days d on d.service_id = t.service_id and d.day = ${this.day}::date - y.back / 86400
      join clean.routes r on r.route_id = t.route_id
      order by leaves, s.trip_id`;
    for (const x of todo) this.pairs.set(`${x.a}>${x.b}`, { from: x.from, to: x.to, runs: [] });
    for (const r of rows) this.pairs.get(`${r.a}>${r.b}`)!.runs.push({ trip: r.trip_id, line: r.line, sign: r.sign, leaves: r.leaves, arrives: r.arrives });
  }

  // The stops of a run, in order. Only runs that loadRuns read.
  run(trip: string): RunStop[] | undefined {
    return this.runs.get(trip);
  }

  async loadRuns(trips: string[]) {
    const todo = [...new Set(trips)].filter((t) => !this.runs.has(t));
    if (!todo.length) return;
    const rows: { trip_id: string; stop_id: number; name: string; lat: number; lon: number; arrival: number; departure: number; can_board: boolean; can_alight: boolean }[] =
      await db`
        select st.trip_id, st.stop_id, s.name, s.lat, s.lon, st.arrival, st.departure, st.can_board, st.can_alight
        from clean.stop_times st join clean.stops s on s.stop_id = st.stop_id
        where st.trip_id = any(${todo}::text[])
        order by st.trip_id, st.seq`;
    for (const t of todo) this.runs.set(t, []);
    for (const r of rows)
      this.runs.get(r.trip_id)!.push({
        stop: r.stop_id,
        place: { name: r.name, stopId: `il_${r.stop_id}`, lat: r.lat, lon: r.lon },
        arrives: r.arrival,
        leaves: r.departure,
        board: r.can_board,
        alight: r.can_alight,
      });
  }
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
