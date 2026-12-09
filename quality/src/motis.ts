// Asks a MOTIS server for every test trip and saves the answers in the same
// shape as the Moovit/Google captures, so MOTIS's journeys are scored the same
// way. By default it asks Nativ's own MOTIS (motis/, http://127.0.0.1:8090).
//
//   bun quality/src/motis.ts mychange
//   bun quality/src/motis.ts mychange maxPostTransitTime=900   one option changed
//   bun quality/src/motis.ts mychange --dry      prints the requests, sends nothing
//   bun quality/src/motis.ts mychange --saved    re-reads the saved answers, sends nothing
//   MOTIS_API=https://api.transitous.org MOTIS_UA="..." bun quality/src/motis.ts transitous
//
// The first argument is the run's label. Every search sends Nativ's search
// options (SEARCH below); any `name=value` after the label overrides one or
// adds another (see MOTIS's openapi.yaml for the options).
// Writes quality/captures/<date>.<label>.jsonl, and keeps every raw answer in
// data/quality/<date>.<label>/ so it can be read again without asking again.
//
// Transitous (public MOTIS on MoT's feed) has rules
// (https://transitous.org/api/): every request names the client and a way to
// contact its author (MOTIS_UA), and no more than about 720 trip searches a
// day. Requests to any server but this Mac go one at a time, a second apart.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadTrips, departureMs } from "./trips";
import { readLines, sameRoute, root } from "./score";
import { clock, type Mode, type Option, type Ride } from "./option";

const API = process.env.MOTIS_API ?? "http://127.0.0.1:8090";
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(API);
const UA = process.env.MOTIS_UA ?? (LOCAL ? "nativ-quality/1" : undefined);
const PLAN_PATH = process.env.MOTIS_PLAN_PATH ?? "/api/v6/plan";
const args = process.argv.slice(2);
const dry = args.includes("--dry");
const saved = args.includes("--saved");
const LABEL = args.find((a) => !a.includes("=") && !a.startsWith("--")) ?? "motis";
const extra = args.filter((a) => a.includes("=")).map((a) => a.split(/=(.*)/s).slice(0, 2) as [string, string]);

// The options MOTIS alone is scored with. Nativ's own searches, and the
// choosing on top of them, are in plan/ (scored with cards.ts).
const SEARCH: Record<string, string> = {
  // Changes between stops follow the streets (motis/config.yml builds them).
  // Without it they are straight lines of at most 100 m.
  useRoutedTransfers: "true",
  // The walk to the first stop and from the last one: up to 20 min (MOTIS's
  // default is 15). Riders do walk that far: Moovit and Google both show the
  // 18-min walk from the Sira interchange stop to Herzliya Pituah.
  maxPreTransitTime: "1200",
  maxPostTransitTime: "1200",
  // Up to 5 other connections that could replace each ride. MOTIS includes
  // ones from other stops; toOption keeps only other lines between the same
  // two stops, like Moovit's "47/48".
  numLegAlternatives: "5",
};

// MOTIS's modes, in the comparison's four kinds. Carmelit and the cable car
// count as light rail, as in nativ.ts.
const MODES: Record<string, Mode> = {
  BUS: "bus",
  COACH: "bus",
  RAIL: "rail",
  HIGHSPEED_RAIL: "rail",
  LONG_DISTANCE: "rail",
  NIGHT_RAIL: "rail",
  REGIONAL_FAST_RAIL: "rail",
  REGIONAL_RAIL: "rail",
  SUBURBAN: "rail",
  TRAM: "lightrail",
  SUBWAY: "lightrail",
  METRO: "lightrail",
  FUNICULAR: "lightrail",
  CABLE_CAR: "lightrail",
  AERIAL_LIFT: "lightrail",
};
const STREET = new Set(["WALK", "BIKE", "RENTAL", "CAR", "CAR_PARKING", "CAR_DROPOFF"]);

const israelTime = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });

