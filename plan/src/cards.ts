// The pool of cards: every way to go that the search found, one card per
// chain of stops. The choosing (choose.ts) then picks a few of them.
//
// A card is Moovit's unit, as measured on its captures: the exact stop where
// each ride boards and the exact stop where it lets off. On the card, each
// ride names every line worth taking between those two stops, with their
// times, and every journey on the same stops is a later (or earlier)
// departure of the card, never a card of its own. Moovit keeps two change
// stops for the same first bus apart (Kiryat Gat to Tel Aviv: 369 then 74,
// 369 then 126), and so does a pool by stops. Poles of one station are not
// merged: Moovit's lists name only the lines of the exact pole, and merging
// poles within 100 m made the lists less like Moovit's
// (quality/research/card-grouping-report.md, sections 3 and 4).

import { ridesOf, STREET, WINDOW_MINUTES, type Journey, type Leg, type Place } from "./search";
import { attractiveLines, type Line } from "./lines";
import { oneChangeStop } from "./changes";
import { Timetable, runOf, stopOf } from "./timetable";

const HOUR = 3600;

// One run between a ride's two stops. Times are UTC ISO strings, like MOTIS's.
export type Run = { trip: string; line: string; sign: string; leaves: string; arrives: string };

export type Ride = {
  mode: string; // BUS, RAIL, TRAM, ...
  from: Place; // the stop where the ride boards
  to: Place; // the stop where it lets off
  lines: Line[]; // the lines worth taking between them, fastest first
  runs: Run[]; // every run between them while the card's journeys can use it, by leaving time
};

export type Card = {
  rides: Ride[];
  journeys: Journey[]; // every journey on these stops leaving in the hour, arriving first first
};

export async function cardsOf(journeys: Journey[], at: Date): Promise<Card[]> {
  const asked = at.getTime();
  const inWindow = journeys.filter((j) => {
    const leaves = Date.parse(j.startTime);
    return ridesOf(j).length > 0 && leaves >= asked && leaves - asked <= WINDOW_MINUTES * 60000;
  });
  const tt = new Timetable(at);
  const moved = await oneChangeStop(inWindow, tt);

  // Each pair of stops gets one list of lines for the whole answer, from the
  // first ride on it to an hour after the last: so every card on the same
  // stops lists the same lines, whatever time its journey leaves.
  const spans = new Map<string, { a: number; b: number; first: number; last: number; ready: number }>();
  for (const j of moved) {
    readyTimes(j, asked).forEach(({ ride, ready }) => {
      const a = stopOf(ride.from), b = stopOf(ride.to);
      if (a == null || b == null) return;
      const k = `${a}>${b}`, s = spans.get(k), leaves = tt.sec(ride.startTime), there = tt.sec(new Date(ready).toISOString());
      if (!s) spans.set(k, { a, b, first: leaves, last: leaves, ready: there });
      else { s.first = Math.min(s.first, leaves); s.last = Math.max(s.last, leaves); s.ready = Math.min(s.ready, there); }
    });
  }
  await tt.loadPairs([...spans.values()].map((s) => ({ a: s.a, b: s.b, from: s.ready, to: s.last + HOUR })));
  const onPair = new Map<string, { lines: Line[]; runs: Run[] }>();
  for (const [k, s] of spans) {
    const lines = attractiveLines(tt.pair(s.a, s.b, s.first, s.last + HOUR), (s.last + HOUR - s.first) / HOUR);
    const runs = tt.pair(s.a, s.b, s.ready, s.last + HOUR).map((r) => ({ trip: r.trip, line: r.line, sign: r.sign, leaves: tt.iso(r.leaves), arrives: tt.iso(r.arrives) }));
    onPair.set(k, { lines, runs });
  }

  const byStops = new Map<string, Journey[]>();
  for (const j of moved) {
    const k = ridesOf(j).map((l) => `${l.from.stopId}>${l.to.stopId}`).join("|");
    (byStops.get(k) ?? byStops.set(k, []).get(k)!).push(j);
  }
  return [...byStops.values()].map((js) => ({
    rides: ridesOf(js[0]).map((l) => {
      const p = onPair.get(`${stopOf(l.from)}>${stopOf(l.to)}`);
      return { mode: l.mode, from: l.from, to: l.to, lines: p?.lines ?? [], runs: p?.runs ?? [] };
    }),
    journeys: js.sort(byArrival),
  }));
}

// Arriving first; of two arriving together, the one leaving later.
export const byArrival = (a: Journey, b: Journey) =>
  Date.parse(a.endTime) - Date.parse(b.endTime) || Date.parse(b.startTime) - Date.parse(a.startTime);

// The line a journey's ride is on, from the timetable's runs between its stops.
export function lineOf(ride: Ride, leg: Leg): { line: string; sign: string } {
  const run = ride.runs.find((r) => r.trip === runOf(leg));
  return { line: run?.line ?? `route ${String(leg.routeId).replace(/^il_/, "")}`, sign: run?.sign ?? leg.routeShortName ?? "" };
}

// When the rider can be at each ride's stop: for the first ride, the asked
// time plus the walk to it; for the others, when the ride before arrives,
// plus the walk between.
function readyTimes(j: Journey, asked: number): { ride: Leg; ready: number }[] {
  let ready = asked;
  const out: { ride: Leg; ready: number }[] = [];
  for (const l of j.legs) {
    if (STREET.has(l.mode)) ready += l.duration * 1000;
    else {
      out.push({ ride: l, ready });
      ready = Date.parse(l.endTime);
    }
  }
  return out;
}

// A card as the rider sees it.
export type Shown = {
  journey: Journey; // the departure the card shows
  cost: number;
  rides: {
    mode: string;
    from: Place;
    to: Place;
    // Each line worth taking (the shown journey's first) under each of its
    // signs, with its times from that stop in the hour after the rider can
    // be there.
    lines: { line: string; sign: string; times: string[] }[];
  }[];
};

export function show(card: Card, journey: Journey, cost: number, at: Date): Shown {
  const ready = readyTimes(journey, at.getTime());
  return {
    journey,
    cost,
    rides: card.rides.map((ride, i) => {
      const leg = ready[i].ride, from = ready[i].ready, until = from + HOUR * 1000;
      const ridden = lineOf(ride, leg);
      const others = ride.lines.flatMap((l) => (l.signs.length ? l.signs : [""]).map((sign) => ({ line: l.id, sign })));
      const entries = [ridden, ...others.filter((e) => e.line !== ridden.line || e.sign !== ridden.sign)];
      return {
        mode: ride.mode,
        from: ride.from,
        to: ride.to,
        lines: entries.map((e) => ({
          ...e,
          times: ride.runs
            .filter((r) => r.line === e.line && r.sign === e.sign && Date.parse(r.leaves) >= from && Date.parse(r.leaves) < until)
            .map((r) => r.leaves),
        })),
      };
    }),
  };
}
