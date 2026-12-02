// Measurements of one card, taken from the itinerary it shows. Every rule and
// the cost function read these instead of re-deriving them.

import { metresBetween } from "./geo";
import { isRail, isWalk, msOf, transitLegs, type Card, type Coord, type PlanContext } from "./types";

export type Facts = {
  departMs: number; // when you leave the origin
  soonestDepartMs: number; // earliest departure among the card's grouped itineraries
  arriveMs: number;
  inVehicleSec: number;
  walkSec: number; // all walking
  longestWalkSec: number; // the longest single walk
  accessWalkSec: number; // walking before the first ride
  transferWaitSec: number; // standing at stops between rides
  firstLine: string; // the line the shown itinerary actually boards first
  finalStop: Coord | null; // where the last ride drops you
  trunk: string; // the longest ride's line ("RAIL" for any train)
  reachesDestination: boolean; // final stop within DESTINATION_REACH_M of the destination
};

// A drop-off this close to the destination counts as "at the destination".
const DESTINATION_REACH_M = 400;

const cache = new WeakMap<Card, Facts>();

export function facts(card: Card, ctx: PlanContext): Facts {
  const hit = cache.get(card);
  if (hit) return hit;
  const it = ctx.itineraries[card.itinerary];
  const rides = transitLegs(it);
  let inVehicleSec = 0, walkSec = 0, longestWalkSec = 0, accessWalkSec = 0;
  let beforeFirstRide = true;
  for (const l of it?.legs ?? []) {
    if (isWalk(l.mode)) {
      walkSec += l.duration_seconds;
      longestWalkSec = Math.max(longestWalkSec, l.duration_seconds);
      if (beforeFirstRide) accessWalkSec += l.duration_seconds;
    } else {
      inVehicleSec += l.duration_seconds;
      beforeFirstRide = false;
    }
  }
  const departMs = it ? msOf(it.start_time) : Infinity;
  const arriveMs = it ? msOf(it.end_time) : Infinity;
  const total = (arriveMs - departMs) / 1000;
  const last = rides[rides.length - 1];
  const finalStop = last ? { lat: last.to.lat, lon: last.to.lon } : null;
  const longest = rides.reduce<(typeof rides)[number] | undefined>((a, l) => (!a || l.duration_seconds > a.duration_seconds ? l : a), undefined);
  const f: Facts = {
    departMs,
    soonestDepartMs: Math.min(...card.variants.map((i) => (ctx.itineraries[i] ? msOf(ctx.itineraries[i].start_time) : Infinity))),
    arriveMs,
    inVehicleSec,
    walkSec,
    longestWalkSec,
    accessWalkSec,
    transferWaitSec: Math.max(0, total - inVehicleSec - walkSec),
    firstLine: rides[0]?.route_short_name ?? "",
    finalStop,
    trunk: longest ? (isRail(longest.mode) ? "RAIL" : (longest.route_short_name ?? "")) : "",
    reachesDestination: !!finalStop && metresBetween(finalStop.lat, finalStop.lon, ctx.to.lat, ctx.to.lon) <= DESTINATION_REACH_M,
  };
  cache.set(card, f);
  return f;
}

// Two cards end up in the same place: their last rides drop off within 250 m
// of each other, or both drop off at the destination.
export function sameDestination(a: Card, b: Card, ctx: PlanContext): boolean {
  const fa = facts(a, ctx);
  const fb = facts(b, ctx);
  if (!fa.finalStop || !fb.finalStop) return false;
  return (
    metresBetween(fa.finalStop.lat, fa.finalStop.lon, fb.finalStop.lat, fb.finalStop.lon) <= 250 ||
    (fa.reachesDestination && fb.reachesDestination)
  );
}
