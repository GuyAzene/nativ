// Which cards of the pool (cards.ts) the rider sees. The pool has a card for
// every chain of stops the search found, often 20 or more; a rider wants a
// few different ways to go. The weights and limits are published ones, not
// tuned to the test trips; the number of cards follows Moovit's lists
// (plan/README.md has the sources and what each step changes on the test).

import { ridesOf, type Journey } from "./search";
import { byArrival, lineOf, show, type Card, type Shown } from "./cards";

// Moovit shows 3.5 cards per trip on the test.
const MAX_CARDS = 4;

// The journey's cost in minutes of riding. A minute of walking counts 1.68
// (Wardman 2004, a meta-analysis of UK studies), a minute waiting at a
// change 1 (OpenTripPlanner's default), and each change 15 more (García-
// Martínez et al. 2018 measured 15 to 18). The wait before the first ride
// is left out: the rider times leaving home.
export function cost(j: Journey): number {
  const walk = walking(j) / 60;
  const rides = ridesOf(j);
  const ride = rides.reduce((s, l) => s + l.duration, 0) / 60;
  const first = Date.parse(rides[0].startTime), last = Date.parse(rides[rides.length - 1].endTime);
  const walkBetween = j.legs
    .filter((l) => l.mode === "WALK" && Date.parse(l.startTime) >= first && Date.parse(l.endTime) <= last)
    .reduce((s, l) => s + l.duration, 0) / 60;
  const wait = Math.max(0, (last - first) / 60000 - ride - walkBetween);
  return 1.68 * walk + ride + wait + 15 * (rides.length - 1);
}

export function choose(pool: Card[], at: Date): Shown[] {
  const all = pool.flatMap((card) => card.journeys.map((j) => ({ card, j, c: cost(j) })));
  // An extra change that buys nothing: another journey with fewer rides
  // leaves no earlier, arrives no later and walks no more. (MOTIS drops these
  // itself; the feeder search brings some back, since it keeps earlier first
  // rides.) A change that saves walking buys something, and the cost below
  // weighs it: Moovit shows such routes.
  const fine = all.filter(
    ({ j }) =>
      !all.some(
        ({ j: k }) =>
          ridesOf(k).length < ridesOf(j).length &&
          Date.parse(k.startTime) >= Date.parse(j.startTime) &&
          Date.parse(k.endTime) <= Date.parse(j.endTime) &&
          walking(k) <= walking(j),
      ),
  );
  if (!fine.length) return [];
  const ranked = [...fine].sort((a, b) => a.c - b.c || Date.parse(a.j.endTime) - Date.parse(b.j.endTime));

  // Drop journeys far costlier than the best: over 15 min + 1.5 times its
  // cost (OpenTripPlanner's default limit has this form).
  const cut = 15 + 1.5 * ranked[0].c;

  // The same route: as many rides, and on each ride the two cards share a
  // line (one the card lists, or one its journeys ride). The rider waiting
  // for "47/48" at one stop is on the same route as one waiting for "48" at
  // the next.
  const takes = new Map(pool.map((card) => [card, card.rides.map((r, i) => new Set([...r.lines.map((l) => l.id), ...card.journeys.map((j) => lineOf(r, ridesOf(j)[i]).line)]))]));
  const sameRoute = (a: Card, b: Card) => {
    const A = takes.get(a)!, B = takes.get(b)!;
    return A.length === B.length && A.every((lines, i) => [...lines].some((l) => B[i].has(l)));
  };
  const route = (card: Card) => fine.filter((x) => sameRoute(x.card, card)).map((x) => x.j);

  // Cheapest first, up to 4. Skipped: a journey on a route already picked
  // (it is that card's later departure, or the same lines from a pole
  // nearby), and a near repeat of one.
  const picked: { card: Card; c: number }[] = [];
  for (const x of ranked) {
    if (picked.length >= MAX_CARDS || x.c > cut) break;
    if (picked.some((p) => sameRoute(p.card, x.card))) continue;
    if (picked.some((p) => route(p.card).some((j) => similar(j, x.j)))) continue;
    picked.push(x);
  }

  // Each card shows its journey that arrives first.
  return picked.map((p) => {
    const shown = fine.filter((x) => x.card === p.card).map((x) => x.j).sort(byArrival)[0];
    return show(p.card, shown, p.c, at);
  });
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
