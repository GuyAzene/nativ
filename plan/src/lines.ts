// Which lines are worth taking between two stops. A card names them all,
// like Moovit's "47/48": the rider takes whichever comes first.
//
// Moovit lists only lines that run between the ride's own two stops, never
// one from a pole across the road, and leaves out slow ones (33א taking 22
// minutes where the others take 11). Measured on its 265 bus rides of
// 2026-12-14: quality/research/card-grouping-report.md, section 3.
//
// Lines are taken fastest first, and a slower line joins only while its ride
// is shorter than the wait for the lines already in plus their average ride
// (Spiess and Florian, 1989, "attractive lines", with the wait at half the
// time between runs). So a line that crawls the long way round is left out.

import type { Run } from "./timetable";

// A line and the signs its runs carry. One line can run under two signs (19
// and 19א); Moovit shows both.
export type Line = { id: string; signs: string[] };

// `runs` are the runs between the two stops over `hours` hours.
export function attractiveLines(runs: Run[], hours: number): Line[] {
  const byLine = new Map<string, { signs: string[]; rides: number[] }>();
  for (const r of runs) {
    const x = byLine.get(r.line) ?? { signs: [], rides: [] };
    if (r.sign && !x.signs.includes(r.sign)) x.signs.push(r.sign);
    x.rides.push((r.arrives - r.leaves) / 60);
    byLine.set(r.line, x);
  }
  // Each line: runs per minute f, typical ride c (the median). Sorted by c,
  // a line joins while c < (0.5 + Σf·c) / Σf, the expected wait plus ride of
  // the lines already in.
  const lines = [...byLine.entries()]
    .map(([id, x]) => ({ id, signs: x.signs, f: x.rides.length / (60 * hours), c: x.rides.sort((p, q) => p - q)[x.rides.length >> 1] }))
    .sort((p, q) => p.c - q.c);
  const set: Line[] = [];
  let F = 0, FC = 0;
  for (const l of lines) {
    if (set.length && l.c >= (0.5 + FC) / F) break;
    set.push({ id: l.id, signs: l.signs });
    F += l.f;
    FC += l.f * l.c;
  }
  return set;
}
