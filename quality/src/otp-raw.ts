// What OpenTripPlanner says on its own, with none of Nativ's curation: the
// first CARDS itineraries in OTP's own order, one card each. Saved like a
// Nativ run, so report.ts and compare.ts can score it.
//
//   OTP_URL=http://localhost:8182 bun quality/src/otp-raw.ts      -> captures/<date>.otp-raw.jsonl
//
// Same query as the API sends (apps/api/src/otp.ts), same router config.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadTrips, departureMs } from "./trips";
import type { Mode, Option, Ride } from "./option";

const OTP = process.env.OTP_URL ?? "http://localhost:8082";
const CARDS = 6; // the API shows at most 6 cards too

const MODES: Record<string, Mode> = { BUS: "bus", RAIL: "rail", TRAM: "lightrail", SUBWAY: "lightrail", FUNICULAR: "lightrail", GONDOLA: "lightrail" };

const israel = (ms: number) =>
  new Date(ms).toLocaleString("en-GB", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });

const trips = loadTrips();
const out: string[] = [];
for (const trip of trips) {
  const [d, t] = israel(departureMs(trip)).split(", ");
  const [dd, mm, yyyy] = d.split("/");
  const query = `{ plan(from:{lat:${trip.from[0]},lon:${trip.from[1]}}, to:{lat:${trip.to[0]},lon:${trip.to[1]}},
    date:"${yyyy}-${mm}-${dd}", time:"${t}", numItineraries:24, transportModes:[{mode:WALK},{mode:TRANSIT}]) {
    itineraries { duration startTime endTime legs { mode duration route { shortName }
      from { name lat lon } to { name lat lon } } } } }`;
  const started = performance.now();
  const res = await fetch(`${OTP}/otp/routers/default/index/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const seconds = (performance.now() - started) / 1000;
  const json: any = await res.json();
  const options: Option[] = (json.data?.plan?.itineraries ?? []).slice(0, CARDS).map((it: any) => {
    const rides: Ride[] = it.legs
      .filter((l: any) => l.mode !== "WALK")
      .map((l: any) => {
        const mode = MODES[l.mode] ?? "other";
        return {
          mode,
          lines: mode === "bus" && l.route?.shortName ? [l.route.shortName] : [],
          minutes: Math.round(l.duration / 60),
          from: { name: l.from.name, lat: l.from.lat, lon: l.from.lon },
          to: { name: l.to.name, lat: l.to.lat, lon: l.to.lon },
        };
      });
    const walk = it.legs.filter((l: any) => l.mode === "WALK").reduce((s: number, l: any) => s + l.duration, 0);
    return { app: "nativ", leave: hhmm(it.startTime), arrive: hhmm(it.endTime), minutes: Math.round(it.duration / 60), rides, walkMinutes: Math.round(walk / 60) };
  });
  console.log(`${trip.id.padEnd(22)} ${String(options.length).padStart(2)} cards  ${seconds.toFixed(1)}s`);
  out.push(JSON.stringify({ trip: trip.id, app: "nativ", seconds: Number(seconds.toFixed(2)), options }));
}
const file = join(import.meta.dir, "..", "captures", `${trips[0].date}.otp-raw.jsonl`);
writeFileSync(file, out.join("\n") + "\n");
console.log(`saved ${file}`);
