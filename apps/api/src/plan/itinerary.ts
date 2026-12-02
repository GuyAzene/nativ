// Itineraries: OTP's answer in our shape, completed from Postgres, with one
// known street-map gap repaired.

import { sql } from "../db";
import { toOurId, type OtpItinerary } from "../otp";
import { metresBetween, walkSeconds } from "./geo";
import { isRail, isWalk, isoOf, msOf, transitLegs, type Itinerary, type Leg, type Place } from "./types";

export function fromOtp(its: OtpItinerary[]): Itinerary[] {
  return its.map((it) => ({
    duration_seconds: Math.round(it.duration),
    start_time: isoOf(it.startTime),
    end_time: isoOf(it.endTime),
    transfers: it.numberOfTransfers,
    legs: it.legs.map(
      (leg): Leg => ({
        mode: leg.mode.toUpperCase(),
        from: { name: leg.from.name ?? "", lat: leg.from.lat, lon: leg.from.lon, stop_id: toOurId(leg.from.stop?.gtfsId) },
        to: { name: leg.to.name ?? "", lat: leg.to.lat, lon: leg.to.lon, stop_id: toOurId(leg.to.stop?.gtfsId) },
        start_time: isoOf(leg.startTime),
        end_time: isoOf(leg.endTime),
        duration_seconds: Math.round(leg.duration),
        distance_m: leg.distance,
        route_short_name: leg.route?.shortName ?? undefined,
        route_long_name: leg.route?.longName ?? undefined,
        route_id: toOurId(leg.route?.gtfsId),
        trip_id: toOurId(leg.trip?.gtfsId),
        headsign: leg.trip?.tripHeadsign ?? undefined,
        geometry: leg.legGeometry?.points ?? undefined,
      }),
    ),
  }));
}

// Fill in what OTP doesn't know: our stop names and codes, the station each
// pole belongs to, and each route's operator and type. Two queries for the
// whole response.
export async function addStopAndRouteInfo(its: Itinerary[]): Promise<void> {
  const places: Place[] = [];
  const routeIds = new Set<string>();
  for (const it of its)
    for (const leg of it.legs) {
      places.push(leg.from, leg.to);
      if (!isWalk(leg.mode) && leg.route_id) routeIds.add(leg.route_id);
    }
  const stopIds = [...new Set(places.map((p) => p.stop_id).filter((id): id is string => !!id))];

  // A Tel Aviv weekend-feed stop ("tlv:123") is usually a national stop under
  // another id; stop_aliases says which. Every other id is already ours.
  const tlvIds = stopIds.filter((id) => id.startsWith("tlv:"));
  const aliasRows = tlvIds.length
    ? ((await sql`SELECT alias, stop_id FROM stop_aliases WHERE alias IN ${sql(tlvIds)}`) as Array<{ alias: string; stop_id: string }>)
    : [];
  const ours = new Map(stopIds.map((id) => [id, id]));
  for (const a of aliasRows) ours.set(a.alias, a.stop_id);

  const [stopRows, routeRows] = await Promise.all([
    stopIds.length === 0
      ? []
      : (sql`
          SELECT stop_id, stop_name, stop_code, COALESCE(parent_station, stop_id) AS station
          FROM stops WHERE stop_id IN ${sql([...new Set(ours.values())])}
        ` as Promise<Array<{ stop_id: string; stop_name: string; stop_code: string | null; station: string }>>),
    routeIds.size === 0
      ? []
      : (sql`SELECT route_id, agency_id, route_type FROM routes WHERE route_id IN ${sql([...routeIds])}` as Promise<
          Array<{ route_id: string; agency_id: string | null; route_type: number | null }>
        >),
  ]);

  const stops = new Map(stopRows.map((r) => [r.stop_id, r]));
  for (const p of places) {
    const s = p.stop_id ? stops.get(ours.get(p.stop_id) ?? p.stop_id) : undefined;
    if (!s) continue;
    p.stop_id = s.stop_id;
    p.name = s.stop_name;
    p.stop_code = s.stop_code ?? undefined;
    p.parent_station = s.station;
  }

  const routes = new Map(routeRows.map((r) => [r.route_id, r]));
  for (const it of its)
    for (const leg of it.legs) {
      if (isWalk(leg.mode) || !leg.route_id) continue;
      const r = routes.get(leg.route_id);
      if (r) {
        leg.agency_id = r.agency_id ?? undefined;
        leg.route_type = r.route_type ?? undefined;
      }
      // Israel Railways routes have no short name, only "Origin<->Dest".
      // Give trains a label so they show up (the app draws a train badge).
      if ((leg.route_type === 2 || isRail(leg.mode)) && !leg.route_short_name) leg.route_short_name = "רכבת";
    }
}

