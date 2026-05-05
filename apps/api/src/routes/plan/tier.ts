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

// ─── Types ──────────────────────────────────────────────────────────

export type Tier = 1 | 2 | 3;

export type TierReason =
  // Tier 3
  | "proximity_violation"
  | "depart_cutoff_exceeded"
  // Tier 2
  | "transfer_ceiling_exceeded"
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
  };
}
