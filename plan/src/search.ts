// The journey search: MOTIS (motis/) asked twice for one trip. Nativ then
// chooses the cards from everything that comes back (choose.ts).

export const MOTIS_API = process.env.MOTIS_API ?? "http://127.0.0.1:8090";

// A MOTIS journey, only the fields Nativ reads. MOTIS's openapi.yaml has the
// rest. Times are UTC ISO strings, durations seconds.
export type Place = { name: string; stopId?: string; lat: number; lon: number };
export type Leg = {
  mode: string; // WALK, BUS, RAIL, TRAM, ...
  from: Place;
  to: Place;
  startTime: string;
  endTime: string;
  duration: number;
  tripId?: string; // "il_<date>_<time>_il_<MoT trip_id>": one run of a vehicle
  routeId?: string; // "il_<MoT route_id>"
  routeShortName?: string; // the sign on the vehicle
};
export type Journey = { startTime: string; endTime: string; duration: number; legs: Leg[] };

export const STREET = new Set(["WALK", "BIKE", "RENTAL", "CAR", "CAR_PARKING", "CAR_DROPOFF"]);
export const ridesOf = (j: Journey) => j.legs.filter((l) => !STREET.has(l.mode));

// Sent with every search, each with its reason.
const OPTIONS: Record<string, string> = {
  // Changes between stops follow the streets (motis/config.yml builds them).
  // Without it they are straight lines of at most 100 m, and real changes
  // disappear, like a bus on Namir to Tel Aviv Center station.
  useRoutedTransfers: "true",
  // The walk to the first stop and from the last one: up to 20 min (MOTIS's
  // default is 15). Moovit and Google both show the 18-min walk from the
  // Sira interchange stop to Herzliya Pituah.
  maxPreTransitTime: "1200",
  maxPostTransitTime: "1200",
  // Every journey that is best on leaving later, arriving earlier or changing
  // less over the search window, about 27 per trip, instead of MOTIS's own
  // short list of about 5. Choosing is Nativ's job.
  algorithm: "RAPTOR",
};

// Journeys leaving home in the hour after the asked time. In Moovit's lists
// the first departure is rarely later.
export const WINDOW_MINUTES = 60;

// Two searches, merged:
//   - as is, with the timetable's own change times: the fastest journeys;
//   - with 2 extra minutes at every change (OpenTripPlanner's default
//     "transfer slack"): a route with a tight change hides the same kind of
//     route with a safe one, since it arrives earlier, and MOTIS keeps only
//     the best. Riders and the other apps prefer the safe change.
// Then other first rides to each journey's main ride (feeders below).
export async function search(from: [number, number], to: [number, number], at: Date): Promise<Journey[]> {
  const [asIs, safe] = await Promise.all([ask(from, to, at, {}), ask(from, to, at, { additionalTransferTime: "2" })]);
  const found = unique([...asIs, ...safe]);
  return unique([...found, ...(await feeders(from, found, at))]);
}

// Other first rides to the same main ride. For each arrival time MOTIS keeps
// only the journey that leaves home latest, so another first bus that
// catches the same train a few minutes earlier never comes back. Moovit and
// Google show several (63, 34 or 61 to the same train to Jerusalem). So for
// the longest ride of each journey with a ride before it, one more search:
// from home to where that ride boards, arriving 2 minutes before it leaves.
// Of the feeders on the same lines, the one arriving last is kept: nobody
// takes an earlier run of the same bus to wait longer.
async function feeders(from: [number, number], journeys: Journey[], at: Date): Promise<Journey[]> {
  const asked = at.getTime(), slack = 2 * 60000;
  // Journeys by their main ride; each main ride is searched once.
  const byMain = new Map<string, { main: Leg; rests: Leg[][] }>();
  for (const j of journeys) {
    if (Date.parse(j.startTime) - asked > WINDOW_MINUTES * 60000) continue;
    const rides = ridesOf(j);
    const main = rides.reduce((a, b) => (b.duration > a.duration ? b : a));
    if (main === rides[0] || !main.from.stopId) continue;
    const key = `${main.tripId}@${main.from.stopId}`;
    const group = byMain.get(key) ?? { main, rests: [] };
    group.rests.push(j.legs.slice(j.legs.indexOf(main))); // the main ride and what follows
    byMain.set(key, group);
  }
  const found = await Promise.all(
    [...byMain.values()].map(async ({ main, rests }) => {
      const boards = Date.parse(main.startTime);
      const options = await ask(from, main.from.stopId!, new Date(boards - slack), { arriveBy: "true" });
      const last = new Map<string, Journey>();
      for (const f of options) {
        if (!ridesOf(f).length || Date.parse(f.startTime) < asked || Date.parse(f.endTime) > boards - slack) continue;
        const lines = ridesOf(f).map((l) => l.routeId).join(">");
        const prev = last.get(lines);
        if (!prev || Date.parse(f.endTime) > Date.parse(prev.endTime)) last.set(lines, f);
      }
      return [...last.values()].flatMap((f) => rests.map((rest) => joined([...f.legs, ...rest])));
    }),
  );
  return found.flat();
}

const joined = (legs: Leg[]): Journey => ({
  legs,
  startTime: legs[0].startTime,
  endTime: legs[legs.length - 1].endTime,
  duration: (Date.parse(legs[legs.length - 1].endTime) - Date.parse(legs[0].startTime)) / 1000,
});

// `to` is a place or a stop id ("il_<MoT stop_id>").
async function ask(from: [number, number], to: [number, number] | string, at: Date, extra: Record<string, string>): Promise<Journey[]> {
  const params = new URLSearchParams({
    fromPlace: `${from[0]},${from[1]}`,
    toPlace: typeof to === "string" ? to : `${to[0]},${to[1]}`,
    time: at.toISOString(),
    ...OPTIONS,
    ...extra,
  });
  const res = await fetch(`${MOTIS_API}/api/v6/plan?${params}`);
  if (!res.ok) throw new Error(`MOTIS answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).itineraries ?? [];
}

// The same journey from both searches: the same runs, leaving at the same time.
function unique(journeys: Journey[]): Journey[] {
  const seen = new Map<string, Journey>();
  for (const j of journeys) {
    const key = ridesOf(j).map((l) => l.tripId).join("|") + "@" + j.startTime;
    if (!seen.has(key)) seen.set(key, j);
  }
  return [...seen.values()];
}
