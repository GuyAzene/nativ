// Removal rules: which cards are not worth showing.
//
// Each rule is a small function that asks one question about one card,
// against a fixed list of the other cards. Rules never see each other's
// results half-way: they run in three stages, and every rule in a stage
// judges against the same list, so the order of rules inside a stage does
// not matter.
//
//   1. broken     wrong on its face, judged alone
//   2. junk       clearly worse than another card that is not broken
//   3. redundant  a valid card that adds nothing next to the cards that are
//                 not junk; the alternative floor may bring it back
//
// Walk-only cards are never removed (they are ranked like any other card).
// Thresholds are named constants next to the rule that uses them.

import { facts, sameDestination } from "./facts";
import { isWalkCard } from "./cards";
import { isRail, transitLegs, type Card, type PlanContext } from "./types";

type Stage = "broken" | "junk" | "redundant";
// `others` is every card of the reference list except `card`.
type Rule = { name: string; stage: Stage; drops: (card: Card, others: Card[], ctx: PlanContext) => boolean };

const MIN = 60; // seconds
const transit = (cards: Card[]) => cards.filter((c) => !isWalkCard(c));

// ── 1. Broken ─────────────────────────────────────────────────────────────

// Getting off a bus to board the same line number again is a number clash
// in the feed or a pointless change. Trains are exempt: changing trains at
// a station is real, and every train is labelled "רכבת". Kept when nothing
// else exists (late at night).
function ridesSameBusTwice(card: Card, ctx: PlanContext): boolean {
  const rides = transitLegs(ctx.itineraries[card.itinerary]);
  return rides.some((l, i) => i > 0 && !isRail(l.mode) && !isRail(rides[i - 1].mode) && !!l.route_short_name && l.route_short_name === rides[i - 1].route_short_name);
}
const sameBusTwice: Rule = {
  name: "sameBusTwice",
  stage: "broken",
  drops: (c, others, ctx) => ridesSameBusTwice(c, ctx) && transit(others).some((d) => !ridesSameBusTwice(d, ctx)),
};

// A ride with no line name is an OTP leg we could not match to the feed.
const unnamedRide: Rule = {
  name: "unnamedRide",
  stage: "broken",
  drops: (c) => c.slots.some((s) => !s.lines.some((l) => l.route_short_name)),
};

// ── 2. Junk ───────────────────────────────────────────────────────────────

// A direct line with an absurd walk (one walk over 25 min, or 40 min in
// total), when some other way exists. A 16-22 min walk to a direct line is
// a real option (Google and Moovit show it) and stays; the cost ranks it.
const ABSURD_SINGLE_WALK_DIRECT_SEC = 25 * MIN;
const ABSURD_TOTAL_WALK_DIRECT_SEC = 40 * MIN;
const isLongWalkDirect = (c: Card, ctx: PlanContext) => {
  if (isWalkCard(c) || c.transfers !== 0) return false;
  const f = facts(c, ctx);
  return f.longestWalkSec > ABSURD_SINGLE_WALK_DIRECT_SEC || f.walkSec > ABSURD_TOTAL_WALK_DIRECT_SEC;
};
const longWalkDirect: Rule = {
  name: "longWalkDirect",
  stage: "junk",
  drops: (c, others, ctx) => isLongWalkDirect(c, ctx) && transit(others).some((d) => !isLongWalkDirect(d, ctx)),
};

// Riding one or two stops between two other rides: a middle ride of 3 min
// or less over a distance you could walk in ~8 min. First and last rides
// are exempt (a short bus from the train station to the door is real).
// Applies only when at least two cards without such a ride exist.
const SHORT_MIDDLE_RIDE_SEC = 3 * MIN;
const WALKABLE_M = 600;
const hasPointlessMiddleRide = (c: Card, ctx: PlanContext) => {
  const rides = transitLegs(ctx.itineraries[c.itinerary]);
  return rides.some((l, i) => i > 0 && i < rides.length - 1 && l.duration_seconds <= SHORT_MIDDLE_RIDE_SEC && (l.distance_m ?? Infinity) < WALKABLE_M);
};
const pointlessMiddleRide: Rule = {
  name: "pointlessMiddleRide",
  stage: "junk",
  drops: (c, others, ctx) => hasPointlessMiddleRide(c, ctx) && transit(others).filter((d) => !hasPointlessMiddleRide(d, ctx)).length >= 2,
};

