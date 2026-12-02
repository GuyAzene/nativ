// The data shapes the /plan pipeline works with. Field names are snake_case
// because itineraries are returned to the app as-is (see response.ts and
// apps/ios/NativCore/Sources/NativCore/Models/Plan.swift).

export type Place = {
  name: string;
  lat: number;
  lon: number;
  stop_id?: string;
  stop_code?: string;
  parent_station?: string; // the station a pole belongs to (or the stop itself)
};

export type Leg = {
  mode: string; // WALK, BUS, RAIL, TRAM, SUBWAY, ...
  from: Place;
  to: Place;
  start_time: string; // ISO
  end_time: string;
  duration_seconds: number;
  distance_m?: number;
  route_short_name?: string;
  route_long_name?: string;
  route_id?: string;
  trip_id?: string;
  agency_id?: string;
  route_type?: number;
  headsign?: string;
  geometry?: string; // encoded polyline
};

export type Itinerary = {
  duration_seconds: number;
  start_time: string;
  end_time: string;
  transfers: number;
  legs: Leg[];
};

// One line shown on a card ("24" in "24/25 > 347").
export type Line = {
  route_short_name: string;
  route_id?: string;
  route_type?: number;
  agency_id?: string;
  headsign?: string;
  // "enriched": added by the parallel-line step (a line serving the same two
  // stations that OTP didn't return), not by OTP itself.
  source?: "enriched";
};

// One ride of a card. Lines are interchangeable: take whichever comes first.
// Only OTP cards know the stations (from_station/to_station). Bundle and
// direct cards leave them empty, so they get no parallel lines and form no
// family in the rules, as before the rebuild.
export type Slot = {
  mode: string;
  from_stop_id?: string;
  to_stop_id?: string;
  from_station?: string; // parent station of the boarding pole
  to_station?: string;
  from_name: string;
  to_name: string;
  lines: Line[];
};

// Where a card came from:
//   otp     OTP itineraries with the same rides, grouped
//   bundle  a frequent multi-line transfer OTP pruned (candidates/bundles.ts)
//   direct  a one-seat ride OTP pruned (candidates/direct.ts)
export type CardKind = "otp" | "bundle" | "direct";

export type Card = {
  key: string; // stable id, sent to the app as group_key
  kind: CardKind;
  mode_pattern: string; // "BUS-RAIL"
  transfers: number;
  itinerary: number; // index of the itinerary that the card shows (ctx.itineraries)
  variants: number[]; // every itinerary grouped into this card (itinerary included)
  slots: Slot[];
  gc: number; // generalized cost in seconds, lower is better (cost.ts)
  combined_headway_sec?: number; // bundles: how often SOME line of the first ride comes
  first_wait_sec?: number; // bundles: expected wait for the first ride, from the timetable query's headways
  transfer_stop?: string; // bundles: where you change
};

export type Coord = { lat: number; lon: number };
// route_headway's own rows are named "weekday", "fri" and "sat", so on Fridays
// and Saturdays no headway is found and lines get the default one, as before
// the rebuild (docs/BACKLOG.md).
export type DayType = "weekday" | "friday" | "saturday";

// Everything about one /plan request that the steps share.
export type PlanContext = {
  from: Coord;
  to: Coord;
  queryMs: number; // the requested departure time
  serviceDate: string; // YYYY-MM-DD in Israel, the timetable day to search
  serviceMidnightMs: number; // epoch ms of that day's 00:00 in Israel
  nowSec: number; // the query time as seconds after serviceMidnight (GTFS style)
  dayType: DayType; // for route_headway and the bundle lookup
  hour: number; // 0-23 in Israel
  intercity: boolean; // origin and destination 40 km or more apart
  itineraries: Itinerary[]; // OTP's, then synthesized ones; cards point into this
  headways: Map<string, number>; // route_id -> median headway (s) at this hour
};

export const isWalk = (mode: string) => mode.toUpperCase() === "WALK";
export const isRail = (mode: string) => mode.toUpperCase() === "RAIL";
export const transitLegs = (it: Itinerary | undefined) => (it?.legs ?? []).filter((l) => !isWalk(l.mode));
export const msOf = (iso: string) => new Date(iso).getTime();
export const isoOf = (ms: number) => new Date(ms).toISOString();
