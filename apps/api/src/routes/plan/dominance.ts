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
  // Why B beats A: line-superset, earlier arrival, or redundant
  // transfer (last-leg shape mirrors a direct alternative without
  // saving meaningful walking or arrival).
  reasons: Array<
    | "strict_line_superset"
    | "earlier_arrival"
    | "redundant_transfer"
    | "walking_tiebreak"
  >;
  // Diagnostic: how many extra lines B has across all slots.
  // Always populated for the strict-dominance rules; 0 for
  // redundant-transfer drops where the line comparison is on
  // overlap not subset.
  extra_lines_count: number;
  // Diagnostic: arrival delta in seconds (positive = A arrives later).
  // For redundant-transfer drops this is set to D.arrival - T.arrival
  // so the diagnostic reads like the existing rule.
  arrival_delta_seconds: number;
  // Redundant-transfer-only diagnostics: how much walking and arrival
  // T was supposedly saving vs D. Both in seconds. Absent for the
  // strict-dominance rules.
  walking_savings_seconds?: number;
  arrival_savings_seconds?: number;
};

export type DominanceResult = {
  kept: BufferedCard[];
  dropped: BufferedCard[];
  diagnostics: {
    dropped_count: number;
    drops: DominanceDrop[];
    // Subset of dropped_count attributable to the redundant-transfer
    // rule (vs the existing strict-dominance rules). Useful for
    // tuning the 5-min/3-min thresholds without losing the original
    // rule's signal.
    redundant_transfer_dropped_count: number;
    // Subset of dropped_count attributable to the walking-tiebreak
    // rule. Fires only when (boarding_parent, alighting_parent,
    // line set, arrival_time) are all equal between two cards and
    // walking_seconds differs — drops the higher-walking card.
    walking_tiebreak_dropped_count: number;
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

// ─── Redundant-transfer thresholds ──────────────────────────────────
//
// A transfer card T is dropped against a direct card D when T's last
// leg shape mirrors D (same alighting parent, line overlap) and T
// fails to earn its place by saving meaningful walking OR arriving
// meaningfully earlier.
//
// 5-min walking floor: a transfer that saves only 3-4 min of walking
// vs a direct option doesn't justify its cost (extra wait at transfer,
// missed-cycle risk, additional cognitive load). Below 5 min the
// rider would rather walk a bit more and stay on one bus.
//
// 3-min arrival floor: same principle, time-axis. A transfer that
// arrives 1-2 min earlier than the direct alternative is within the
// noise of headway variance — not a real edge.
//
// Either edge alone (≥5 min walking saved OR ≥3 min earlier arrival)
// keeps T. Both must fall short for the drop to fire. Calibrated to
// the OD where Guy reported the issue (TLV 06:00, 3 of 7 visible cards
// were redundant-transfer to the same end-line, all under both
// thresholds).
const REDUNDANT_TRANSFER_WALKING_THRESHOLD_S = 300;
const REDUNDANT_TRANSFER_ARRIVAL_THRESHOLD_S = 180;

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
  if (!lineAdvantage && !arrivalAdvantage) {
    // Walking tiebreak. When boarding_parent, alighting_parent,
    // mode_pattern, line set, and arrival are all equal between two
    // cards, the only thing that can differ is the intermediate
    // transfer stops — i.e. how much the rider walks between legs.
    // The earlier subset gate (isSubsetOf with equal aLineCount and
    // bLineCount) confirms the line sets are per-slot equal here, so
    // walking is the only objective axis left. Drop the higher-walking
    // card.
    //
    // Real-device case: TLV→Reichman at 11:00 IDT surfaced two
    // BUS[24,25,125,126]→BUS[347] cards with identical arrival
    // (09:02:41) and identical line sets, differing only in walking
    // (19 min vs 22 min). Neither strict_line_superset nor
    // earlier_arrival fires; without this rule both stay visible as
    // duplicates the rider can't distinguish.
    //
    // Narrow on purpose:
    //   - Line counts must be EQUAL (per-slot equal via isSubsetOf
    //     both ways at equal size). When B has more lines OR arrives
    //     earlier, the existing rules above already win.
    //   - Arrival must be STRICTLY equal (bArr === aArr). The outer
    //     gate's 60s tolerance allows multi-line dominance on
    //     slightly-later arrivals (existing strict_line_superset
    //     case), but applying that tolerance to walking-tiebreak
    //     would let B drop A while A arrives earlier than B — A is
    //     strictly better on the arrival axis. WT must only fire on
    //     true arrival ties; the rest is the existing rules' job.
    if (aLineCount === bLineCount && bArr === aArr) {
      const aWalk = totalWalkingSeconds(aRep);
      const bWalk = totalWalkingSeconds(bRep);
      if (bWalk < aWalk) {
        return {
          dropped_group_key: a.group_key,
          dominator_group_key: b.group_key,
          reasons: ["walking_tiebreak"],
          extra_lines_count: 0,
          arrival_delta_seconds: 0,
          walking_savings_seconds: aWalk - bWalk,
        };
      }
    }
    return null;
  }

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

// Sum of WALK leg durations across an itinerary, in seconds. Used by
// the redundant-transfer rule to measure whether a transfer card
// genuinely saves walking vs its direct alternative.
function totalWalkingSeconds(it: EnrichedItinerary): number {
  let s = 0;
  for (const leg of it.legs) {
    if (leg.mode.toUpperCase() === "WALK") s += leg.duration_seconds;
  }
  return s;
}

// Does a direct card D dominate a transfer card T as a redundant
// transfer? Returns null if not, else a DominanceDrop record.
//
// Rule (from real-device feedback 2026-05-07):
//   T has 2+ transit slots, D has exactly 1.
//   D is in tier 1 (still in the visible set on its own merit).
//   T's LAST transit slot's lines overlap with D's lines (any common
//     route_short_name from the displayed slot.lines, including
//     enrichment additions — the rider perceives them all as
//     boardable).
//   T's alighting_parent == D's alighting_parent (both end at the
//     same physical hub).
//   T fails the "earn your place" test:
//     dWalk - tWalk     <  REDUNDANT_TRANSFER_WALKING_THRESHOLD_S  AND
//     dArrival - tArrival <  REDUNDANT_TRANSFER_ARRIVAL_THRESHOLD_S
//
// If T saves ≥5 min walking OR arrives ≥3 min earlier, the transfer
// earned its place; we keep it. Both must fall short for the drop.
//
// Why displayed lines (with enrichment) and not MOTIS-only: enrichment
// proves that the line-X serves D.boarding_parent → D.alighting_parent
// with ≥10 trips/day, so the rider COULD ride it direct. If T's last
// leg is line X to D's alighting parent, T effectively brings the
// rider to where the enriched-D would have anyway, and the redundancy
// holds in the rider's mental model.
function checkRedundantTransfer(
  transfer: BufferedCard,
  candidates: BufferedCard[],
  droppedKeys: Set<string>,
  itineraries: EnrichedItinerary[],
): DominanceDrop | null {
  if (transfer.transit_slots.length < 2) return null;

  const tRep = itineraries[transfer.representative_idx];
  if (!tRep) return null;

  const lastSlot = transfer.transit_slots[transfer.transit_slots.length - 1];
  const lastLines = new Set(
    lastSlot.lines.map((l) => l.route_short_name),
  );
  if (lastLines.size === 0) return null;

  const tWalkSec = totalWalkingSeconds(tRep);
  const tArrMs = new Date(tRep.end_time).getTime();

  for (const d of candidates) {
    if (d === transfer) continue;
    if (droppedKeys.has(d.group_key)) continue;
    if (d.tier !== 1) continue;
    if (d.transit_slots.length !== 1) continue;
    if (d.alighting_parent !== transfer.alighting_parent) continue;

    const dSlot = d.transit_slots[0];
    let hasOverlap = false;
    for (const dLine of dSlot.lines) {
      if (lastLines.has(dLine.route_short_name)) {
        hasOverlap = true;
        break;
      }
    }
    if (!hasOverlap) continue;

    const dRep = itineraries[d.representative_idx];
    if (!dRep) continue;

    const dWalkSec = totalWalkingSeconds(dRep);
    const dArrMs = new Date(dRep.end_time).getTime();

    // Positive walkingSavings = T walks LESS than D (T's advantage).
    // Positive arrivalSavings = T arrives EARLIER than D (T's advantage).
    const walkingSavings = dWalkSec - tWalkSec;
    const arrivalSavings = Math.round((dArrMs - tArrMs) / 1000);

    if (
      walkingSavings < REDUNDANT_TRANSFER_WALKING_THRESHOLD_S &&
      arrivalSavings < REDUNDANT_TRANSFER_ARRIVAL_THRESHOLD_S
    ) {
      return {
        dropped_group_key: transfer.group_key,
        dominator_group_key: d.group_key,
        reasons: ["redundant_transfer"],
        // No line-superset semantics here — overlap, not subset.
        extra_lines_count: 0,
        // For diagnostic readability, mirror the existing field's
        // sign convention: positive = T arrives later than D.
        arrival_delta_seconds: -arrivalSavings,
        walking_savings_seconds: walkingSavings,
        arrival_savings_seconds: arrivalSavings,
      };
    }
  }
  return null;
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

  // Second pass: redundant-transfer rule. Runs after the strict-
  // dominance rules so a transfer T that's already strictly dominated
  // (line-superset / earlier-arrival) won't double-fire here. Iterate
  // the original input order so dominator-D candidates are stable
  // against droppedKeys regardless of pass.
  let redundantTransferDropped = 0;
  for (const t of cards) {
    if (droppedKeys.has(t.group_key)) continue;
    const drop = checkRedundantTransfer(t, cards, droppedKeys, itineraries);
    if (drop) {
      drops.push(drop);
      dropped.push(t);
      droppedKeys.add(t.group_key);
      redundantTransferDropped += 1;
    }
  }

  const kept = cards.filter((c) => !droppedKeys.has(c.group_key));
  // Walking-tiebreak count is derivable from drops without a separate
  // accumulator: each walking-tiebreak fire is exactly one drop with
  // reasons === ['walking_tiebreak']. Tally for the diagnostic.
  const walkingTiebreakDropped = drops.filter((d) =>
    d.reasons.includes("walking_tiebreak"),
  ).length;
  return {
    kept,
    dropped,
    diagnostics: {
      dropped_count: drops.length,
      drops,
      redundant_transfer_dropped_count: redundantTransferDropped,
      walking_tiebreak_dropped_count: walkingTiebreakDropped,
    },
  };
}
