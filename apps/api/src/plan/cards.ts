// Group OTP itineraries into cards. One card = one way of making the trip as
// the rider sees it; itineraries that differ only in which parallel line or
// which departure you catch fold into the same card.
//
// The grouping key is per ride, and deliberately asymmetric:
//   boarding: the STATION (parent_station). 24/25/125 from the same corner are
//             one choice, so their itineraries share a card and its lines add up.
//   alighting: the exact STOP. 347 and 39 ending at different stops are
//             different trips, so they stay separate cards.

import { msOf, transitLegs, type Card, type Itinerary, type Leg, type Line, type Slot } from "./types";

const rideKey = (l: Leg) => {
  const board = l.from.parent_station ?? l.from.stop_id ?? `${l.from.lat},${l.from.lon}`;
  const alight = l.to.stop_id ?? l.to.parent_station ?? `${l.to.lat},${l.to.lon}`;
  return `${l.mode}:${board}>${alight}`;
};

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
export function groupIntoCards(its: Itinerary[]): Card[] {
  const groups = new Map<string, number[]>();
  const cards: Card[] = [];
  its.forEach((it, idx) => {
    const rides = transitLegs(it);
    if (rides.length === 0) {
      cards.push(walkCard(idx));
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
  return cards;
}

function walkCard(idx: number): Card {
  return { key: `WALK:${idx}`, kind: "otp", mode_pattern: "WALK", transfers: 0, itinerary: idx, variants: [idx], slots: [], gc: 0 };
}

export const isWalkCard = (c: Card) => c.mode_pattern === "WALK";