// One MOTIS itinerary as one option. A bus ride lists its own line plus the
// other lines between the same two stops, like Moovit's "47/48". They come
// from MOTIS's alternatives for the ride (only when the request asks for
// numLegAlternatives). MOTIS's alternatives are any connection that fits the
// rest of the journey: some board at another stop after a long walk, some
// would mean leaving home before the asked time. Those are left out, so a
// card never names a line the rider can't take from where it says.
// `cardLines`, when given, are the lines per ride instead (plan/'s cards).
export function toOption(it: any, askedMs: number, cardLines?: string[][]): Option {
  const rides: Ride[] = it.legs
    .filter((l: any) => !STREET.has(l.mode))
    .map((leg: any, i: number) => {
      const mode = MODES[leg.mode] ?? "other";
      if (cardLines) {
        return {
          mode,
          lines: mode === "bus" ? cardLines[i] : [],
          minutes: Math.round(leg.duration / 60),
          from: { name: leg.from.name, lat: leg.from.lat, lon: leg.from.lon },
          to: { name: leg.to.name, lat: leg.to.lat, lon: leg.to.lon },
        };
      }
      const alternatives = (leg.alternatives ?? [])
        .filter((a: any[]) => Date.parse(a[0].startTime) >= askedMs)
        .map((a: any[]) => a.find((l) => !STREET.has(l.mode)))
        .filter((a: any) => a && a.from.stopId === leg.from.stopId && a.to.stopId === leg.to.stopId);
      const lines = [leg, ...alternatives].map((l: any) => l.routeShortName).filter(Boolean);
      return {
        mode,
        lines: mode === "bus" ? [...new Set<string>(lines)] : [],
        minutes: Math.round(leg.duration / 60),
        from: { name: leg.from.name, lat: leg.from.lat, lon: leg.from.lon },
        to: { name: leg.to.name, lat: leg.to.lat, lon: leg.to.lon },
      };
    });
  const walkSeconds = it.legs.filter((l: any) => l.mode === "WALK").reduce((s: number, l: any) => s + l.duration, 0);
  return {
    app: "nativ",
    leave: israelTime(it.startTime),
    arrive: israelTime(it.endTime),
    minutes: Math.round(it.duration / 60),
    rides,
    walkMinutes: Math.round(walkSeconds / 60),
  };
}

// Later departures of the same route go on the same card, not a new one
// (Guy, 2026-12-02). The card keeps the times of the one that arrives first,
// and the lines of all of them.
function oneCardPerRoute(options: Option[]): Option[] {
  const byArrival = [...options].sort((a, b) => clock(a.arrive) - clock(b.arrive) || clock(b.leave) - clock(a.leave));
  const cards: Option[] = [];
  for (const o of byArrival) {
    const card = cards.find((c) => sameRoute(c, o));
    if (!card) {
      cards.push(structuredClone(o));
      continue;
    }
    card.rides.forEach((r, i) => (r.lines = [...new Set([...r.lines, ...o.rides[i].lines])]));
  }
  return cards;
}

if (import.meta.main) {
  const trips = loadTrips();
  const date = trips[0].date;
  const rawDir = join(root, "..", "data", "quality", `${date}.${LABEL}`);
  if (saved) {
    // Keep the timings measured when the answers were fetched.
    const capture = join(root, "captures", `${date}.${LABEL}.jsonl`);
    const seconds = new Map<string, number>();
    if (existsSync(capture)) for (const l of readLines(capture)) seconds.set(JSON.parse(l).trip, JSON.parse(l).seconds);
    const lines = trips.map((trip) => {
      const file = join(rawDir, `${trip.id}.json`);
      const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).itineraries.map((it: any) => toOption(it, departureMs(trip))) : [];
      return JSON.stringify({ trip: trip.id, app: "nativ", seconds: seconds.get(trip.id), journeys: all.length, options: oneCardPerRoute(all) });
    });
    writeFileSync(capture, lines.join("\n") + "\n");
    console.log(`rebuilt ${date}.${LABEL}.jsonl from ${rawDir}`);
    process.exit(0);
  }
  if (!dry && !UA) throw new Error('set MOTIS_UA: client name, version and a contact, e.g. "nativ-quality/1 (https://...)"');
  if (!dry) mkdirSync(rawDir, { recursive: true });

  const lines: string[] = [];
  for (const trip of trips) {
    const params = new URLSearchParams({
      fromPlace: `${trip.from[0]},${trip.from[1]}`,
      toPlace: `${trip.to[0]},${trip.to[1]}`,
      time: new Date(departureMs(trip)).toISOString(),
      ...SEARCH,
    });
    for (const [k, v] of extra) params.set(k, v);
    const url = `${API}${PLAN_PATH}?${params}`;
    if (dry) {
      console.log(url);
      continue;
    }

    const started = performance.now();
    const res = await fetch(url, { headers: { "user-agent": UA!, accept: "application/json" } });
    const seconds = (performance.now() - started) / 1000;
    const body = res.ok ? await res.json() : null;
    if (body) writeFileSync(join(rawDir, `${trip.id}.json`), JSON.stringify(body));
    const all = (body?.itineraries ?? []).map((it: any) => toOption(it, departureMs(trip)));
    const options = oneCardPerRoute(all);
    console.log(
      `${trip.id.padEnd(22)} ${String(all.length).padStart(2)} journeys, ${String(options.length).padStart(2)} cards  ${seconds.toFixed(1)}s` +
        (res.ok ? "" : `  HTTP ${res.status} ${(await res.text()).slice(0, 200)}`),
    );
    lines.push(JSON.stringify({ trip: trip.id, app: "nativ", seconds: Number(seconds.toFixed(2)), journeys: all.length, options }));
    if (!LOCAL) await Bun.sleep(1000);
  }
  if (dry) process.exit(0);
  const file = join(root, "captures", `${date}.${LABEL}.jsonl`);
  writeFileSync(file, lines.join("\n") + "\n");
  console.log(`saved ${file}`);
}
