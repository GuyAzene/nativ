// Scores one set of Nativ answers against the Moovit and Google captures.
// Shared by report.ts (one run, full detail) and compare.ts (two runs side by side).
//
// Two numbers per trip:
//   - agreed routes found: routes BOTH Moovit and Google show, that this run
//     also shows. (A route = the same sequence of rides with a line in common
//     on each bus ride; trains and light rail match by mode.)
//   - nonsense cards: cards that break a common-sense rule (nonsense.ts).

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { loadTrips, type Trip } from "./trips";
import { parseCaptured, type App, type Option, type Ride } from "./option";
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
};

export type RunScore = {
  label: string;
  trips: TripScore[];
  agreedTotal: number;
  agreedFound: number;
  cardsTotal: number;
  nonsenseCards: number;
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

// Moovit + Google answers for the test date, by trip id.
export function loadReferences(date: string): Map<string, { moovit: Option[]; google: Option[] }> {
  const refs = new Map<string, { moovit: Option[]; google: Option[] }>();
  for (const line of readLines(join(root, "captures", `${date}.jsonl`))) {
    const { trip, app, options } = JSON.parse(line);
    const parsed = options.map((o: string) => parseCaptured(app as App, o)).filter(Boolean) as Option[];
    const entry = refs.get(trip) ?? { moovit: [], google: [] };
    if (app === "moovit" || app === "google") entry[app as "moovit" | "google"] = parsed;
    refs.set(trip, entry);
  }
  return refs;
}

// A Nativ run saved by nativ.ts or otp-raw.ts: captures/<date>.<label>.jsonl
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
  const out: RunScore = { label, trips: [], agreedTotal: 0, agreedFound: 0, cardsTotal: 0, nonsenseCards: 0 };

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
    out.trips.push({ trip, moovit, google, agreed, missed, cards, seconds: run.get(trip.id)?.seconds });
    out.agreedTotal += agreed.length;
    out.agreedFound += agreed.length - missed.length;
    out.cardsTotal += cards.length;
    out.nonsenseCards += cards.filter((c) => c.nonsense.length).length;
  }
  return out;
}

export function uniqueRoutes(options: Option[]): Option[] {
  return options.filter((o, i) => !options.slice(0, i).some((p) => sameRoute(o, p)));
}

export const pct = (a: number, b: number) => (b ? Math.round((100 * a) / b) : 0);
