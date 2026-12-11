// One change stop for each pair of runs. Two buses that share a stretch of
// road can be changed between at any stop along it, and MOTIS picks one by
// the accident of its search: 24/25 at one stop and 125/126 at the next, so
// two cards for one way to go, or a stop that differs from one departure to
// the next. Here every journey on the same two runs changes at the same
// stop, chosen like Moovit and Google choose it, as far as it can be
// measured (quality/research/card-grouping-report.md, section 3):
//
//   1. no walking: the stop where the first bus lets off is the one where
//      the second boards (Moovit 93% of its changes, Google 92%);
//   2. not a tighter change than the one MOTIS found, up to 2 minutes;
//   3. the stop where the most lines serve both rides, so the card's lists
//      are the longest (Spiess and Florian's answer too: change where the
//      onward lines come most often);
//   4. then the first such stop on the first bus's way.
//
// At ties (the same lines all along a shared road) no rule tried matches
// Moovit's stop more than 62% of the time; it picks the first, a middle and
// the last stop about equally. The card is the same at any of them; what
// matters is that the choice is always the same.

import { ridesOf, type Journey, type Leg } from "./search";
import { attractiveLines } from "./lines";
import { runOf, stopOf, type RunStop, type Timetable } from "./timetable";

const HOUR = 3600;

export async function oneChangeStop(journeys: Journey[], tt: Timetable): Promise<Journey[]> {
  await tt.loadRuns(journeys.flatMap((j) => ridesOf(j).map(runOf)));
  const most = Math.max(0, ...journeys.map((j) => ridesOf(j).length - 1));
  let out = journeys;
  for (let k = 0; k < most; k++) out = await moveChanges(out, k, tt);
  return unique(out);
}

