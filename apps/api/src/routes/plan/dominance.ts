// Phase 3+ rebuild — strict dominance pass for aggregated cards.
//
// After Phase 6 buffer ranking, some cards still survive that are
// pure subsets of other cards: same boarding parent, same alighting
// parent, same mode_pattern, same arrival time, same transfer count,
// but a strictly smaller line union per slot. They differ only in
// the intermediate parent_station (otherwise Phase 3 would have
// already grouped them) — and that intermediate difference is
// invisible to the rider when both cards arrive at the same time
// with the same lines available at the boarding stop.
//
// Concrete bug from user's real-device test: 347 → 25 (single line)
// shows up next to 347 → 24/25/126+1 with identical 12:09 departure
// and 12:57 arrival. Card with line set {25} is strictly dominated
// by card with line set {24, 25, 125, 126} — same trip identity from
// the rider's perspective, fewer line choices for no benefit.
//
// Phase 6's buffer rule doesn't fire here because there's no time
// savings to weigh: arrival is identical. This pass catches the
// remaining redundant cards.

import type { BufferedCard } from "./buffer";
import type { EnrichedItinerary } from "./aggregate";

// ─── Types ──────────────────────────────────────────────────────────

export type DominanceDrop = {
  dropped_group_key: string;
  dominator_group_key: string;
  // Why B beats A: line-superset and/or earlier arrival.
  reasons: Array<"strict_line_superset" | "earlier_arrival">;
  // Diagnostic: how many extra lines B has across all slots.
  extra_lines_count: number;
  // Diagnostic: arrival delta in seconds (positive = A arrives later).
  arrival_delta_seconds: number;
};

export type DominanceResult = {
  kept: BufferedCard[];
  dropped: BufferedCard[];
  diagnostics: {
    dropped_count: number;
    drops: DominanceDrop[];
  };
};

// ─── Helpers ────────────────────────────────────────────────────────

// Tolerance for the dominance arrival comparison. Two arrivals
// within this many milliseconds are treated as a tie — display
// rounds to the minute, so 28s of clock difference is invisible to
// the rider and shouldn't block dominance. 60_000ms matches the
// largest gap two times can have while rounding to the same
// displayed minute (e.g. 11:56:00 and 11:56:59).
//
// This is NOT a model knob; it's a display-equivalence guard. The
// dominance pass already requires a strict line advantage when
// arrivals tie. Without the tolerance, a multi-line card that
// happens to land 28s later than its single-line subset would fail
// to dominate — leaving both visible as effectively-identical
// duplicates from the rider's perspective.
const ARRIVAL_TIE_TOLERANCE_MS = 60 * 1000;

// Per-slot full line union from card.variants. Server's
// transit_slots[i].lines is capped to top-N by frequency for the
// display glyph; the dominance check needs the uncapped truth so
// "B's slot has 4 lines, A's has 1 of those 4" reads correctly even
// when both have been display-capped to 3 visible lines.
//
// Lines are compared by route_short_name only — the cross-city
// protection ("BUS 32 in TLV vs BUS 32 in Jerusalem") lives at
// dominance criterion 2 (same first-leg boarding_parent), so the
// slot-level subset check doesn't need redundant scoping by
// boarding_parent. Two same-short_name lines that share a card's
// first-leg boarding_parent are by construction the same physical
// route family.
function fullSlotLineSets(card: BufferedCard): Set<string>[] {
  const slotCount = card.transit_slots.length;
  const sets: Set<string>[] = Array.from(
    { length: slotCount },
    () => new Set<string>(),
  );
  for (const variant of card.variants) {
    variant.transit_lines.forEach((line, idx) => {
      if (idx < slotCount && line) sets[idx].add(line);
    });
  }
  return sets;
}

// True if every line in `subset[i]` is contained in `superset[i]`,
// for every slot i. Different slot counts → not comparable.
function isSubsetOf(
  subset: Set<string>[],
  superset: Set<string>[],
): boolean {
  if (subset.length !== superset.length) return false;
  for (let i = 0; i < subset.length; i++) {
    for (const line of subset[i]) {
      if (!superset[i].has(line)) return false;
    }
  }
  return true;
}

function totalLineCount(sets: Set<string>[]): number {
  let n = 0;
  for (const s of sets) n += s.size;
  return n;
}

