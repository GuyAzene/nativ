// "Objective bad": a recommended option that makes no sense on its face.
// Each rule looks at one Nativ option, plus the other options known for the
// same trip (Nativ's own other cards and what Moovit/Google showed), and
// returns a short reason if the option is nonsense, or null if it's fine.
//
// An option is only compared with the ones a rider could take instead: those
// that leave home no earlier. One that leaves earlier isn't a rival, since
// this option is the backup for whoever misses it (Moovit and Google both
// show such backups, like Ashdod to Rehovot by 323 then 301 after bus 212).
//
// A rule must not flag what Moovit and Google choose to show: if it does, it
// measures taste, not nonsense. report.ts runs the rules on both apps' own
// lists every time (rulesOnReferences in score.ts).
//
// Not a rule, for that reason: more transfers than a simpler option at the
// same time. On the 2026-12-09 test, 7 of Moovit's 95 cards and 25 of
// Google's 162 are like that (Moovit often adds a train option this way).
// Whether such cards are worth showing is measured by the routes both apps
// agree on, not here.
//
// Not checked yet (they need the database to know which stops a line serves):
//   - pointless switch: getting off one line to board another to the same place
//   - needless walk: walking to a far stop when a nearer stop has the same line

import { clock, transfers, type Option, type Stop } from "./option";

type Rule = { name: string; check: (o: Option, rivals: Option[]) => string | null };

// When the rider leaves home. Moovit records when you board the first
// vehicle, so for every app it is worked out from the arrival and the
// door-to-door minutes.
export const leavesHome = (o: Option) => clock(o.arrive) - o.minutes;

// 1. Riding a vehicle for a distance you could walk in a few minutes.
const pointlessRide: Rule = {
  name: "pointless ride",
  check(o) {
    for (const r of o.rides) {
      if (!r.from || !r.to) continue;
      const walk = walkMinutes(r.from, r.to);
      if (walk <= 5) return `rides ${r.lines[0] ?? r.mode} ${r.minutes ?? "?"} min where walking takes ~${Math.round(walk)} min`;
    }
    return null;
  },
};

// 2. Three or more buses when a train option, with fewer rides, gets there no
//    later.
const busChainInsteadOfTrain: Rule = {
  name: "bus chain instead of train",
  check(o, rivals) {
    const buses = o.rides.filter((r) => r.mode === "bus").length;
    if (buses < 3 || o.rides.some((r) => r.mode === "rail")) return null;
    const train = rivals.find(
      (k) => k.rides.some((r) => r.mode === "rail") && k.rides.length < o.rides.length && clock(k.arrive) <= clock(o.arrive),
    );
    return train ? `${buses} buses; a train option (${train.app}) arrives ${train.arrive}` : null;
  },
};

// 3. Much longer than the best option, with nothing gained for it.
const bigDetour: Rule = {
  name: "big detour",
  check(o, rivals) {
    if (rivals.length === 0) return null;
    const best = rivals.reduce((a, b) => (a.minutes <= b.minutes ? a : b));
    const muchLonger = o.minutes > best.minutes * 1.5 && o.minutes > best.minutes + 20;
    const fewerTransfers = transfers(o) < transfers(best);
    return muchLonger && !fewerTransfers ? `${o.minutes} min vs ${best.minutes} min (${best.app})` : null;
  },
};

export const RULES: Rule[] = [pointlessRide, busChainInsteadOfTrain, bigDetour];

export function findNonsense(o: Option, known: Option[]): { rule: string; why: string }[] {
  const rivals = known.filter((k) => k !== o && leavesHome(k) >= leavesHome(o));
  return RULES.flatMap((rule) => {
    const why = rule.check(o, rivals);
    return why ? [{ rule: rule.name, why }] : [];
  });
}

// Walking time between two points: straight-line distance, stretched by 1.3
// for real streets, at 80 m per minute (~4.8 km/h).
function walkMinutes(a: Stop, b: Stop): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  const meters = 2 * R * Math.asin(Math.sqrt(h));
  return (meters * 1.3) / 80;
}
