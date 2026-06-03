// Spiess-Florian common-lines math for the corridor-bundle layer.
//
// THE PROBLEM: a Pareto/shortest-path router (OTP RAPTOR, MOTIS) keeps only the
// time-fastest single trip and prunes a frequent parallel-line bundle that ties
// it. But a rider boarding "whichever of 24/25/125/126 comes first" has a much
// shorter EXPECTED wait and a near-risk-free first leg (one late/cancelled line
// barely moves the combined wait). That bundle is what Moovit shows.
//
// THE MODEL (Chriqui-Robillard 1975; Spiess-Florian 1989, Transp. Res. B 23(2)):
// a rider picks an "attractive set" S of lines and boards the first to arrive.
// With per-line frequency f_i = 1/h_i, combined frequency F = sum f_i, and
// per-line downstream cost t_i, the set's expected total cost is
//        u_S = (alpha + sum_{i in S} f_i * t_i) / F
// and the set is built greedily: sort lines by increasing t_i and ADD line i iff
// t_i < u_S (the running expected cost); stop at the first line with t_i >= u_S.
//
// RELIABILITY (Welding 1957; Osuna-Newell 1972): with variable headways the
// expected wait is E[W] = (E[H]/2)(1 + CV^2), CV = coeff. of variation of
// headways. So alpha_eff = 0.5*(1 + CV^2). For a frequency-weighted union of
// independent lines the combined CV is smaller than any single line's --
// CV_eff^2 ~= sum (f_i/F)^2 * CV_i^2 -- which is exactly why four lines beat one.
//
// We default CV to 0.4 per the research (urban bus headway irregularity sits
// above ~0.5 empirically, but 0.4 is a safe ranking constant; the 6-card result
// is robust to it). When the SIRI/veh_obs archive has enough history we can swap
// in per-line empirical CV -- the formula is unchanged, only the input sharpens.

export const DEFAULT_CV = 0.4;
const ALPHA = 0.5; // regular-headway base; variance correction multiplies this.

export type SetLine = {
  rideSec: number; // downstream cost ordering key (ride board -> transfer); D cancels
  headwaySec: number; // median headway at the query day/hour
  cv?: number; // headway coefficient of variation (default DEFAULT_CV)
  // passthrough display fields (ignored by the math, preserved on members)
  route_short_name?: string;
  route_id?: string;
};

// Combined-frequency expected wait with the headway-variance correction.
//   E[W] = alpha_eff / F,  F = sum(1/h_i),  alpha_eff = 0.5*(1 + CV_eff^2),
//   CV_eff^2 = sum((f_i/F)^2 * cv_i^2).
// A single line reduces to (h/2)(1 + cv^2), the classic Welding/Osuna-Newell form.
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
  let cvEffSq = 0;
  fs.forEach((f, i) => {
    const w = f / F;
    cvEffSq += w * w * cs[i] * cs[i];
  });
  return (ALPHA * (1 + cvEffSq)) / F;
}

export type SetResult = {
  members: SetLine[]; // the attractive set (greedy-trimmed; the lines shown on the card)
  waitSec: number; // combined-frequency expected wait of the set
  rideSec: number; // frequency-weighted ride-to-transfer of the set
  cost: number; // first-leg expected cost = waitSec + rideSec (the shared tail D cancels)
};

// Greedy Spiess-Florian attractive set over candidate first-leg lines.
//
// Each candidate's total downstream cost is t_i = rideSec_i + D, where D (wait
// for the destination line + ride to the destination) is COMMON to every line
// that feeds the same transfer+tail. D therefore cancels from the inclusion test
// (t_i < u_S  <=>  rideSec_i < first-leg expected cost), so set construction
// needs only rideSec_i and headwaySec_i. D is added back by the caller when
// ranking the finished card against others.
export function attractiveSet(lines: SetLine[]): SetResult {
  const sorted = [...lines]
    .filter((l) => l.headwaySec > 0)
    .sort((a, b) => a.rideSec - b.rideSec);

  const members: SetLine[] = [];
  let waitSec = 0;
  let rideSec = 0;
  let cost = Infinity;

  for (const ln of sorted) {
    // Inclusion rule: a slower line joins only while it still beats the running
    // expected cost. The first line always joins (cost starts at +inf).
    if (members.length > 0 && ln.rideSec >= cost) break;
    members.push(ln);
    const hs = members.map((m) => m.headwaySec);
    const cvs = members.map((m) => m.cv ?? DEFAULT_CV);
    waitSec = combinedWaitSec(hs, cvs);
    const F = hs.reduce((a, h) => a + 1 / h, 0);
    rideSec = members.reduce((a, m) => a + (1 / m.headwaySec) * m.rideSec, 0) / F;
    cost = waitSec + rideSec;
  }

  return { members, waitSec, rideSec, cost };
}
