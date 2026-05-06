// Phase 4 of the routing pipeline rebuild — experience-cost scoring.
// Pure function over an AggregatedCard + its source itineraries.
// Lower score = better; the v2 pipeline sorts cards by score
// ascending and returns them in that order.
//
// Calibration sources (rebuild brief):
//   - Walk = 1.0 (HSL/Trimet production calibration; below the
//     academic Wardman 2.0 which hides obvious interchanges)
//   - Initial wait = 1.0 (waiting at home is fine)
//   - Wait at stop = 1.3 (exposed mid-trip wait)
//   - Transfer wait = 1.0 × (1 + risk_premium(connecting_headway))
//   - Mode factor (per-leg, by that leg's mode and ride duration)
//     captures Israel-specific reality that trains aren't well
//     integrated with cities — short rail rides carry fixed access
//     cost that only amortizes over long rides
//   - Transfer penalty = 300s (5-min equivalent), flat per transfer
//
// Scoped to one card. No side effects, no DB. Phase 4 doesn't tier-
// classify or apply missed-cycle ranking — that's Phases 5 and 6.

import type {
  AggregatedCard,
  EnrichedItinerary,
} from "./aggregate";

// ─── Cost weights ───────────────────────────────────────────────────

export const WEIGHTS = {
  // Per-second weights for time spent in each state.
  INITIAL_WAIT: 1.0,
  WAIT_AT_STOP: 1.3,
  TRANSFER_WAIT: 1.0,
  WALK: 1.0,
  IN_VEHICLE: 1.0,
  // Flat per-transfer add (in seconds-equivalent). Captures the
  // psychological "switch vehicles" cost separate from waiting time.
  TRANSFER_PENALTY: 300,
} as const;

// Floor multiplier on the connector-wait term. Even when MOTIS
// schedules a 0-second connection (its optimizer minimizes inter-leg
// gap by tying arrival to departure), charge transfer_wait as if the
// rider waited at least HEADWAY_FLOOR_RATIO × headway. This captures
// the missed-cycle risk that risk_premium alone can't model: any
// positive risk_premium times an actual_gap of 0 is still 0, so the
// risk dimension silently disappears from MOTIS-tight connections.
//
// 0.5 = random-arrival expected wait (textbook). The rider doesn't
// know exactly when their connection will arrive; under independent
// SIRI uncertainty, expected wait is half a headway.
//
// Tunable. Increase if real-world experience shows the floor is too
// soft (riders still get bad-feeling connections through to the top).
// Decrease (toward 0.25) if SIRI is wired up and the rider has live
// arrival data to ground their boarding decisions.
export const HEADWAY_FLOOR_RATIO = 0.5;

// ─── Mode classification ────────────────────────────────────────────

export type ModeBucket = "BUS" | "LRT" | "TRAIN";

// Map MOTIS leg.mode strings (which MOTIS derives from GTFS
// route_type) to scoring buckets. MoT GTFS audited route_types:
//   0    → LRT (TLV Red Line, JLM Light Rail)
//   2    → TRAIN (Israel Railways)
//   3    → BUS (vast majority)
//   5    → cable car (Haifa Carmelit) — LRT-class for our purposes
//   8    → horse-drawn (tourist edge case) — BUS fallback
//   715  → demand-responsive bus — BUS
// MOTIS turns these into the strings below before they reach us.
// Unknown modes default to BUS (conservative — no mode_factor
// preference).
export function legModeBucket(motisMode: string): ModeBucket {
  const m = motisMode.toUpperCase();
  if (
    m === "TRAM" ||
    m === "LIGHT_RAIL" ||
    m === "CABLE_CAR" ||
    m === "FUNICULAR" ||
    m === "AERIAL_LIFT" ||
    m === "GONDOLA"
  ) {
    return "LRT";
  }
  if (
    m === "RAIL" ||
    m === "REGIONAL_RAIL" ||
    m === "TRAIN" ||
    m === "SUBWAY" ||
    m === "METRO" ||
    m === "HIGH_SPEED_RAIL" ||
    m === "COMMUTER_RAIL" ||
    m === "MONORAIL"
  ) {
    return "TRAIN";
  }
  // BUS, TROLLEYBUS, BUS_RAPID, FERRY, anything else
  return "BUS";
}

// ─── Mode factor (per-leg by ride duration) ─────────────────────────

