// The math behind "take whichever of 24/25/125/126 comes first".
//
// A router keeps only the single fastest trip, but a rider who boards the
// first of several parallel lines waits much less on average, and one late
// line barely matters. This is the common-lines problem:
// Chriqui & Robillard (1975); Spiess & Florian (1989), Transp. Res. B 23(2).
//
// Expected wait for the first of several lines, with irregular headways
// (Welding 1957; Osuna & Newell 1972):
//   E[W] = 0.5 * (1 + CV_eff^2) / F
//   F = sum(1 / h_i)                     combined frequency
//   CV_eff^2 = sum((f_i / F)^2 * cv_i^2)  combined headway variability
// One line: (h / 2) * (1 + cv^2). Several lines: a smaller wait AND a smaller
// variability, which is why four lines beat one.

// Headway variability (coefficient of variation) when line_reliability has no
// measurement for a line. Urban buses measure ~0.5; 0.4 is a ranking constant
// the results are not sensitive to.
export const DEFAULT_CV = 0.4;
const ALPHA = 0.5;

export function combinedWaitSec(headways: number[], cvs: number[]): number {
  const hs: number[] = [];
  const cs: number[] = [];
  headways.forEach((h, i) => {
    if (h > 0) {
      hs.push(h);
      cs.push(cvs[i] ?? DEFAULT_CV);
    }
  });
  if (hs.length === 0) return 0;
  const fs = hs.map((h) => 1 / h);
  const F = fs.reduce((a, b) => a + b, 0);
  const cvEffSq = fs.reduce((sum, f, i) => sum + (f / F) ** 2 * cs[i] ** 2, 0);
  return (ALPHA * (1 + cvEffSq)) / F;
}

export type CandidateLine = {
  route_id: string;
  route_short_name: string;
  headwaySec: number;
  rideSec: number; // ride from the boarding stop to the transfer stop
  cv: number;
};

// Which of several parallel lines to the same transfer are worth waiting for
// (the "attractive set"): sort by ride time, add a slower line only while its
// ride is shorter than the set's expected cost so far (wait + average ride).
// The part after the transfer is the same for every line, so it cancels out.
export function attractiveSet(lines: CandidateLine[]): { members: CandidateLine[]; waitSec: number } {
  const sorted = lines.filter((l) => l.headwaySec > 0).sort((a, b) => a.rideSec - b.rideSec);
  const members: CandidateLine[] = [];
  let waitSec = 0;
  let cost = Infinity;
  for (const line of sorted) {
    if (members.length > 0 && line.rideSec >= cost) break;
    members.push(line);
    waitSec = combinedWaitSec(members.map((m) => m.headwaySec), members.map((m) => m.cv));
    const F = members.reduce((a, m) => a + 1 / m.headwaySec, 0);
    const avgRide = members.reduce((a, m) => a + m.rideSec / m.headwaySec, 0) / F;
    cost = waitSec + avgRide;
  }
  return { members, waitSec };
}
