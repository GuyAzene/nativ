// The cards for one trip: MOTIS's journeys (search.ts), the lines that work
// for each ride (lines.ts), then the choosing (choose.ts).
//
//   bun plan/src/plan.ts 32.0716,34.7925 32.1093,34.8380 "2026-12-09 09:00"
//
// Needs MOTIS and the database running (README.md at the root).

import { search, ridesOf, STREET } from "./search";
import { linesFor, db } from "./lines";
import { choose, type Card } from "./choose";

export type { Card };

export async function plan(from: [number, number], to: [number, number], at: Date): Promise<Card[]> {
  const journeys = await search(from, to, at);
  const lines = await linesFor(journeys.flatMap(ridesOf));
  return choose(journeys, lines, at);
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
  const [from, to, when] = process.argv.slice(2);
  if (!from || !to || !when) {
    console.error('usage: bun plan/src/plan.ts <lat,lon> <lat,lon> "YYYY-MM-DD HH:MM"');
    process.exit(1);
  }
  const point = (s: string) => s.split(",").map(Number) as [number, number];
  const started = performance.now();
  const cards = await plan(point(from), point(to), israelTime(when));
  for (const c of cards) {
    const j = c.journey;
    const rides = ridesOf(j).map((l, i) => (c.lines[i].length ? c.lines[i].slice(0, 4).join("/") : l.mode.toLowerCase()));
    const walk = Math.round(j.legs.filter((l) => STREET.has(l.mode)).reduce((s, l) => s + l.duration, 0) / 60);
    console.log(`${clock(j.startTime)}-${clock(j.endTime)}  ${rides.join(" > ")}  (walk ${walk} min, cost ${c.cost.toFixed(0)})`);
  }
  console.log(`${cards.length} cards in ${((performance.now() - started) / 1000).toFixed(2)} s`);
  await db.end();
}
