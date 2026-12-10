// Scores one set of Nativ answers against the Moovit and Google captures.
// Shared by report.ts (one run, full detail) and compare.ts (two runs side by side).
//
// Three numbers per trip:
//   - agreed routes found: routes BOTH Moovit and Google show, that this run
//     also shows. (A route = the same sequence of rides with a line in common
//     on each bus ride; trains and light rail match by mode.)
//   - cards the apps show too: this run's cards that Moovit or Google also
//     show. The first number asks "do we have what they have", this one asks
//     "do we show what they would".
//   - nonsense cards: cards that break a common-sense rule (nonsense.ts).
// And two that keep the first two honest. A route matches on any one shared
// line, so a card that lists lines not running between its stops matches
// more, and two cards for one route count twice:
//   - lines Moovit lists too: on this run's cards that Moovit also shows,
//     the lines of each bus ride that Moovit's card lists too;
//   - repeated cards: pairs of this run's cards on one trip that are one
//     route.

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { loadTrips, type Trip } from "./trips";
import { parseCaptured, type App, type Option, type Ride } from "./option";
import { googleCard, moovitCard, toOption } from "./refs";
import { findNonsense } from "./nonsense";

export const root = join(import.meta.dir, "..");

export type CardResult = {
  option: Option;
  nonsense: { rule: string; why: string }[];
  inRefs: boolean; // Moovit or Google show the same route
};

export type TripScore = {
  trip: Trip;
  moovit: Option[];
  google: Option[];
  agreed: Option[]; // routes both reference apps show
  missed: Option[]; // ...that this run doesn't
  cards: CardResult[];
  seconds?: number; // how long the API took for this trip
  lines: { listed: number; moovitToo: number }; // on bus rides of cards Moovit also shows
  repeats: number; // pairs of cards that are one route
};

export type RunScore = {
  label: string;
  trips: TripScore[];
  agreedTotal: number;
  agreedFound: number;
  cardsTotal: number;
  shownCards: number; // cards Moovit or Google also show
  nonsenseCards: number;
  linesListed: number;
  linesMoovitToo: number;
  repeats: number;
};

export function sameRide(a: Ride, b: Ride): boolean {
  if (a.mode === "other" || b.mode === "other") return true; // unidentified Moovit logo
  if (a.mode !== b.mode) return false;
  if (a.mode !== "bus" || a.lines.length === 0 || b.lines.length === 0) return true;
  return a.lines.some((l) => b.lines.includes(l));
}

export const sameRoute = (a: Option, b: Option) =>
  a.rides.length === b.rides.length && a.rides.every((r, i) => sameRide(r, b.rides[i]));

