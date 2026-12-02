// The generalized cost of a card: what the trip "feels like" in seconds of
// riding. One formula for every card, wherever it came from, so OTP's cards,
// recovered bundles and recovered direct rides compete fairly. Lower is better.
//
//   cost = expected wait for the first ride
//        + extra wait when the next departure is later than the headway suggests
//        + time riding
//        + WALK_WEIGHT x time walking
//        + extra for a long walk to the first stop (grows with the square)
//        + time waiting between rides
//        + a penalty per transfer that grows with each one
//        + a penalty for every ride of 3 minutes or less
//
// Calibration notes: walking feels ~1.75x riding (Wardman 2004 meta-analysis;
// production planners use 1.75-2). A transfer is worth 5-10 minutes of riding
// (Guo & Wilson 2011, MBTA ~9.5 min), and each further one hurts more
// (Garcia-Martinez et al. 2018: the 2nd transfer +22%).

import { combinedWaitSec, DEFAULT_CV } from "./common-lines";
import { facts } from "./facts";
import { isWalk, type Card, type PlanContext } from "./types";

const WALK_WEIGHT = 1.75;
const WAIT_WEIGHT = 1.0;
// Headway assumed for a line with no measured headway at this hour.
export const DEFAULT_HEADWAY_SEC = 900;
// Penalty for the 1st, 2nd, 3rd, 4th+ transfer. Totals: 1 = 350 s, 2 = 900 s,
// 3 = 1700 s, 4 = 2600 s. Cheap for one transfer (trains often need one),
// steep after that, so a 1-transfer route beats a slightly faster 3-transfer one.
const TRANSFER_PENALTY_SEC = [350, 550, 800, 900];
// A ride this short buys almost nothing over walking; each one costs about a
// pointless boarding (7 min) minus the ride itself.
const SHORT_RIDE_SEC = 180;
const SHORT_RIDE_PENALTY_SEC = 420;
// The first 4 minutes of walking to the first stop are free; beyond that the
// cost grows with the square, so a far stop must save proportionally more.
const FREE_ACCESS_WALK_SEC = 240;
const ACCESS_WALK_SQUARE_FACTOR = 0.008;

function transferPenalty(transfers: number): number {
  let total = 0;
  for (let i = 0; i < transfers; i++) total += TRANSFER_PENALTY_SEC[Math.min(i, TRANSFER_PENALTY_SEC.length - 1)];
  return total;
}

function headwayOf(ctx: PlanContext, routeId: string | undefined): number {
  return (routeId && ctx.headways.get(routeId)) || DEFAULT_HEADWAY_SEC;
}

export function cvOf(ctx: PlanContext, shortName: string | undefined): number {
  return (shortName && ctx.cvs.get(shortName)) || DEFAULT_CV;
}

export function generalizedCost(card: Card, ctx: PlanContext): number {
  if (card.mode_pattern === "WALK") {
    return WALK_WEIGHT * facts(card, ctx).walkSec;
  }
  const f = facts(card, ctx);
  const firstLines = card.slots[0]?.lines ?? [];
  const expectedWait = combinedWaitSec(
    firstLines.map((l) => headwayOf(ctx, l.route_id)),
    firstLines.map((l) => cvOf(ctx, l.route_short_name)),
  );
  // If you can't leave for an hour but the line "comes every 10 minutes", the
  // real wait counts, not the headway.
  const realWait = Math.max(0, (f.soonestDepartMs - ctx.queryMs) / 1000);
  const gap = Math.max(0, realWait - expectedWait);
  const extraAccess = Math.max(0, f.accessWalkSec - FREE_ACCESS_WALK_SEC);
  let shortRides = 0;
  for (const l of ctx.itineraries[card.itinerary]?.legs ?? [])
    if (!isWalk(l.mode) && l.duration_seconds <= SHORT_RIDE_SEC) shortRides += SHORT_RIDE_PENALTY_SEC - l.duration_seconds;

  return (
    expectedWait +
    WAIT_WEIGHT * gap +
    f.inVehicleSec +
    WALK_WEIGHT * f.walkSec +
    ACCESS_WALK_SQUARE_FACTOR * extraAccess ** 2 +
    WAIT_WEIGHT * f.transferWaitSec +
    transferPenalty(card.transfers) +
    shortRides
  );
}
