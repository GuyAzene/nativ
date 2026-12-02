// "Objective bad": a recommended option that makes no sense on its face.
// Each rule looks at one Nativ option, plus every other option known for the
// same trip (Nativ's own other cards and what Moovit/Google showed), and
// returns a short reason if the option is nonsense, or null if it's fine.
//
// Not checked yet (they need the database to know which stops a line serves):
//   - pointless switch: getting off one line to board another to the same place
//   - needless walk: walking to a far stop when a nearer stop has the same line

import { clock, transfers, type Option, type Stop } from "./option";

type Rule = { name: string; check: (o: Option, known: Option[]) => string | null };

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

// 2. Three or more buses when a train option arrives about as early.
const busChainInsteadOfTrain: Rule = {
  name: "bus chain instead of train",
  check(o, known) {
    const buses = o.rides.filter((r) => r.mode === "bus").length;
    if (buses < 3 || o.rides.some((r) => r.mode === "rail")) return null;
    const train = known.find(
      (k) => k.rides.some((r) => r.mode === "rail") && k.rides.length < o.rides.length && clock(k.arrive) <= clock(o.arrive) + 15,
    );
    return train ? `${buses} buses; a train option (${train.app}) arrives ${train.arrive}` : null;
  },
};

// 3. More transfers than another option that arrives about as early.
const extraTransfers: Rule = {
  name: "extra transfers for nothing",
  check(o, known) {
    const simpler = known.find((k) => transfers(k) < transfers(o) && clock(k.arrive) <= clock(o.arrive) + 5);
    return simpler
      ? `${transfers(o)} transfer(s); ${simpler.app} has one with ${transfers(simpler)} arriving ${simpler.arrive}`
      : null;
  },
};

// 4. Much longer than the best known option, with nothing gained for it.
const bigDetour: Rule = {
  name: "big detour",
  check(o, known) {
    const best = known.reduce((a, b) => (a.minutes <= b.minutes ? a : b));
    const muchLonger = o.minutes > best.minutes * 1.5 && o.minutes > best.minutes + 20;
    const fewerTransfers = transfers(o) < transfers(best);
    return muchLonger && !fewerTransfers ? `${o.minutes} min vs ${best.minutes} min (${best.app})` : null;
  },
};

export const RULES: Rule[] = [pointlessRide, busChainInsteadOfTrain, extraTransfers, bigDetour];

export function findNonsense(o: Option, known: Option[]): { rule: string; why: string }[] {
  const others = known.filter((k) => k !== o);
  if (others.length === 0) return [];
  return RULES.flatMap((rule) => {
    const why = rule.check(o, others);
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