// A walk to the first stop that is long (over 15 min) AND 12 min longer
// than the shortest first walk on offer: a 28-min hike to line 910 when
// other lines board 3-7 min away. On a remote trip, where every first walk
// is long, nothing is removed.
const LONG_ACCESS_WALK_SEC = 15 * MIN;
const ACCESS_WALK_EXCESS_SEC = 12 * MIN;
const absurdAccessWalk: Rule = {
  name: "absurdAccessWalk",
  stage: "junk",
  drops: (c, others, ctx) => {
    if (isWalkCard(c)) return false;
    const access = facts(c, ctx).accessWalkSec;
    const shortest = Math.min(...transit(others).map((d) => facts(d, ctx).accessWalkSec));
    return access > LONG_ACCESS_WALK_SEC && access > shortest + ACCESS_WALK_EXCESS_SEC;
  },
};

// Leaves much later than the soonest option. How much later is allowed
// depends on how much choice there is: with 6+ distinct routes (boarding
// station to last stop) 60 min is plenty; sparse trips keep 90 min, and
// train trips 120 min, because the next departures are the options there.
const WINDOW_MANY_ROUTES_SEC = 60 * MIN;
const WINDOW_FEW_ROUTES_SEC = 90 * MIN;
const WINDOW_RAIL_SEC = 120 * MIN;
const MANY_ROUTES = 6;
const leavesTooLate: Rule = {
  name: "leavesTooLate",
  stage: "junk",
  drops: (c, others, ctx) => {
    if (isWalkCard(c)) return false;
    const list = [c, ...transit(others)];
    const soonest = Math.min(...list.map((d) => facts(d, ctx).departMs));
    const routes = new Set(list.map((d) => `${d.slots[0]?.from_station}>${d.slots[d.slots.length - 1]?.to_station}`)).size;
    const railTrip = list.some((d) => transitLegs(ctx.itineraries[d.itinerary]).some((l) => isRail(l.mode)));
    const window = routes >= MANY_ROUTES ? WINDOW_MANY_ROUTES_SEC : railTrip ? WINDOW_RAIL_SEC : WINDOW_FEW_ROUTES_SEC;
    return facts(c, ctx).departMs > soonest + window * 1000;
  },
};

// A direct line whose walk is the price of having no transfer, when another
// card arrives 15+ min earlier and walks 8+ min less. "No transfer" is
// meant to save effort; here it costs more of it.
const DIRECT_LONG_WALK_SEC = 15 * MIN;
const MUCH_EARLIER_SEC = 15 * MIN;
const MUCH_LESS_WALK_SEC = 8 * MIN;
const walksFarMoreForNothing: Rule = {
  name: "walksFarMoreForNothing",
  stage: "junk",
  drops: (c, others, ctx) => {
    const fc = facts(c, ctx);
    if (isWalkCard(c) || c.transfers !== 0 || fc.longestWalkSec <= DIRECT_LONG_WALK_SEC) return false;
    return transit(others).some((d) => {
      const fd = facts(d, ctx);
      return fd.arriveMs <= fc.arriveMs - MUCH_EARLIER_SEC * 1000 && fd.walkSec + MUCH_LESS_WALK_SEC <= fc.walkSec;
    });
  },
};

// One walk over 22 min, when another card arrives at most 5 min later with
// a longest walk at least 15 min shorter.
const ABSURD_WALK_SEC = 22 * MIN;
const ABSURD_WALK_ARRIVAL_SLACK_SEC = 5 * MIN;
const ABSURD_WALK_SAVING_SEC = 15 * MIN;
const absurdWalk: Rule = {
  name: "absurdWalk",
  stage: "junk",
  drops: (c, others, ctx) => {
    const fc = facts(c, ctx);
    if (isWalkCard(c) || fc.longestWalkSec <= ABSURD_WALK_SEC) return false;
    return transit(others).some((d) => {
      const fd = facts(d, ctx);
      return fd.arriveMs <= fc.arriveMs + ABSURD_WALK_ARRIVAL_SLACK_SEC * 1000 && fd.longestWalkSec + ABSURD_WALK_SAVING_SEC <= fc.longestWalkSec;
    });
  },
};

