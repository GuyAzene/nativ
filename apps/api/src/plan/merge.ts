// Merge steps: they combine or tidy cards, never decide whether a card is
// shown. (Removal is rules.ts, order is rank.ts.)

import { facts } from "./facts";
import { transitLegs, type Card, type Line, type PlanContext } from "./types";

// Numbers first, in numeric order ("2" < "24" < "125"), then names.
export function compareLineNames(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  const an = a !== "" && !Number.isNaN(na);
  const bn = b !== "" && !Number.isNaN(nb);
  if (an && bn) return na - nb;
  if (an) return -1;
  if (bn) return 1;
  return a.localeCompare(b);
}

// Bundle and direct cards are built from timetable rows, so their slots don't
// know the station each stop belongs to. Take it from the card's itinerary,
// which addStopAndRouteInfo has completed.
export function fillSlotStations(card: Card, ctx: PlanContext): void {
  const rides = transitLegs(ctx.itineraries[card.itinerary]);
  card.slots.forEach((slot, i) => {
    const ride = rides[i];
    if (!ride) return;
    slot.from_station ??= ride.from.parent_station ?? ride.from.stop_id;
    slot.to_station ??= ride.to.parent_station ?? ride.to.stop_id;
  });
}

// ── Last-ride merge ───────────────────────────────────────────────────────
// Cards that board at the same station and change at the same stop, and
// differ only in the line taken after the change, are one choice for the
// rider: "change here, take whichever comes first". "347 > 24" and
// "347 > 608" become "347 > 24/608". Only lines arriving within
// EGRESS_BAND_SEC of the earliest join; a much slower one is not a
// co-choice and stays a card of its own (the rules judge it).
const EGRESS_BAND_SEC = 12 * 60;

export function mergeLastRides(cards: Card[], ctx: PlanContext): Card[] {
  const keyOf = (c: Card) => {
    if (c.transfers !== 1) return null;
    const first = c.slots[0];
    const board = first?.from_station;
    const change = first?.to_stop_id ?? first?.to_station;
    return board && change ? `${c.mode_pattern}|${board}>${change}` : null;
  };
  const groups = new Map<string, Card[]>();
  for (const c of cards) {
    const k = keyOf(c);
    if (k) (groups.get(k) ?? groups.set(k, []).get(k)!).push(c);
  }
  const absorbed = new Set<Card>();
  for (const [key, group] of groups) {
    if (group.length < 2) continue;
    group.sort((a, b) => facts(a, ctx).arriveMs - facts(b, ctx).arriveMs);
    const keep = group[0];
    const keepArrive = facts(keep, ctx).arriveMs;
    const lines = new Map<string, Line>();
    for (const c of group) {
      if (facts(c, ctx).arriveMs > keepArrive + EGRESS_BAND_SEC * 1000) continue;
      for (const l of c.slots[c.slots.length - 1]?.lines ?? [])
        if (l.route_short_name && !lines.has(l.route_short_name)) lines.set(l.route_short_name, l);
      if (c !== keep) absorbed.add(c);
    }
    const last = keep.slots[keep.slots.length - 1];
    last.lines = [...lines.values()].sort((a, b) => compareLineNames(a.route_short_name, b.route_short_name));
    keep.key = `MERGE:${key.split("|")[1]}>${[...lines.keys()].sort().join("/")}`;
  }
  return cards.filter((c) => !absorbed.has(c));
}

// ── One card per boarding line, per destination ───────────────────────────
// A line shouldn't be offered as the first ride of two cards that end with
// the same last line: keep it on the cheaper card, remove it from the other.
// A card never loses the line its shown itinerary actually boards, or the
// badge would name a bus the trip details don't use.
export function oneCardPerFirstLine(cards: Card[], ctx: PlanContext): void {
  const lastLines = (c: Card) => (c.slots[c.slots.length - 1]?.lines ?? []).map((l) => l.route_short_name).sort().join(",");
  const byDestination = new Map<string, Card[]>();
  for (const c of cards) {
    if (c.slots.length === 0) continue;
    const k = lastLines(c);
    (byDestination.get(k) ?? byDestination.set(k, []).get(k)!).push(c);
  }
  for (const group of byDestination.values()) {
    const owner = new Map<string, Card>();
    for (const c of group)
      for (const l of c.slots[0].lines) {
        const o = owner.get(l.route_short_name);
        if (!o || c.gc < o.gc) owner.set(l.route_short_name, c);
      }
    for (const c of group) {
      const boarded = facts(c, ctx).firstLine;
      c.slots[0].lines = c.slots[0].lines.filter((l) => owner.get(l.route_short_name) === c || l.route_short_name === boarded);
    }
  }
}

// ── Don't offer a direct line as a feeder ────────────────────────────────
// In "24/25/125/126 > 47" where 24 also goes straight to the destination,
// boarding 24 to change to 47 makes no sense: remove 24 from the feeders.
// (A card whose every feeder is direct is removed by the rideDirectThenTransfer
// rule instead.) The shown itinerary's own line stays.
export function removeDirectLinesFromFeeders(cards: Card[], ctx: PlanContext, directLines: Set<string>): void {
  for (const c of cards) {
    if (c.transfers === 0 || !c.slots[0]) continue;
    const boarded = facts(c, ctx).firstLine;
    const feeders = c.slots[0].lines;
    const nonDirect = feeders.filter((l) => !directLines.has(l.route_short_name));
    if (nonDirect.length > 0 && nonDirect.length < feeders.length)
      c.slots[0].lines = feeders.filter((l) => !directLines.has(l.route_short_name) || l.route_short_name === boarded);
  }
}

// Several Israel Railways routes are all labelled "רכבת": show one badge.
export function oneBadgePerLabel(cards: Card[]): void {
  for (const c of cards)
    for (const slot of c.slots) {
      const seen = new Set<string>();
      slot.lines = slot.lines.filter((l) => !seen.has(l.route_short_name) && !!seen.add(l.route_short_name));
    }
}