// Trip-length-contextual factor for the in-vehicle cost. Per-leg, by
// THAT leg's duration and mode — NOT global on the whole trip. A
// short rail leg in a long itinerary still gets the under-30-min
// train factor (1.2 penalty) because the access cost (walk to
// station + platform wait + walk from station) is a fixed overhead
// that only amortizes over long rides.
//
// In Israel specifically: trains aren't well integrated with the
// city. Stations are far from points of interest. On a 25-min trip,
// riders prefer a direct bus over a train + walk.
//
// LRT (TLV Red Line, JLM Light Rail) sits between bus and train —
// many stops, integrated with city, dedicated lanes (more reliable
// than bus). Slight preference (0.95) at all trip lengths.
export function modeFactor(
  rideDurationSec: number,
  mode: ModeBucket,
): number {
  const minutes = rideDurationSec / 60;
  if (minutes < 30) {
    if (mode === "TRAIN") return 1.2;
    if (mode === "LRT") return 0.95;
    return 1.0; // BUS
  }
  if (minutes < 60) {
    if (mode === "TRAIN") return 1.0;
    if (mode === "LRT") return 0.95;
    return 1.0;
  }
  // >= 60 min
  if (mode === "TRAIN") return 0.85;
  if (mode === "LRT") return 0.95;
  return 1.0;
}

// ─── Risk premium for transfer waits ────────────────────────────────

// Connecting headway → premium added to TRANSFER_WAIT. Higher
// headway means missing the connection costs you more (you wait a
// full headway), so the wait carries more weight in the cost
// function. Null headway means no data — trust the schedule, no
// premium (the model's "don't penalize the rider for our missing
// data" rule).
export function riskPremium(
  headwaySeconds: number | null | undefined,
): number {
  if (headwaySeconds == null) return 0;
  const minutes = headwaySeconds / 60;
  if (minutes <= 5) return 0.0;
  if (minutes <= 8) return 0.2;
  if (minutes <= 12) return 0.5;
  if (minutes <= 20) return 0.8;
  return 1.2;
}

// ─── Score breakdown ────────────────────────────────────────────────

export type ScoreBreakdown = {
  // Each component is the contribution to the total cost (in
  // seconds-equivalent). Total = sum.
  initial_wait: number;
  walk: number;
  in_vehicle: number;
  wait_at_stop: number;
  transfer_wait: number;
  transfer_penalty: number;
  // Counts for diagnostic readability
  transit_leg_count: number;
  transfer_count: number;
};

export type ScoredCard = AggregatedCard & {
  score: number;
  score_breakdown: ScoreBreakdown;
};

export type ScoreContext = {
  // The reference time for "initial wait" — typically the user's
  // search-for-time. plan.ts passes the request's `time` parsed as a
  // Date, falling back to "now" if the request didn't specify.
  now: Date;
};

// ─── Public entry ───────────────────────────────────────────────────