// ── Street-map gap repair ────────────────────────────────────────────────
// Our OSM extract misses a few footpaths next to train stations (proven case:
// the Haifa Center rail crossing, where a 454 m straight line becomes a 67 min
// walk in our graph). OTP then bolts a 1-stop bus onto the train to get you
// to the door. Moovit and busnearby just walk. So when a train is followed (or
// preceded) by a short bus at the very end (or start) of the trip, and the
// train station is within GAP_STRAIGHT_LINE_M of the destination (origin),
// replace the bus and its walks with one walk.
//
// Only next to trains: a bus->bus transfer is a real routing choice and is
// never rewritten.
const GAP_BUS_MAX_SEC = 300; // the bus rides 5 min or less
const GAP_STRAIGHT_LINE_M = 750; // and the station is within ~12 min walk of the endpoint

export function walkOverGraphGaps(it: Itinerary, queryMs: number): void {
  const transitIdx = () => it.legs.map((l, i) => (isWalk(l.mode) ? -1 : i)).filter((i) => i >= 0);
  const refresh = () => {
    it.start_time = it.legs[0].start_time;
    it.end_time = it.legs[it.legs.length - 1].end_time;
    it.duration_seconds = Math.round((msOf(it.end_time) - msOf(it.start_time)) / 1000);
    it.transfers = Math.max(0, transitLegs(it).length - 1);
  };
  const isShortBus = (l: Leg) => l.mode === "BUS" && l.duration_seconds <= GAP_BUS_MAX_SEC;

  // Last ride: train, then a short bus to the destination.
  let ti = transitIdx();
  if (ti.length >= 2) {
    const train = it.legs[ti[ti.length - 2]];
    const bus = it.legs[ti[ti.length - 1]];
    const dest = it.legs[it.legs.length - 1].to;
    if (isRail(train.mode) && isShortBus(bus) && metresBetween(train.to.lat, train.to.lon, dest.lat, dest.lon) <= GAP_STRAIGHT_LINE_M) {
      const sec = walkSeconds(train.to.lat, train.to.lon, dest.lat, dest.lon);
      const walk: Leg = {
        mode: "WALK",
        from: train.to,
        to: dest,
        start_time: train.end_time,
        end_time: isoOf(msOf(train.end_time) + sec * 1000),
        duration_seconds: sec,
      };
      it.legs = it.legs.slice(0, ti[ti.length - 2] + 1).concat(walk);
      refresh();
    }
  }

  // First ride: a short bus from the origin to a train. Only when walking
  // still catches the train without leaving before the query time.
  ti = transitIdx();
  if (ti.length >= 2) {
    const bus = it.legs[ti[0]];
    const train = it.legs[ti[1]];
    const origin = it.legs[0].from;
    if (isRail(train.mode) && isShortBus(bus) && metresBetween(origin.lat, origin.lon, train.from.lat, train.from.lon) <= GAP_STRAIGHT_LINE_M) {
      const sec = walkSeconds(origin.lat, origin.lon, train.from.lat, train.from.lon);
      const startMs = msOf(train.start_time) - sec * 1000;
      if (startMs >= queryMs) {
        const walk: Leg = {
          mode: "WALK",
          from: origin,
          to: train.from,
          start_time: isoOf(startMs),
          end_time: train.start_time,
          duration_seconds: sec,
        };
        it.legs = [walk, ...it.legs.slice(ti[1])];
        refresh();
      }
    }
  }
}