export function readLines(file: string): string[] {
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

// Moovit + Google answers for the test date, by trip id. Captures from
// 2026-12-14 on keep every card in full ("cards", read by refs.ts); the
// 2026-12-09 ones are one line of text per card ("options").
export function loadReferences(date: string): Map<string, { moovit: Option[]; google: Option[] }> {
  const refs = new Map<string, { moovit: Option[]; google: Option[] }>();
  for (const line of readLines(join(root, "captures", `${date}.jsonl`))) {
    const { trip, app, options, cards } = JSON.parse(line);
    const parsed = (
      cards
        ? cards.map((c: unknown) => toOption(app === "moovit" ? moovitCard(c) : googleCard(c)))
        : options.map((o: string) => parseCaptured(app as App, o))
    ).filter(Boolean) as Option[];
    const entry = refs.get(trip) ?? { moovit: [], google: [] };
    if (app === "moovit" || app === "google") entry[app as "moovit" | "google"] = parsed;
    refs.set(trip, entry);
  }
  return refs;
}

// A Nativ run saved by nativ.ts: captures/<date>.<label>.jsonl
export function captureFile(date: string, label: string): string {
  return join(root, "captures", `${date}.${label}.jsonl`);
}

export function loadRun(date: string, label: string): Map<string, { options: Option[]; seconds?: number }> {
  const file = captureFile(date, label);
  if (!existsSync(file)) throw new Error(`no capture for "${label}": ${file}`);
  const run = new Map<string, { options: Option[]; seconds?: number }>();
  for (const line of readLines(file)) {
    const { trip, options, seconds } = JSON.parse(line);
    run.set(trip, { options, seconds });
  }
  return run;
}

export function scoreRun(label: string): RunScore {
  const trips = loadTrips();
  const date = trips[0].date;
  const refs = loadReferences(date);
  const run = loadRun(date, label);
  const out: RunScore = { label, trips: [], agreedTotal: 0, agreedFound: 0, cardsTotal: 0, shownCards: 0, nonsenseCards: 0, linesListed: 0, linesMoovitToo: 0, repeats: 0 };

  for (const trip of trips) {
    const { moovit = [], google = [] } = refs.get(trip.id) ?? {};
    const mine = run.get(trip.id)?.options ?? [];
    const known = [...mine, ...moovit, ...google];
    const agreed = uniqueRoutes(moovit).filter((m) => google.some((g) => sameRoute(m, g)));
    const missed = agreed.filter((a) => !mine.some((n) => sameRoute(a, n)));
    const cards = mine.map((option) => ({
      option,
      nonsense: findNonsense(option, known),
      inRefs: [...moovit, ...google].some((r) => sameRoute(option, r)),
    }));
    const lines = linesMoovitToo(mine, moovit);
    const repeats = mine.reduce((n, o, i) => n + mine.slice(i + 1).filter((p) => sameRoute(o, p)).length, 0);
    out.trips.push({ trip, moovit, google, agreed, missed, cards, seconds: run.get(trip.id)?.seconds, lines, repeats });
    out.agreedTotal += agreed.length;
    out.agreedFound += agreed.length - missed.length;
    out.cardsTotal += cards.length;
    out.shownCards += cards.filter((c) => c.inRefs).length;
    out.nonsenseCards += cards.filter((c) => c.nonsense.length).length;
    out.linesListed += lines.listed;
    out.linesMoovitToo += lines.moovitToo;
    out.repeats += repeats;
  }
  return out;
}

// For each card Moovit also shows (its card for the same route that shares
// the most lines), each bus ride's lines that Moovit's card lists too.
function linesMoovitToo(mine: Option[], moovit: Option[]): { listed: number; moovitToo: number } {
  let listed = 0, moovitToo = 0;
  const shared = (a: Ride, b: Ride) => (a.mode === "bus" && b.mode === "bus" ? a.lines.filter((l) => b.lines.includes(l)).length : 0);
  for (const o of mine) {
    const same = moovit.filter((m) => sameRoute(o, m));
    if (!same.length) continue;
    const m = same.reduce((best, x) => (o.rides.reduce((n, r, i) => n + shared(r, x.rides[i]), 0) > o.rides.reduce((n, r, i) => n + shared(r, best.rides[i]), 0) ? x : best));
    o.rides.forEach((r, i) => {
      if (r.mode !== "bus" || m.rides[i].mode !== "bus" || !r.lines.length || !m.rides[i].lines.length) return;
      listed += r.lines.length;
      moovitToo += shared(r, m.rides[i]);
    });
  }
  return { listed, moovitToo };
}

// The nonsense rules run on Moovit's and Google's own cards, each app's card
// compared with the rest of that app's list. A rule that flags what they
// choose to show measures taste, not nonsense (nonsense.ts), so this should
// stay at or near zero.
export function rulesOnReferences(date: string): Record<"moovit" | "google", { flagged: number; total: number }> {
  const out = { moovit: { flagged: 0, total: 0 }, google: { flagged: 0, total: 0 } };
  for (const { moovit, google } of loadReferences(date).values()) {
    for (const [app, list] of [["moovit", moovit], ["google", google]] as const) {
      out[app].total += list.length;
      out[app].flagged += list.filter((o) => findNonsense(o, list).length).length;
    }
  }
  return out;
}

export function uniqueRoutes(options: Option[]): Option[] {
  return options.filter((o, i) => !options.slice(0, i).some((p) => sameRoute(o, p)));
}

export const pct = (a: number, b: number) => (b ? Math.round((100 * a) / b) : 0);