export function scoreCard(
  card: AggregatedCard,
  itineraries: EnrichedItinerary[],
  context: ScoreContext,
): { score: number; breakdown: ScoreBreakdown } {
  const breakdown: ScoreBreakdown = {
    initial_wait: 0,
    walk: 0,
    in_vehicle: 0,
    wait_at_stop: 0,
    transfer_wait: 0,
    transfer_penalty: 0,
    transit_leg_count: 0,
    transfer_count: 0,
  };

  const rep = itineraries[card.representative_idx];
  if (!rep) {
    // Defensive — should never happen given Phase 3's representative_idx
    // construction, but a missing rep would otherwise crash with NaN.
    return { score: Infinity, breakdown };
  }

  // Initial wait: from search time to the itinerary's first leg.
  const startMs = new Date(rep.start_time).getTime();
  const nowMs = context.now.getTime();
  const initialWaitSec = Math.max(0, (startMs - nowMs) / 1000);
  breakdown.initial_wait = WEIGHTS.INITIAL_WAIT * initialWaitSec;

  // Walk through legs. Track waits between legs, in-vehicle costs,
  // transit-leg count.
  //
  // transitSlotIdx tracks position into card.transit_slots — the
  // slot index of the NEXT transit leg we'll see (or, equivalently,
  // the index of the transit leg currently being processed when
  // we're inside the post-leg block). This lets us look up the
  // slot's effective_headway_seconds for risk-premium calculation
  // on connector waits, instead of the leg's single-line headway.
  // Slot effective headway captures multi-line boarding strategy
  // (e.g. [24, 25, 125, 126] has lower missed-cycle risk than [21]
  // alone), which leg.headway_seconds can't represent.
  let transitSeen = false;
  let transitSlotIdx = 0;
  for (let i = 0; i < rep.legs.length; i++) {
    const leg = rep.legs[i];

    // Wait BEFORE this leg (gap between prev.end and this.start).
    // Only counts when the next leg is a transit leg — gaps before
    // a WALK leg have no stop-environment exposure.
    if (i > 0) {
      const prev = rep.legs[i - 1];
      const gapSec = Math.max(
        0,
        (new Date(leg.start_time).getTime() -
          new Date(prev.end_time).getTime()) /
          1000,
      );
      if (leg.mode.toUpperCase() !== "WALK") {
        if (!transitSeen) {
          // Wait at the boarding stop before the FIRST transit leg.
          // Higher than initial wait (exposure to stop environment),
          // no risk premium (rider chose to leave home knowing the
          // schedule). No floor applied — initial-wait term covers
          // pre-trip planning anxiety, this is just the residual.
          if (gapSec > 0) {
            breakdown.wait_at_stop += WEIGHTS.WAIT_AT_STOP * gapSec;
          }
        } else {
          // Wait at a transfer stop between transit legs. Risk
          // premium scales by the connecting SLOT's combined
          // headway across all boardable lines — missing one line
          // means waiting for any of the slot's lines, not
          // specifically the rep leg's line.
          //
          // Fallback to leg.headway_seconds when slot data is
          // missing (defensive — should be present post-aggregate).
          const slotHeadway =
            card.transit_slots[transitSlotIdx]?.effective_headway_seconds ??
            leg.headway_seconds;
          // Headway floor: even when MOTIS optimizes gap to 0,
          // charge transfer_wait as if the rider waited
          // HEADWAY_FLOOR_RATIO × headway. The floor MUST be
          // evaluated even when gapSec is 0 — that's the whole
          // point. (A naive `if gapSec > 0` short-circuits past
          // it, defeating the floor on every schedule-tight
          // connection.) When gapSec > floor, gap dominates.
          const floorSec =
            typeof slotHeadway === "number" && slotHeadway > 0
              ? slotHeadway * HEADWAY_FLOOR_RATIO
              : 0;
          const effectiveGap = Math.max(gapSec, floorSec);
          if (effectiveGap > 0) {
            const premium = riskPremium(slotHeadway);
            breakdown.transfer_wait +=
              WEIGHTS.TRANSFER_WAIT * effectiveGap * (1 + premium);
          }
        }
      }
    }

    // The leg's own cost.
    if (leg.mode.toUpperCase() === "WALK") {
      breakdown.walk += WEIGHTS.WALK * leg.duration_seconds;
    } else {
      const bucket = legModeBucket(leg.mode);
      const factor = modeFactor(leg.duration_seconds, bucket);
      breakdown.in_vehicle +=
        WEIGHTS.IN_VEHICLE * leg.duration_seconds * factor;
      breakdown.transit_leg_count += 1;
      transitSeen = true;
      transitSlotIdx += 1;
    }
  }

  breakdown.transfer_count = Math.max(
    0,
    breakdown.transit_leg_count - 1,
  );
  breakdown.transfer_penalty =
    WEIGHTS.TRANSFER_PENALTY * breakdown.transfer_count;

  const score =
    breakdown.initial_wait +
    breakdown.walk +
    breakdown.in_vehicle +
    breakdown.wait_at_stop +
    breakdown.transfer_wait +
    breakdown.transfer_penalty;

  return { score, breakdown };
}

// Convenience batch scorer + sorter. Returns cards with score +
// breakdown attached, sorted by score ascending (best first).
export function scoreAndSort(
  cards: AggregatedCard[],
  itineraries: EnrichedItinerary[],
  context: ScoreContext,
): ScoredCard[] {
  const scored: ScoredCard[] = cards.map((card) => {
    const { score, breakdown } = scoreCard(card, itineraries, context);
    return { ...card, score, score_breakdown: breakdown };
  });
  scored.sort((a, b) => a.score - b.score);
  return scored;
}