// A transfer has to earn its place. Riders count a transfer as 5-10 min of
// riding (Wardman 2004; Guo & Wilson 2011), so a card with more transfers
// than another that arrives at most 5 min later buys nothing for the extra
// change. Not when the simpler card walks 10+ min more: then the transfer
// is what saves the walk.
const TRANSFER_MUST_SAVE_SEC = 5 * MIN;
const SIMPLER_WALK_SLACK_SEC = 10 * MIN;
const extraTransferNotEarned: Rule = {
  name: "extraTransferNotEarned",
  stage: "junk",
  drops: (c, others, ctx) => {
    if (isWalkCard(c) || c.transfers === 0) return false;
    const fc = facts(c, ctx);
    return transit(others).some((d) => {
      const fd = facts(d, ctx);
      return d.transfers < c.transfers && fd.arriveMs <= fc.arriveMs + TRANSFER_MUST_SAVE_SEC * 1000 && fd.walkSec <= fc.walkSec + SIMPLER_WALK_SLACK_SEC;
    });
  },
};

// ── 3. Redundant ──────────────────────────────────────────────────────────

// Same family (same boarding station, same last stop station, same main
// line), leaving within 20 min of another family member that arrives 12+
// min earlier with no more transfers and at most 4 min more walking. A
// departure 20+ min later is a "next departure" and stays.
const FAMILY_EARLIER_SEC = 12 * MIN;
const FAMILY_SAME_DEPARTURE_SEC = 20 * MIN;
const FAMILY_WALK_SLACK_SEC = 4 * MIN;
const familyOf = (c: Card, ctx: PlanContext) =>
  `${c.slots[0]?.from_station}|${c.slots[c.slots.length - 1]?.to_station}|${facts(c, ctx).trunk}`;
const slowerTwinInFamily: Rule = {
  name: "slowerTwinInFamily",
  stage: "redundant",
  drops: (c, others, ctx) => {
    if (isWalkCard(c)) return false;
    const fc = facts(c, ctx);
    const family = familyOf(c, ctx);
    return transit(others).some((d) => {
      const fd = facts(d, ctx);
      return (
        familyOf(d, ctx) === family &&
        fd.arriveMs <= fc.arriveMs - FAMILY_EARLIER_SEC * 1000 &&
        fc.departMs - fd.departMs < FAMILY_SAME_DEPARTURE_SEC * 1000 &&
        d.transfers <= c.transfers &&
        fd.walkSec <= fc.walkSec + FAMILY_WALK_SLACK_SEC
      );
    });
  },
};

// Arrives far later than another card with no more transfers: 35 min when
// there are 6+ cards, 50 min otherwise. Off for intercity trips, where a
// train 40-60 min later is the next departure, not junk (leavesTooLate
// bounds those).
const FAR_BEHIND_MANY_SEC = 35 * MIN;
const FAR_BEHIND_FEW_SEC = 50 * MIN;
const farBehindBest: Rule = {
  name: "farBehindBest",
  stage: "redundant",
  drops: (c, others, ctx) => {
    if (isWalkCard(c) || ctx.intercity) return false;
    const list = transit(others);
    const behind = (list.length + 1 >= 6 ? FAR_BEHIND_MANY_SEC : FAR_BEHIND_FEW_SEC) * 1000;
    const fc = facts(c, ctx);
    return list.some((d) => facts(d, ctx).arriveMs <= fc.arriveMs - behind && d.transfers <= c.transfers);
  },
};

