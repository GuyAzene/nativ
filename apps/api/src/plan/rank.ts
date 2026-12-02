// Order the cards, and drop cards that would look identical on screen.

import { facts } from "./facts";
import { compareLineNames } from "./merge";
import { isWalkCard } from "./cards";
import type { Card, PlanContext } from "./types";

const MIN = 60;

// What the rider sees: the first (lowest) line of each ride, "24 > 347".
export function displayedChain(c: Card): string {
  if (isWalkCard(c)) return "WALK";
  return c.slots
    .map((s) => s.lines.map((l) => l.route_short_name).filter(Boolean).sort(compareLineNames)[0] ?? "")
    .join(">");
}

// Two cards that show the same chain are one choice to the rider. Keeps the
// first card of each chain, so pass the cards in order of preference.
export function oneCardPerChain(cards: Card[]): Card[] {
  const seen = new Set<string>();
  return cards.filter((c) => {
    const k = displayedChain(c);
    return !seen.has(k) && !!seen.add(k);
  });
}

// Cheapest generalized cost first, then a simplicity nudge: riders accept a
// few minutes to avoid a transfer (Google takes a route 14 min slower to
// skip one). A card with fewer transfers moves up above a busier card when
// it arrives at most BAND later and walks at most SLACK more. A card with no
// transfer at all gets the widest band, because "just take the 24" is what
// riders most often want.
const BAND_TO_DIRECT_SEC = 14 * MIN;
const BAND_TWO_FEWER_SEC = 12 * MIN;
const BAND_ONE_FEWER_SEC = 11 * MIN;
const WALK_SLACK_TO_DIRECT_SEC = 10 * MIN;
const WALK_SLACK_SEC = 5 * MIN;

export const byCost = (cards: Card[]) => [...cards].sort((a, b) => a.gc - b.gc);

export function rank(cards: Card[], ctx: PlanContext): Card[] {
  const ranked = byCost(cards);
  for (let i = 0; i < ranked.length; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      const lead = ranked[i];
      const cand = ranked[j];
      if (isWalkCard(lead) || isWalkCard(cand)) continue;
      const saved = lead.transfers - cand.transfers;
      if (saved < 1) continue;
      const toDirect = cand.transfers === 0;
      const band = toDirect ? BAND_TO_DIRECT_SEC : saved >= 2 ? BAND_TWO_FEWER_SEC : BAND_ONE_FEWER_SEC;
      const slack = toDirect ? WALK_SLACK_TO_DIRECT_SEC : WALK_SLACK_SEC;
      const later = (facts(cand, ctx).arriveMs - facts(lead, ctx).arriveMs) / 1000;
      if (later <= band && facts(cand, ctx).walkSec <= facts(lead, ctx).walkSec + slack) {
        ranked.splice(j, 1);
        ranked.splice(i, 0, cand);
        break;
      }
    }
  }
  return ranked;
}
