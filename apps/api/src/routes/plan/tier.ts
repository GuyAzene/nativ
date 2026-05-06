// Phase 5 of the routing pipeline rebuild — tier classification.
// Pure function over scored cards. Decides which cards to actually
// SHOW (Tier 1), which to hold in reserve (Tier 2 fallback), and
// which to dismiss entirely (Tier 3).
//
// Per the rebuild brief and Reading A clarified yesterday:
//   - Tier 3: dismiss (truncated, depart-cutoff exceeded, geographic
//     anomaly)
//   - Tier 2: fallback only (3+ transfers; structurally weird;
//     strict subset of a Tier 1 card)
//   - Tier 1: default visible
//   - Output rule: ship Tier 1 if non-empty, else Tier 2 (the Eilat
//     fallback). Tier 3 always dismissed.
//
// Phase 5 implements the cleanly-defined rules. Strict-subset and
// "structurally weird" classifications need more nuance; they're
// deferred to follow-up. The transfer-ceiling rule + depart-cutoff +
// proximity dismissal cover the cases that motivated tier
// classification (Eilat fallback, truncation defense, late-departure
// hiding).
//
// Phase 6 will add the missed-cycle buffer rule that promotes a
// 3+-transfer card to Tier 1 when its alternatives are 2h+ longer
// (the genuinely-faster-but-more-transfers case). Phase 5 leaves
// such cards in Tier 2; Phase 6 is the right place for the savings
// comparison.

import type { ScoredCard } from "./score";
import type { EnrichedItinerary } from "./aggregate";

// ─── Tunable thresholds ─────────────────────────────────────────────

// Cards whose representative starts later than this far past the
// search time get dismissed (Tier 3). Matches the mobile aggregator's
// long-standing 60-min depart-cutoff. Late-departure cards that
// scored to the bottom in Phase 4 stop polluting the visible set.
export const DEPART_CUTOFF_SEC = 60 * 60;

// Cards with strictly more than this many transfers go to Tier 2 by
// default. Phase 6 may promote them back to Tier 1 if they save 2h+
// over alternatives (the Eilat case structure).
export const TIER_1_MAX_TRANSFERS = 2;

// 2-transfer demote: when at least this many 1-or-fewer-transfer
// cards are in Tier 1 with arrivals within
// TWO_XFER_DEMOTE_ARRIVAL_WINDOW_SEC of the best 1-transfer arrival,
// demote any 2-transfer cards out of Tier 1. The rider preference is
// "if I have a reasonable 1-transfer alternative, don't make me look
// at 2-transfer cards." Threshold of 1 (i.e. even ONE good 1-xfer
// alternative is enough to suppress 2-xfer cards) is what the rider
// asked for; tightening to ≥2 or ≥3 would soften the rule.
export const TWO_XFER_DEMOTE_MIN_ALTS = 1;
export const TWO_XFER_DEMOTE_ARRIVAL_WINDOW_SEC = 30 * 60;

// ─── Types ──────────────────────────────────────────────────────────

export type Tier = 1 | 2 | 3;

export type TierReason =
  // Tier 3
  | "proximity_violation"
  | "depart_cutoff_exceeded"
  // Tier 2
  | "transfer_ceiling_exceeded"
  | "demoted_two_xfer_when_one_xfer_abundant"
  // Tier 1 default
  | "default";

export type TieredCard = ScoredCard & {
  tier: Tier;
  tier_reason: TierReason;
};

export type TierContext = {
  now: Date;
  // Set of card group_keys flagged as proximity violations by
  // aggregate.ts. Phase 3 records them in diagnostics; Phase 5
  // dismisses them. Cleaner than re-running the check here.
  proximity_violation_group_keys: Set<string>;
};

export type TierResult = {
  // The cards to actually display. Tier 1 if any exists; Tier 2
  // otherwise. Tier 3 always excluded.
  shipped: TieredCard[];
  // Every card classified, regardless of whether it ships. Useful
  // for debugging and for the response-side diagnostics block.
  all_classified: TieredCard[];
  // Whether the shipped set came from the Tier 2 fallback. True
  // means Tier 1 was empty and we surfaced Tier 2 anyway. The mobile
  // UI can render a "we found these but they're long" banner if it
  // wants.
  fallback_active: boolean;
  // Counts per tier for diagnostics.
  counts: { tier_1: number; tier_2: number; tier_3: number };
  // Number of cards demoted by the 2-xfer-when-1-xfer-abundant rule.
  // 0 when the rule didn't fire.
  two_xfer_demoted_count: number;
};

