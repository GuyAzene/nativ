// Which journeys become cards. The searches return about 30 journeys per
// trip; a rider wants a few different ways to go. The weights and limits
// are published ones, not tuned to the test trips; the number of cards
// follows Moovit's lists (plan/README.md has the sources and what each step
// changes on the test).

import { ridesOf, WINDOW_MINUTES, type Journey } from "./search";
import { rideKey, type RideLines } from "./lines";

export type Card = {
  journey: Journey; // the route's journey that arrives first
  lines: string[][]; // per ride, the signs that work (empty for trains)
  cost: number;
};

// Moovit shows 3.5 cards per trip on the test.
const MAX_CARDS = 4;

// The journey's cost in minutes of riding. A minute of walking counts 1.68
// (Wardman 2004, a meta-analysis of UK studies), a minute waiting at a
// change 1 (OpenTripPlanner's default), and each change 15 more (García-
// Martínez et al. 2018 measured 15 to 18). The wait before the first ride
// is left out: the rider times leaving home.
export function cost(j: Journey): number {
  const walk = j.legs.filter((l) => l.mode === "WALK").reduce((s, l) => s + l.duration, 0) / 60;
  const rides = ridesOf(j);
  const ride = rides.reduce((s, l) => s + l.duration, 0) / 60;
  const first = Date.parse(rides[0].startTime), last = Date.parse(rides[rides.length - 1].endTime);
  const walkBetween = j.legs
    .filter((l) => l.mode === "WALK" && Date.parse(l.startTime) >= first && Date.parse(l.endTime) <= last)
    .reduce((s, l) => s + l.duration, 0) / 60;
  const wait = Math.max(0, (last - first) / 60000 - ride - walkBetween);
  return 1.68 * walk + ride + wait + 15 * (rides.length - 1);
}

export function choose(journeys: Journey[], lines: Map<string, RideLines>, at: Date): Card[] {
  const asked = at.getTime();
  const candidates = journeys.filter((j) => {
    const leaves = Date.parse(j.startTime);
    return ridesOf(j).length > 0 && leaves >= asked && leaves - asked <= WINDOW_MINUTES * 60000;
  });
  // An extra change that buys nothing: another journey with fewer rides
  // leaves no earlier, arrives no later and walks no more. (MOTIS drops these
  // itself; the feeder search brings some back, since it keeps earlier first
  // rides.) A change that saves walking buys something, and the cost below
  // weighs it: Moovit shows such routes.
  const inWindow = candidates.filter(
    (j) =>
      !candidates.some(
        (k) =>
          ridesOf(k).length < ridesOf(j).length &&
          Date.parse(k.startTime) >= Date.parse(j.startTime) &&
          Date.parse(k.endTime) <= Date.parse(j.endTime) &&
          walking(k) <= walking(j),
      ),
  );
  const ranked = inWindow
    .map((j) => ({ j, c: cost(j) }))
    .sort((a, b) => a.c - b.c || Date.parse(a.j.endTime) - Date.parse(b.j.endTime));
  if (!ranked.length) return [];

  // Drop journeys far costlier than the best: over 15 min + 1.5 times its
  // cost (OpenTripPlanner's default limit has this form).
  const best = ranked[0].c;
  const kept = ranked.filter((x) => x.c <= 15 + 1.5 * best);

  const linesOf = (j: Journey) => ridesOf(j).map((l) => lines.get(rideKey(l)) ?? { lines: [l.routeId ?? ""], signs: [] });
  const picked: { j: Journey; c: number }[] = [];
  // A card stands for every departure of its route in the window.
  const departures = (p: { j: Journey }) => inWindow.filter((j) => sameRoute(j, p.j, linesOf));
  for (const x of kept) {
    if (picked.length >= MAX_CARDS) break;
    if (picked.some((p) => sameRoute(p.j, x.j, linesOf))) continue; // a later departure of a card
    if (picked.some((p) => departures(p).some((j) => similar(j, x.j)))) continue;
    picked.push(x);
  }

  // Each card shows its route's journey that arrives first (of two arriving
  // together, the one leaving later), and every line seen on it (later
  // departures are on the same card, not new cards).
  const byArrival = [...inWindow].sort(
    (a, b) => Date.parse(a.endTime) - Date.parse(b.endTime) || Date.parse(b.startTime) - Date.parse(a.startTime),
  );
  return picked.map((p) => {
    const same = byArrival.filter((j) => sameRoute(j, p.j, linesOf));
    const signs = linesOf(same[0]).map((_, i) => [...new Set(same.flatMap((j) => linesOf(j)[i].signs))]);
    return { journey: same[0], lines: signs, cost: p.c };
  });
}

type LinesOf = (j: Journey) => RideLines[];

// The same route: the same number of rides, and each ride shares a line with
// the other's (lines that work for the ride, not just the one ridden).
function sameRoute(a: Journey, b: Journey, linesOf: LinesOf): boolean {
  const A = linesOf(a), B = linesOf(b);
  return A.length === B.length && A.every((r, i) => r.lines.some((l) => B[i].lines.includes(l)));
}

// Too similar to show both: every run one journey rides, the other rides
// too. Walking to the station and taking a 1-minute bus to the same train
// are one choice for the rider. Two different buses to the same train are
// two choices (from different stops, at different times), and Moovit shows
// both; OpenTripPlanner's "85% of the riding on the same runs" took them
// for one.
function similar(a: Journey, b: Journey): boolean {
  return within(a, b) || within(b, a);
}
function within(a: Journey, b: Journey): boolean {
  const runs = new Set(ridesOf(b).map((l) => l.tripId));
  return ridesOf(a).every((l) => runs.has(l.tripId));
}

const walking = (j: Journey) => j.legs.filter((l) => l.mode === "WALK").reduce((s, l) => s + l.duration, 0);