// The k-th change of every journey that has one.
async function moveChanges(journeys: Journey[], k: number, tt: Timetable): Promise<Journey[]> {
  type Option = { off: number; on: number; stop: number }; // index on the first run, on the second, the stop
  type Pair = { a: number; b: number; boards: number; s1: RunStop[]; s2: RunStop[]; ia: number; ib: number; base1: number; base2: number; spare: number; options: Option[] };
  const pairs = new Map<string, Pair>();
  const keyOf = (r1: Leg, r2: Leg) => `${runOf(r1)}@${r1.from.stopId}|${runOf(r2)}>${r2.to.stopId}`;

  for (const j of journeys) {
    const rides = ridesOf(j);
    if (rides.length < k + 2) continue;
    const r1 = rides[k], r2 = rides[k + 1], key = keyOf(r1, r2);
    // The spare time of this change: the wait at the stop, less any walk.
    const walk = j.legs.slice(j.legs.indexOf(r1) + 1, j.legs.indexOf(r2)).reduce((s, l) => s + l.duration, 0);
    const spare = tt.sec(r2.startTime) - tt.sec(r1.endTime) - walk;
    const known = pairs.get(key);
    if (known) { known.spare = Math.max(known.spare, spare); continue; }
    const s1 = tt.run(runOf(r1)), s2 = tt.run(runOf(r2));
    const a = stopOf(r1.from), b = stopOf(r2.to);
    if (!s1?.length || !s2?.length || a == null || b == null) continue;
    const ia = placeOn(s1, a, tt.sec(r1.startTime), "leaves");
    const ib = placeOn(s2, b, tt.sec(r2.endTime), "arrives");
    if (ia < 0 || ib < 0) continue;
    // Run times are on the day each run starts; these turn them into the
    // asked day's clock.
    const base1 = tt.sec(r1.startTime) - s1[ia].leaves, base2 = tt.sec(r2.endTime) - s2[ib].arrives;
    pairs.set(key, { a, b, boards: tt.sec(r1.startTime), s1, s2, ia, ib, base1, base2, spare, options: [] });
  }

  // Every stop where the first run lets off and the second boards, after the
  // first boards and before the second lets off, with time to change.
  for (const p of pairs.values()) {
    const need = Math.min(Math.max(p.spare, 0), 120);
    for (let off = p.ia + 1; off < p.s1.length; off++) {
      if (!p.s1[off].alight) continue;
      for (let on = 0; on < p.ib; on++) {
        if (p.s2[on].stop !== p.s1[off].stop || !p.s2[on].board) continue;
        if (p.s2[on].leaves + p.base2 - (p.s1[off].arrives + p.base1) >= need) p.options.push({ off, on, stop: p.s1[off].stop });
      }
    }
  }

  // The lines serving both rides at each choice, read in one go.
  const reads: { a: number; b: number; from: number; to: number }[] = [];
  for (const p of pairs.values()) {
    if (p.options.length < 2) continue;
    for (const x of p.options) {
      const t = p.s1[x.off].arrives + p.base1;
      reads.push({ a: p.a, b: x.stop, from: p.boards, to: p.boards + HOUR }, { a: x.stop, b: p.b, from: t, to: t + HOUR });
    }
  }
  await tt.loadPairs(reads);

  const chosen = new Map<string, { pair: Pair; at: Option }>();
  for (const [key, p] of pairs) {
    if (!p.options.length) continue;
    let best = p.options[0], most = -1;
    if (p.options.length > 1)
      for (const x of p.options) {
        const t = p.s1[x.off].arrives + p.base1;
        const n = attractiveLines(tt.pair(p.a, x.stop, p.boards, p.boards + HOUR), 1).length + attractiveLines(tt.pair(x.stop, p.b, t, t + HOUR), 1).length;
        if (n > most) { most = n; best = x; } // the first of the best
      }
    chosen.set(key, { pair: p, at: best });
  }

  return journeys.map((j) => {
    const rides = ridesOf(j);
    if (rides.length < k + 2) return j;
    const r1 = rides[k], r2 = rides[k + 1], c = chosen.get(keyOf(r1, r2));
    if (!c) return j;
    const { pair: p, at: x } = c;
    const place = p.s1[x.off].place;
    const off = p.s1[x.off].arrives + p.base1, on = p.s2[x.on].leaves + p.base2;
    if (r1.to.stopId === place.stopId && r2.from.stopId === place.stopId && tt.sec(r1.endTime) === off && tt.sec(r2.startTime) === on) return j;
    // MOTIS's other fields on the two legs (the drawn path, the stops passed)
    // still describe the old change.
    const n1: Leg = { ...r1, to: place, endTime: tt.iso(off), duration: off - tt.sec(r1.startTime) };
    const n2: Leg = { ...r2, from: place, startTime: tt.iso(on), duration: tt.sec(r2.endTime) - on };
    const i1 = j.legs.indexOf(r1), i2 = j.legs.indexOf(r2);
    return { ...j, legs: [...j.legs.slice(0, i1), n1, n2, ...j.legs.slice(i2 + 1)] };
  });
}

// Where on its run a ride boards or lets off: the stop's place in the run
// whose time is closest to the ride's (a run can pass a stop twice).
function placeOn(run: RunStop[], stop: number, sec: number, field: "leaves" | "arrives"): number {
  let best = -1, gap = Infinity;
  for (let i = 0; i < run.length; i++) {
    if (run[i].stop !== stop) continue;
    const g = Math.abs((((run[i][field] - sec) % 86400) + 86400 + 43200) % 86400 - 43200);
    if (g < gap) { gap = g; best = i; }
  }
  return best;
}

// Journeys that differed only in where they change are now one.
function unique(journeys: Journey[]): Journey[] {
  const seen = new Map<string, Journey>();
  for (const j of journeys) {
    const key = ridesOf(j).map((l) => `${runOf(l)}@${l.from.stopId}>${l.to.stopId}`).join("|") + `@${j.startTime}>${j.endTime}`;
    if (!seen.has(key)) seen.set(key, j);
  }
  return [...seen.values()];
}
