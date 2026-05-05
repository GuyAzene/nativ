// Phase 6 of the routing pipeline rebuild — missed-cycle buffer
// ranking. Adjusts scores within the shipped set so transfers whose
// time savings don't survive a missed connection rank below their
// simpler alternatives. Pure function over TieredCard[] + the source
// itinerary array.
//
// Per the rebuild brief:
//   buffer = clamp(5 min, 10% × trip_duration, 15 min)
//   transfer earns competitive rank if:
//     (transfer_savings - connecting_headway) > buffer
//
// This is a RANKING heuristic, not a visibility filter. Cards stay
// visible regardless of whether their savings survive — Phase 6 only
// reorders. The brief is explicit: "show what exists, let comparison
// do the ranking."
//
// When the rule does NOT fire:
//   - No simpler alternative exists (this transfer is the only path)
//   - Direct card with no transfers (no buffer to compute)
//
// When it fires:
//   - Direct exists + transfer saves marginally + headway is high
//     → transfer ranks below direct (both still show)
//   - Two transfer options at different transfer counts → simpler
//     wins on equal savings

import type { TieredCard } from "./tier";
import type { EnrichedItinerary } from "./aggregate";

// ─── Tunable thresholds ─────────────────────────────────────────────

// 5-min floor: even on short trips, a transfer needs at least this
// much savings (above headway risk) to rank competitively. Below the
// floor, a 30-min direct vs a 30-min transfer with identical end
// times → transfer demoted (the rider gets nothing for the switch).
export const BUFFER_MIN_SEC = 300;

// 15-min ceiling: on very long trips, requiring 30% of trip duration
// would silly. A 6-hour intercity trip shouldn't need 36 min of
// savings buffer to justify a transfer.
export const BUFFER_MAX_SEC = 900;

// 10% of trip duration is the middle of the curve. 30-min trip → 3
// min nominal, but the floor pulls it to 5 min. 90-min trip → 9 min.
// 200-min trip → 20 min nominal, but the ceiling caps it at 15 min.
export const BUFFER_FRACTION = 0.10;

// ─── Helpers ────────────────────────────────────────────────────────

function bufferFor(durationSec: number): number {
  return Math.max(
    BUFFER_MIN_SEC,
    Math.min(durationSec * BUFFER_FRACTION, BUFFER_MAX_SEC),
  );
}

// Max headway across the connector legs (transit legs after the
// first transit leg). The brief: "for a multi-transfer trip, each
// transfer's risk premium uses its own connecting line's headway."
// For ranking, the WORST connector dominates — that's the riskiest
// connection, the one that bounds the rider's exposure to a missed
// cycle.
//
// null/undefined headways treated as 0 (trust schedule, no risk
// premium) — matches the rule in score.ts's riskPremium.
function maxConnectorHeadway(it: EnrichedItinerary): number {
  let maxH = 0;
  let firstSeen = false;
  for (const leg of it.legs) {
    if (leg.mode.toUpperCase() === "WALK") continue;
    if (!firstSeen) {
      firstSeen = true;
      continue;
    }
    const h = leg.headway_seconds;
    if (typeof h === "number" && h > maxH) maxH = h;
  }
  return maxH;
}

// ─── Types ──────────────────────────────────────────────────────────

export type BufferedCard = TieredCard & {
  // Penalty added to score by the buffer rule (in seconds-equivalent).
  // 0 means no penalty applied (either the rule didn't fire, or
  // savings were robust above the buffer).
  buffer_adjustment: number;
  // group_key of the simpler alternative this card was compared
  // against. Stable across the post-adjustment sort (unlike an array
  // index). null if no simpler alternative existed.
  best_simpler_alt_group_key: string | null;
  // savings - max_connector_headway. null when the rule didn't fire.
  // Negative values mean this transfer is SLOWER than its simpler
  // alternative (heavily penalized).
  effective_savings_seconds: number | null;
  // The buffer threshold used for this card, in seconds. null when
  // the rule didn't fire.
  buffer_seconds: number | null;
};

// ─── Public entry ───────────────────────────────────────────────────

export function applyMissedCycleBuffer(
  cards: TieredCard[],
  itineraries: EnrichedItinerary[],
): BufferedCard[] {
  // Initialize buffered envelopes — score is mutable; everything
  // else is carried forward from the tiered card.
  const buffered: BufferedCard[] = cards.map((c) => ({
    ...c,
    buffer_adjustment: 0,
    best_simpler_alt_group_key: null,
    effective_savings_seconds: null,
    buffer_seconds: null,
  }));

  // For each card with at least one transfer, find the fastest
  // simpler alternative (strictly fewer transfers) within the
  // shipped set. Compute the buffer penalty; add to score.
  for (let i = 0; i < buffered.length; i++) {
    const c = buffered[i];
    const cTransfers = c.score_breakdown.transfer_count;
    if (cTransfers === 0) continue;

    const cIt = itineraries[c.representative_idx];
    if (!cIt) continue;

    let bestAlt: BufferedCard | null = null;
    let bestAltDur = Infinity;
    for (let j = 0; j < buffered.length; j++) {
      if (i === j) continue;
      const alt = buffered[j];
      if (alt.score_breakdown.transfer_count >= cTransfers) continue;
      const altIt = itineraries[alt.representative_idx];
      if (!altIt) continue;
      if (altIt.duration_seconds < bestAltDur) {
        bestAltDur = altIt.duration_seconds;
        bestAlt = alt;
      }
    }
    if (bestAlt === null) continue;
    c.best_simpler_alt_group_key = bestAlt.group_key;

    // Savings = how much faster THIS card is than the simpler alt.
    // Positive = transfer is genuinely faster. Negative = transfer
    // is slower (and gets a heavier penalty).
    const savings = bestAltDur - cIt.duration_seconds;
    const connectingHeadway = maxConnectorHeadway(cIt);
    const effSavings = savings - connectingHeadway;
    const buf = bufferFor(cIt.duration_seconds);

    c.effective_savings_seconds = effSavings;
    c.buffer_seconds = buf;

    // Penalty proportional to vulnerability. effSavings > buf →
    // robust transfer, 0 penalty. effSavings = buf → exactly at
    // threshold, 0 penalty. effSavings = 0 → buf penalty (5-15 min
    // equivalent). effSavings < 0 (slower than alt) → buf + |gap|
    // penalty (heavy demotion).
    const penalty = Math.max(0, buf - effSavings);
    c.buffer_adjustment = penalty;
    c.score += penalty;
  }

  // Re-sort by adjusted score (lower = better).
  buffered.sort((a, b) => a.score - b.score);
  return buffered;
}
