// Group OTP itineraries into cards. One card = one way of making the trip as
// the rider sees it; itineraries that differ only in which parallel line or
// which departure you catch fold into the same card.
//
// The grouping key is per ride, and deliberately asymmetric:
//   boarding: the STATION (parent_station). 24/25/125 from the same corner are
//             one choice, so their itineraries share a card and its lines add up.
//   alighting: the exact STOP. 347 and 39 ending at different stops are
//             different trips, so they stay separate cards.
//
// Then only the cards that earn their transfers go on (keepEarnedTransfers).

import { isWalk, msOf, transitLegs, type Card, type Itinerary, type Leg, type Line, type Slot } from "./types";

const rideKey = (l: Leg) => {
  const board = l.from.parent_station ?? l.from.stop_id ?? `${l.from.lat},${l.from.lon}`;
  const alight = l.to.stop_id ?? l.to.parent_station ?? `${l.to.lat},${l.to.lon}`;
  return `${l.mode}:${board}>${alight}`;
};

export const isWalkCard = (c: Card) => c.mode_pattern === "WALK";

const lineOf = (l: Leg): Line => ({
  route_short_name: l.route_short_name ?? "",
  route_id: l.route_id,
  route_type: l.route_type,
  agency_id: l.agency_id,
  headsign: l.headsign,
});

function slotOf(l: Leg, lines: Line[]): Slot {
  return {
    mode: l.mode,
    from_stop_id: l.from.stop_id,
    to_stop_id: l.to.stop_id,
    from_station: l.from.parent_station ?? l.from.stop_id,
    to_station: l.to.parent_station ?? l.to.stop_id,
    from_name: l.from.name,
    to_name: l.to.name,
    lines,
  };
}

// `its` are the request's itineraries; cards refer to them by index.
// Walk-only itineraries each become a card of their own, after the others.
export function groupIntoCards(its: Itinerary[]): Card[] {
  const groups = new Map<string, number[]>();
  const walks: number[] = [];
  const cards: Card[] = [];
  its.forEach((it, idx) => {
    const rides = transitLegs(it);
    if (rides.length === 0) {
      walks.push(idx);
      return;
    }
    const key = rides.map(rideKey).join("|");
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(idx);
  });

  for (const [key, idxs] of groups) {
    // The card shows the soonest departure (a bus in 16 min beats one in
    // 44 min even if it is a little slower); ties go to the shorter trip.
    const shown = idxs.reduce((a, b) => {
      const da = msOf(its[a].start_time);
      const db = msOf(its[b].start_time);
      if (da !== db) return db < da ? b : a;
      return its[b].duration_seconds < its[a].duration_seconds ? b : a;
    });
    const rides = transitLegs(its[shown]);
    const slots = rides.map((ride, i) => {
      const lines = new Map<string, Line>();
      for (const idx of idxs) {
        const l = transitLegs(its[idx])[i];
        if (l) lines.set(`${l.route_short_name}|${l.route_id}`, lineOf(l));
      }
      return slotOf(ride, [...lines.values()]);
    });
    cards.push({
      key,
      kind: "otp",
      mode_pattern: rides.map((l) => l.mode).join("-"),
      transfers: rides.length - 1,
      itinerary: shown,
      variants: idxs,
      slots,
      gc: 0,
    });
  }
  for (const idx of walks) cards.push(walkCard(idx));
  return cards;
}

// ── Transfers must be earned ──────────────────────────────────────────────
// Every card with the fewest transfers stays. A card with more transfers
// stays only if it beats every simpler card kept so far: it arrives at least
// EARN_SEC earlier, or its quick cost is no higher. That lets in the fast
// train with two changes and keeps out slow chains of buses. With fewer than
// 3 cards, the next level of transfers comes in as well.
//
// The cards come back cheapest first by the quick cost (riding + 1.75 x
// walking + waiting + 300 s per transfer). Later steps keep the first card on
// a tie, so this order matters.
const EARN_SEC = 5 * 60;
const MIN_CARDS = 3;

export function keepEarnedTransfers(cards: Card[], its: Itinerary[]): Card[] {
  const quick = new Map<Card, { cost: number; arriveMs: number }>();
  for (const c of cards) {
    const it = its[c.itinerary];
    let ride = 0, walk = 0;
    for (const l of it.legs) {
      if (isWalk(l.mode)) walk += l.duration_seconds;
      else ride += l.duration_seconds;
    }
    const wait = Math.max(0, (msOf(it.end_time) - msOf(it.start_time)) / 1000 - ride - walk);
    quick.set(c, { cost: ride + 1.75 * walk + wait + 300 * c.transfers, arriveMs: msOf(it.end_time) });
  }
  const transit = cards.filter((c) => !isWalkCard(c));
  const walkCards = cards.filter(isWalkCard);
  let kept: Card[];
  if (transit.length === 0) {
    kept = walkCards;
  } else {
    const fewest = Math.min(...transit.map((c) => c.transfers));
    kept = transit.filter((c) => c.transfers === fewest);
    for (const c of transit.filter((c) => c.transfers > fewest).sort((a, b) => a.transfers - b.transfers)) {
      const simpler = kept.filter((k) => k.transfers < c.transfers);
      const bestArrive = Math.min(...simpler.map((k) => quick.get(k)!.arriveMs));
      const bestCost = Math.min(...simpler.map((k) => quick.get(k)!.cost));
      if (quick.get(c)!.arriveMs <= bestArrive - EARN_SEC * 1000 || quick.get(c)!.cost <= bestCost) kept.push(c);
    }
    if (kept.length < MIN_CARDS) {
      const have = new Set(kept);
      kept = kept.concat(transit.filter((c) => !have.has(c) && c.transfers === fewest + 1));
    }
    kept = kept.concat(walkCards);
  }
  return kept.sort((a, b) => quick.get(a)!.cost - quick.get(b)!.cost);
}

function walkCard(idx: number): Card {
  return { key: `WALK:${idx}`, kind: "otp", mode_pattern: "WALK", transfers: 0, itinerary: idx, variants: [idx], slots: [], gc: 0 };
}