// ─── Classification ─────────────────────────────────────────────────

function classifyOne(
  card: ScoredCard,
  itineraries: EnrichedItinerary[],
  context: TierContext,
): { tier: Tier; reason: TierReason } {
  // Tier 3 first — dismissals take priority over categorization.

  if (context.proximity_violation_group_keys.has(card.group_key)) {
    return { tier: 3, reason: "proximity_violation" };
  }

  const rep = itineraries[card.representative_idx];
  if (rep) {
    const startMs = new Date(rep.start_time).getTime();
    const cutoffMs = context.now.getTime() + DEPART_CUTOFF_SEC * 1000;
    if (startMs > cutoffMs) {
      return { tier: 3, reason: "depart_cutoff_exceeded" };
    }
  }

  // Tier 2 — fallback-only categorizations.

  if (card.score_breakdown.transfer_count > TIER_1_MAX_TRANSFERS) {
    return { tier: 2, reason: "transfer_ceiling_exceeded" };
  }

  // Tier 1 default.
  return { tier: 1, reason: "default" };
}

// ─── Public entry ───────────────────────────────────────────────────

export function classifyTiers(
  cards: ScoredCard[],
  itineraries: EnrichedItinerary[],
  context: TierContext,
): TierResult {
  const all_classified: TieredCard[] = cards.map((card) => {
    const { tier, reason } = classifyOne(card, itineraries, context);
    return { ...card, tier, tier_reason: reason };
  });

  // Apply the 2-xfer demote pass: if we have at least
  // TWO_XFER_DEMOTE_MIN_ALTS Tier-1 cards with ≤1 transfer arriving
  // within TWO_XFER_DEMOTE_ARRIVAL_WINDOW_SEC of the best 1-or-fewer-
  // transfer arrival, demote every Tier-1 card with ≥2 transfers to
  // Tier 2. Rider preference: surfacing 2-xfer cards next to a
  // perfectly fine 1-xfer alternative is noise.
  const tier1OneXferOrLess = all_classified.filter(
    (c) =>
      c.tier === 1 && c.score_breakdown.transfer_count <= 1,
  );
  let two_xfer_demoted_count = 0;
  if (tier1OneXferOrLess.length >= TWO_XFER_DEMOTE_MIN_ALTS) {
    // Reference: best (earliest) arrival across the qualifying
    // 1-or-fewer-xfer set.
    let bestArrivalMs = Infinity;
    for (const c of tier1OneXferOrLess) {
      const it = itineraries[c.representative_idx];
      if (!it) continue;
      const arr = new Date(it.end_time).getTime();
      if (arr < bestArrivalMs) bestArrivalMs = arr;
    }
    // How many qualifying 1-or-fewer-xfer cards arrive within the
    // window of the best?
    let withinWindow = 0;
    if (Number.isFinite(bestArrivalMs)) {
      const windowMs =
        bestArrivalMs + TWO_XFER_DEMOTE_ARRIVAL_WINDOW_SEC * 1000;
      for (const c of tier1OneXferOrLess) {
        const it = itineraries[c.representative_idx];
        if (!it) continue;
        if (new Date(it.end_time).getTime() <= windowMs) withinWindow++;
      }
    }
    if (withinWindow >= TWO_XFER_DEMOTE_MIN_ALTS) {
      // Demote every Tier-1 card with ≥2 transfers.
      for (const c of all_classified) {
        if (c.tier === 1 && c.score_breakdown.transfer_count >= 2) {
          c.tier = 2;
          c.tier_reason = "demoted_two_xfer_when_one_xfer_abundant";
          two_xfer_demoted_count++;
        }
      }
    }
  }

  const tier1 = all_classified.filter((c) => c.tier === 1);
  const tier2 = all_classified.filter((c) => c.tier === 2);
  const tier3 = all_classified.filter((c) => c.tier === 3);

  const fallback_active = tier1.length === 0 && tier2.length > 0;
  const shipped = tier1.length > 0 ? tier1 : tier2;

  return {
    shipped,
    all_classified,
    fallback_active,
    counts: {
      tier_1: tier1.length,
      tier_2: tier2.length,
      tier_3: tier3.length,
    },
    two_xfer_demoted_count,
  };
}