// Every line you could board first goes to the destination by itself
// (61 > 161 when 61 is direct): ride it to the end instead, unless the
// change saves 10+ min (about what a transfer is worth, Wardman 2004).
const DIRECT_ACCESS_MAX_SEC = 10 * MIN;
const TRANSFER_WORTH_SEC = 10 * MIN;
export function directLinesOf(cards: Card[], ctx: PlanContext): { lines: Set<string>; bestArriveMs: number } {
  const lines = new Set<string>();
  let bestArriveMs = Infinity;
  for (const c of transit(cards)) {
    const f = facts(c, ctx);
    if (c.transfers !== 0 || f.accessWalkSec > DIRECT_ACCESS_MAX_SEC || !f.reachesDestination) continue;
    bestArriveMs = Math.min(bestArriveMs, f.arriveMs);
    for (const l of c.slots[0]?.lines ?? []) if (l.route_short_name) lines.add(l.route_short_name);
  }
  return { lines, bestArriveMs };
}
const rideDirectThenTransfer: Rule = {
  name: "rideDirectThenTransfer",
  stage: "redundant",
  drops: (c, others, ctx) => {
    if (isWalkCard(c) || c.transfers === 0 || !c.slots[0]) return false;
    const direct = directLinesOf(others, ctx);
    const f = facts(c, ctx);
    return (
      c.slots[0].lines.every((l) => direct.lines.has(l.route_short_name)) &&
      f.reachesDestination &&
      f.arriveMs >= direct.bestArriveMs - TRANSFER_WORTH_SEC * 1000
    );
  },
};

export const RULES: Rule[] = [
  sameBusTwice, unnamedRide,
  longWalkDirect, pointlessMiddleRide, absurdAccessWalk, leavesTooLate, walksFarMoreForNothing, absurdWalk, extraTransferNotEarned,
  slowerTwinInFamily, farBehindBest, rideDirectThenTransfer,
];

// ── Alternative floor ─────────────────────────────────────────────────────
// The redundancy rules can leave a trip with one or two cards. Riders still
// want a few options (Moovit shows 4-7), so below the floor the best
// redundant cards come back, earliest arrival first, unless a shown card
// already beats them outright (same destination, arrives no later, no more
// transfers; on intercity trips only if it also leaves within 15 min, since
// a later train is a real option).
const FLOOR_URBAN = 4;
const FLOOR_INTERCITY = 6;
const SAME_WAVE_SEC = 15 * MIN;

export type RuleResult = { kept: Card[]; removed: Array<{ card: Card; rule: string }>; restored: number };

function applyStage(stage: Stage, list: Card[], ctx: PlanContext) {
  const removed: Array<{ card: Card; rule: string }> = [];
  const rules = RULES.filter((r) => r.stage === stage);
  for (const card of list) {
    const others = list.filter((d) => d !== card);
    const rule = rules.find((r) => r.drops(card, others, ctx));
    if (rule) removed.push({ card, rule: rule.name });
  }
  const gone = new Set(removed.map((r) => r.card));
  return { kept: list.filter((c) => !gone.has(c)), removed };
}

export function applyRules(cards: Card[], ctx: PlanContext): RuleResult {
  const broken = applyStage("broken", cards, ctx);
  const junk = applyStage("junk", broken.kept, ctx);
  // Safety net: the junk rules only remove a card in favour of another, but
  // if together they would leave no transit card at all, keep the stage's input.
  const notJunk = transit(junk.kept).length > 0 || transit(broken.kept).length === 0 ? junk : { kept: broken.kept, removed: [] };
  const redundant = applyStage("redundant", notJunk.kept, ctx);

  const shown = redundant.kept;
  const survivors = transit(shown);
  const floor = ctx.intercity ? FLOOR_INTERCITY : FLOOR_URBAN;
  const beaten = (c: Card) =>
    survivors.some((d) => {
      const fc = facts(c, ctx);
      const fd = facts(d, ctx);
      return (
        sameDestination(c, d, ctx) &&
        fd.arriveMs <= fc.arriveMs &&
        d.transfers <= c.transfers &&
        (!ctx.intercity || Math.abs(fd.departMs - fc.departMs) <= SAME_WAVE_SEC * 1000)
      );
    });
  const back = new Set<Card>();
  const candidates = redundant.removed.map((r) => r.card).sort((a, b) => facts(a, ctx).arriveMs - facts(b, ctx).arriveMs);
  for (const c of candidates) {
    if (survivors.length + back.size >= floor) break;
    if (!beaten(c)) back.add(c);
  }
  return {
    kept: notJunk.kept.filter((c) => shown.includes(c) || back.has(c)),
    removed: [...broken.removed, ...notJunk.removed, ...redundant.removed.filter((r) => !back.has(r.card))],
    restored: back.size,
  };
}
