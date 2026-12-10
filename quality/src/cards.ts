// Runs Nativ's routing (plan/) on every test trip and saves the cards in the
// same shape as the Moovit/Google captures, so they are scored the same way.
// Needs MOTIS and the database running.
//
//   bun quality/src/cards.ts mychange
//
// Writes quality/captures/<date>.<label>.jsonl.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadTrips, departureMs } from "./trips";
import { root } from "./score";
import { toOption } from "./motis";
import { plan } from "../../plan/src/plan";
import { db } from "../../plan/src/timetable";

const LABEL = process.argv[2] ?? "cards";
const trips = loadTrips();
const date = trips[0].date;
const lines: string[] = [];
for (const trip of trips) {
  const at = new Date(departureMs(trip));
  const started = performance.now();
  const cards = await plan(trip.from, trip.to, at);
  const seconds = (performance.now() - started) / 1000;
  const options = cards.map((c) => toOption(c.journey, at.getTime(), c.rides.map((r) => [...new Set(r.lines.map((l) => l.sign).filter(Boolean))])));
  console.log(`${trip.id.padEnd(22)} ${String(cards.length).padStart(2)} cards  ${seconds.toFixed(2)}s`);
  lines.push(JSON.stringify({ trip: trip.id, app: "nativ", seconds: Number(seconds.toFixed(2)), options }));
}
await db.end();
const file = join(root, "captures", `${date}.${LABEL}.jsonl`);
writeFileSync(file, lines.join("\n") + "\n");
console.log(`saved ${file}`);
