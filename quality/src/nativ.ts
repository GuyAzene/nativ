// Asks a running Nativ API for every test trip and saves the answers in the
// same shape as the Moovit/Google captures.
//
//   bun quality/src/nativ.ts                     uses http://localhost:3000
//   NATIV_API=http://localhost:3100 bun quality/src/nativ.ts mychange
//
// Writes quality/captures/<date>.<label>.jsonl (one line per trip); the label
// is the first argument, "nativ" when left out. Score it with
// `bun quality/src/report.ts <label>`, or compare two runs with
// `bun quality/src/compare.ts <before> <after>`.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadTrips, departureMs } from "./trips";
import type { Mode, Option, Ride } from "./option";

const API = process.env.NATIV_API ?? "http://localhost:3000";
const LABEL = process.argv[2] ?? "nativ";

const MODES: Record<string, Mode> = {
  BUS: "bus",
  RAIL: "rail",
  TRAM: "lightrail",
  SUBWAY: "lightrail",
  MONORAIL: "lightrail",
  FUNICULAR: "lightrail", // Haifa Carmelit
  CABLE_CAR: "lightrail",
};

const israelTime = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });

// Turn one /plan response into options. Each card the app would show becomes
// one option: its lines come from the card, its timings and stops from the
// card's representative itinerary.
export function toOptions(plan: any): Option[] {
  return plan.cards.map((card: any) => {
    const itinerary = plan.itineraries[card.representative_idx];
    const rideLegs = itinerary.legs.filter((l: any) => l.mode !== "WALK");
    const rides: Ride[] = card.transit_slots.map((slot: any, i: number) => {
      const leg = rideLegs[i];
      const headways = slot.lines.map((l: any) => l.headway_seconds).filter((h: any) => h > 0);
      const mode = MODES[slot.mode] ?? "other";
      return {
        mode,
        lines: mode === "bus" ? slot.lines.map((l: any) => l.route_short_name) : [],
        minutes: leg ? Math.round(leg.duration_seconds / 60) : undefined,
        from: leg && { name: leg.from.name, lat: leg.from.lat, lon: leg.from.lon },
        to: leg && { name: leg.to.name, lat: leg.to.lat, lon: leg.to.lon },
        everyMinutes: headways.length ? Math.round(Math.min(...headways) / 60) : undefined,
      };
    });
    const walkSeconds = itinerary.legs
      .filter((l: any) => l.mode === "WALK")
      .reduce((sum: number, l: any) => sum + l.duration_seconds, 0);
    return {
      app: "nativ",
      leave: israelTime(itinerary.start_time),
      arrive: israelTime(itinerary.end_time),
      minutes: Math.round(itinerary.duration_seconds / 60),
      rides,
      walkMinutes: Math.round(walkSeconds / 60),
    } satisfies Option;
  });
}

if (import.meta.main) {
  const trips = loadTrips();
  const lines: string[] = [];
  for (const trip of trips) {
    const started = performance.now();
    const res = await fetch(`${API}/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: { lat: trip.from[0], lon: trip.from[1] },
        to: { lat: trip.to[0], lon: trip.to[1] },
        time: new Date(departureMs(trip)).toISOString(),
      }),
    });
    const seconds = (performance.now() - started) / 1000;
    const options = res.ok ? toOptions(await res.json()) : [];
    console.log(`${trip.id.padEnd(22)} ${String(options.length).padStart(2)} cards  ${seconds.toFixed(1)}s${res.ok ? "" : "  HTTP " + res.status}`);
    lines.push(JSON.stringify({ trip: trip.id, app: "nativ", seconds: Number(seconds.toFixed(2)), options }));
  }
  const file = join(import.meta.dir, "..", "captures", `${trips[0].date}.${LABEL}.jsonl`);
  writeFileSync(file, lines.join("\n") + "\n");
  console.log(`saved ${file}`);
}
