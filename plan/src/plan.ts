// The cards for one trip: MOTIS's journeys (search.ts), the pool of cards
// they make (cards.ts), then the choosing (choose.ts).
//
//   bun plan/src/plan.ts 32.0716,34.7925 32.1093,34.8380 "2026-12-09 09:00"
//   bun plan/src/plan.ts ... --pool     every card in the pool, cheapest first
//
// Needs MOTIS and the database running (README.md at the root).

import { search, STREET } from "./search";
import { cardsOf, type Shown } from "./cards";
import { choose, cost } from "./choose";
import { db } from "./timetable";

export type { Shown };

export async function plan(from: [number, number], to: [number, number], at: Date): Promise<Shown[]> {
  const journeys = await search(from, to, at);
  const pool = await cardsOf(journeys, at);
  return choose(pool, at);
}

// "2026-12-09 09:00", Israel time -> the moment.
export function israelTime(text: string): Date {
  const [day, hhmm] = text.trim().split(/[ T]/);
  for (const offset of ["+02:00", "+03:00"]) {
    const at = new Date(`${day}T${hhmm}:00${offset}`);
    if (clock(at.toISOString()) === hhmm) return at;
  }
  throw new Error(`not a time in Israel: ${text}`);
}

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });

if (import.meta.main) {
  const [from, to, when, flag] = process.argv.slice(2);
  if (!from || !to || !when) {
    console.error('usage: bun plan/src/plan.ts <lat,lon> <lat,lon> "YYYY-MM-DD HH:MM"');
    process.exit(1);
  }
  const point = (s: string) => s.split(",").map(Number) as [number, number];
  if (flag === "--pool") {
    // What the choosing chooses from: each card's cheapest journey.
    const at = israelTime(when);
    const pool = await cardsOf(await search(point(from), point(to), at), at);
    const rows = pool.map((c) => ({ c, best: Math.min(...c.journeys.map(cost)) })).sort((a, b) => a.best - b.best);
    for (const { c, best } of rows) {
      const j = c.journeys[0];
      const rides = c.rides.map((r) => `${[...new Set(r.lines.flatMap((l) => l.signs))].join("/") || r.mode.toLowerCase()} (${r.from.name} > ${r.to.name})`);
      console.log(`${best.toFixed(0).padStart(4)}  ${String(c.journeys.length).padStart(2)} journeys  ${clock(j.startTime)}-${clock(j.endTime)}  ${rides.join(" > ")}`);
    }
    console.log(`${pool.length} cards in the pool`);
    await db.end();
    process.exit(0);
  }
  const started = performance.now();
  const cards = await plan(point(from), point(to), israelTime(when));
  const seconds = (performance.now() - started) / 1000;
  for (const c of cards) {
    const j = c.journey;
    const walk = Math.round(j.legs.filter((l) => STREET.has(l.mode)).reduce((s, l) => s + l.duration, 0) / 60);
    const signs = c.rides.map((r) => [...new Set(r.lines.map((l) => l.sign).filter(Boolean))].join("/") || r.mode.toLowerCase());
    console.log(`${clock(j.startTime)}-${clock(j.endTime)}  ${signs.join(" > ")}  (walk ${walk} min, cost ${c.cost.toFixed(0)})`);
    for (const r of c.rides) {
      console.log(`    ${r.from.name} > ${r.to.name}`);
      for (const l of r.lines) console.log(`      ${(l.sign || r.mode.toLowerCase()).padEnd(6)} ${l.times.map(clock).join(" ") || "-"}`);
    }
  }
  console.log(`${cards.length} cards in ${seconds.toFixed(2)} s`);
  await db.end();
}