// Does B dominate A? Returns null if not, else a DominanceDrop record.
//
// Rule: same mode_pattern + same boarding_parent + same alighting_
// parent + B.arrival ≤ A.arrival + B.xfers ≤ A.xfers + A.lines ⊆
// B.lines. At least one strict advantage required (B has more lines
// OR B arrives strictly earlier) — otherwise A == B and we'd be
// arbitrarily dropping one of two identical cards. The transfer
// count is determined by mode_pattern (same pattern → same count),
// so xfer can't be a strict advantage on its own when patterns
// match; arrival and line-superset are the only strict-advantage
// axes available.
function checkDominance(
  b: BufferedCard,
  a: BufferedCard,
  itineraries: EnrichedItinerary[],
): DominanceDrop | null {
  if (a === b) return null;
  if (a.mode_pattern !== b.mode_pattern) return null;
  if (a.boarding_parent !== b.boarding_parent) return null;
  if (a.alighting_parent !== b.alighting_parent) return null;

  const aRep = itineraries[a.representative_idx];
  const bRep = itineraries[b.representative_idx];
  if (!aRep || !bRep) return null;

  const aArr = new Date(aRep.end_time).getTime();
  const bArr = new Date(bRep.end_time).getTime();
  // B may arrive within ARRIVAL_TIE_TOLERANCE_MS of A (display
  // rounds at minute precision; sub-minute differences are
  // invisible to the rider). The strict-advantage gate below
  // requires a real edge for dominance to fire on tied arrivals.
  if (bArr > aArr + ARRIVAL_TIE_TOLERANCE_MS) return null;

  // Transfer count is implicit in mode_pattern; check anyway as
  // defense-in-depth in case score_breakdown drifts from
  // mode_pattern in some edge case.
  if (b.score_breakdown.transfer_count > a.score_breakdown.transfer_count) {
    return null;
  }

  const aSlots = fullSlotLineSets(a);
  const bSlots = fullSlotLineSets(b);
  if (!isSubsetOf(aSlots, bSlots)) return null;

  // Strict-advantage gate: B must have at least one objective edge
  // over A so we don't drop arbitrarily on identity-equal pairs.
  //
  // Asymmetric tolerance: the GATE above (bArr > aArr + tol → return)
  // uses tolerance so B can arrive slightly later than A and still
  // dominate via line advantage (the original commit-0344093 case:
  // multi-line slot 28s later than its single-line subset). The
  // ADVANTAGE check here uses STRICT less-than so that any earlier
  // arrival counts when lines are equal — without this, two near-
  // duplicate cards (equal lines, arrivals within 60s) both survive
  // the dominance pass and clutter the visible set. Truly identical
  // arrivals (bArr === aArr) still return false in both directions
  // and neither dominates, preserving the original gate's intent.
  const aLineCount = totalLineCount(aSlots);
  const bLineCount = totalLineCount(bSlots);
  const lineAdvantage = bLineCount > aLineCount;
  const arrivalAdvantage = bArr < aArr;
  if (!lineAdvantage && !arrivalAdvantage) return null;

  const reasons: DominanceDrop["reasons"] = [];
  if (lineAdvantage) reasons.push("strict_line_superset");
  if (arrivalAdvantage) reasons.push("earlier_arrival");

  return {
    dropped_group_key: a.group_key,
    dominator_group_key: b.group_key,
    reasons,
    extra_lines_count: bLineCount - aLineCount,
    arrival_delta_seconds: Math.round((aArr - bArr) / 1000),
  };
}

// ─── Public entry ───────────────────────────────────────────────────

// Iterate cards in their input order (Phase 6 ranking). For each
// card A, look for any other card B (also undropped) that strictly
// dominates A — drop A if found. Earlier-iterated cards survive
// when two cards mutually subset each other, but the strict-
// advantage gate already prevents true mutual dominance.
//
// O(n²) per pass; n is small (visible-7 + tier-3-pool, typically
// <30). Single pass is sufficient because dropping A doesn't change
// what dominates B for any other A' — dominance is computed against
// the input set, not the working set.
export function applyStrictDominance(
  cards: BufferedCard[],
  itineraries: EnrichedItinerary[],
): DominanceResult {
  const drops: DominanceDrop[] = [];
  const dropped: BufferedCard[] = [];
  const droppedKeys = new Set<string>();

  for (const a of cards) {
    let dom: DominanceDrop | null = null;
    for (const b of cards) {
      if (droppedKeys.has(b.group_key)) continue;
      const result = checkDominance(b, a, itineraries);
      if (result) {
        dom = result;
        break;
      }
    }
    if (dom) {
      drops.push(dom);
      dropped.push(a);
      droppedKeys.add(a.group_key);
    }
  }

  const kept = cards.filter((c) => !droppedKeys.has(c.group_key));
  return {
    kept,
    dropped,
    diagnostics: {
      dropped_count: drops.length,
      drops,
    },
  };
}
