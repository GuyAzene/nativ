import { Hono } from "hono";
import { z } from "zod";
import { sql } from "../db";
import { motisPlan } from "../motis";
import { extractStopId } from "../motis-helpers";
import { coordSchema } from "../schemas";
import {
  type DowBucket,
  getHeadway,
} from "../headway";
import {
  aggregateItineraries,
  type EnrichedItinerary,
} from "./plan/aggregate";
import {
  computeServiceDateInIdt,
  enrichCardsFromPostgres,
} from "./plan/enrich";
import { scoreAndSort } from "./plan/score";
import { classifyTiers } from "./plan/tier";
import { applyMissedCycleBuffer } from "./plan/buffer";
import { applyStrictDominance } from "./plan/dominance";

const app = new Hono();

const planRequest = z.object({
  from: coordSchema,
  to: coordSchema,
  time: z.string().datetime().optional(),
  arriveBy: z.boolean().default(false),
});

// Multiplier from straight-line distance to actual network-routed
// walking distance. Boscoe et al. 2012 measured a mean of 1.42 across
// 66,000 OD pairs in the US road network; Ballou et al. 2002 found
// 1.46 mean across European countries. We pick 1.4 as the conservative
// urban-grid value (Boeing 2017 found 1.18-1.20 for grid cities like
// Tel Aviv but pedestrian networks add ~2-5pp from required crosswalks).
// Without this, synth-side walks (straight-line) under-counted and
// looked falsely better than MOTIS-Pareto ones (which use real OSR
// routing and pick up street circuity).
const WALK_CIRCUITY = 1.4;

type MotisItinerary = {
  duration: number;
  startTime: string;
  endTime: string;
  transfers: number;
  legs: MotisLeg[];
};

type MotisLeg = {
  mode: string;
  from: { name: string; lat: number; lon: number; stopId?: string };
  to: { name: string; lat: number; lon: number; stopId?: string };
  startTime: string;
  endTime: string;
  duration: number;
  distance?: number;
  routeShortName?: string;
  routeLongName?: string;
  headsign?: string;
  // MOTIS exposes the underlying GTFS trip_id natively; we capture
  // it so synth grouping can key on the physical trip rather than
  // route_short_name. Same short_name across agencies (e.g. 24
  // unrelated "32" routes) wrongly collides under name grouping;
  // trip_id is unique-per-physical-run.
  tripId?: string;
  // Realtime: MOTIS sets realTime=true on a leg when a GTFS-RT
  // TripUpdate applied to it. scheduledStartTime/EndTime are the
  // static-schedule times; startTime/endTime then carry the live
  // prediction. (Present once the SIRI->GTFS-RT bridge feeds MOTIS.)
  realTime?: boolean;
  scheduledStartTime?: string;
  scheduledEndTime?: string;
};

// Convert an ISO timestamp to a calendar date in Asia/Jerusalem (the
// timezone of the GTFS feed). Used to pick the correct calendar.txt row.
// MOTIS V1 prefixes its tripId with `<YYYYMMDD>_<HH:MM>_<source>_` before
// the raw GTFS trip_id (e.g.
// `20260505_11:35_israel-public-transportation_2887184_040526`). Our
// synthesisers query Postgres directly and emit the raw GTFS form
// (`2887184_040526`). Without normalisation, the two strings don't
// compare equal — same physical trip, two different identifiers — and
// every trip_id-keyed comparison in the chain (StrictDominanceFilter
// dominance check, synthesizeCommonTransferPoint candidate grouping,
// synthesizeAlternateBusToTrain's emittedCells dedupe) silently fails
// to merge MOTIS-direct and synth-emitted views of the same physical
// trip.
//
// The pattern: 8-digit date, colon-separated time, then a hyphen-only
// source token (the MoT feed source `israel-public-transportation`
// contains hyphens, not underscores). Three underscore-separated
// tokens, then the raw GTFS trip_id. Falls back to the original
// string if the pattern doesn't match (non-MoT feeds, future MOTIS
// format changes).
function normalizeMotisTripId(
  tripId: string | undefined,
): string | undefined {
  if (!tripId) return undefined;
  const m = tripId.match(/^\d{8}_\d{2}:\d{2}_[^_]+(?:-[^_]+)*_(.+)$/);
  return m ? m[1] : tripId;
}

function dateInJerusalem(iso: string | undefined): string {
  const d = iso ? new Date(iso) : new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jerusalem",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function timeInJerusalem(iso: string): string {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jerusalem",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("hour")}:${get("minute")}:${get("second")}`;
}

// Convert "HH:MM:SS" Jerusalem-local-wall-time on `dateYmd` to a UTC
// ISO timestamp. GTFS lets HH go past 24 to represent the rolling
// service day; we shift the date forward accordingly.
function hmsToIsoUtc(hms: string, dateYmd: string): string {
  const [hRaw, mRaw, sRaw] = hms.split(":").map((p) => Number(p));
  const h = hRaw ?? 0;
  const m = mRaw ?? 0;
  const s = sRaw ?? 0;
  const dayShift = Math.floor(h / 24);
  const wallH = h % 24;

  const base = new Date(`${dateYmd}T12:00:00Z`);
  base.setUTCDate(base.getUTCDate() + dayShift);
  const y = base.getUTCFullYear();
  const mo = String(base.getUTCMonth() + 1).padStart(2, "0");
  const d = String(base.getUTCDate()).padStart(2, "0");
  const targetYmd = `${y}-${mo}-${d}`;

  // Detect the Israel offset (IST=+02 / IDT=+03) for that day.
  const probe = new Date(`${targetYmd}T12:00:00Z`);
  const tzParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jerusalem",
    timeZoneName: "shortOffset",
  }).formatToParts(probe);
  const tzName = tzParts.find((p) => p.type === "timeZoneName")?.value;
  const match = tzName?.match(/GMT([+-])(\d+)/);
  const offset = match
    ? `${match[1]}${match[2].padStart(2, "0")}:00`
    : "+02:00";

  const wallTime = `${targetYmd}T${String(wallH).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}${offset}`;
  return new Date(wallTime).toISOString();
}

// For each (from_stop, to_stop) pair, return every distinct
// route_short_name that operates a trip visiting from→to (with
// from earlier in the trip's stop_sequence) on the given date. The
// MOTIS planner picks one specific line for its proposed itinerary,
// but the user expects to see ALL interchangeable alternatives that
// physically serve the same hop — even those whose schedule wasn't
// optimal for the requested time. (e.g. MOTIS picks 25, but 24/125/126
// also run the same A→B segment).
async function fetchAlternateLines(
  pairs: Array<{ fromId: string; toId: string }>,
  date: string,
): Promise<Map<string, string[]>> {
  if (pairs.length === 0) return new Map();

  // One batched query: scan stop_times for any row where stop_id is in
  // EITHER the from-set OR the to-set, then self-join on trip_id to pair
  // them up. Postgres-side filter on `(stop_id, stop_id) IN any of our
  // requested pairs` would be ideal, but Bun.SQL's bindings for jsonb /
  // unnest of pair tuples through template literals don't reliably wire
  // up to Postgres' typed parameter system. Querying with `ANY(${arr})`
  // bindings (which Bun.SQL handles correctly) and post-filtering in JS
  // is robust and still fast — the cross-product gets pruned by Postgres
  // because the trip_id self-join is the dominant filter.
  const fromIds = Array.from(new Set(pairs.map((p) => p.fromId)));
  const toIds = Array.from(new Set(pairs.map((p) => p.toId)));
  const wantedPairs = new Set(pairs.map((p) => `${p.fromId}|${p.toId}`));

  const rows = (await sql`
    WITH active_services AS (
      SELECT service_id FROM calendar
      WHERE ${date}::date BETWEEN start_date AND end_date
        AND CASE EXTRACT(DOW FROM ${date}::date)::int
              WHEN 0 THEN sunday
              WHEN 1 THEN monday
              WHEN 2 THEN tuesday
              WHEN 3 THEN wednesday
              WHEN 4 THEN thursday
              WHEN 5 THEN friday
              WHEN 6 THEN saturday
            END = 1
    )
    SELECT DISTINCT
      st1.stop_id AS from_stop,
      st2.stop_id AS to_stop,
      r.route_short_name
    FROM stop_times st1
    JOIN stop_times st2 ON st2.trip_id = st1.trip_id
      AND st2.stop_sequence > st1.stop_sequence
    JOIN trips t ON t.trip_id = st1.trip_id
      AND t.service_id IN (SELECT service_id FROM active_services)
    JOIN routes r ON r.route_id = t.route_id
    WHERE st1.stop_id IN ${sql(fromIds)}
      AND st2.stop_id IN ${sql(toIds)}
      AND r.route_short_name IS NOT NULL
      -- pickup_type/drop_off_type=1 means boarding/alighting forbidden
      -- at that stop on this trip. The MoT feed populates these on
      -- ~14% of stop_times rows (intercity bus drop-off-only stops,
      -- school services, etc.). Without the filter, alternates can
      -- include lines that are drop-off-only at the surfaced from_stop
      -- — e.g. line 278 / 473 leak in as "alternative" boarding
      -- options at a stop where they don't actually pick up.
      AND COALESCE(st1.pickup_type, 0) = 0
      AND COALESCE(st2.drop_off_type, 0) = 0
  `) as Array<{
    from_stop: string;
    to_stop: string;
    route_short_name: string;
  }>;

  const byKey = new Map<string, string[]>();
  for (const row of rows) {
    const key = `${row.from_stop}|${row.to_stop}`;
    // Drop cross-product matches the requester didn't ask for (e.g.
    // fromIds[0] paired with toIds[3] when only fromIds[0]→toIds[0] was
    // a real leg).
    if (!wantedPairs.has(key)) continue;
    const list = byKey.get(key) ?? [];
    list.push(row.route_short_name);
    byKey.set(key, list);
  }
  return byKey;
}

type EarliestTrip = {
  from_stop: string;
  to_stop: string;
  trip_id: string;
  route_short_name: string;
  route_long_name: string | null;
  trip_headsign: string | null;
  dep_time: string; // HH:MM:SS, possibly >= 24
  arr_time: string;
};

// For a specific (from_stop, to_stop, route_short_name) tuple, find
// the earliest trip departing at or after `afterHms` on the date.
// Used by the synthesizer to swap MOTIS's second leg for one that
// actually fits with our alt first leg's arrival time, instead of
// inheriting MOTIS's choice (which was paired with a different first
// leg and may leave 20+ min after our alt arrives).
async function fetchNextLegTrip(
  fromStopId: string,
  toStopId: string,
  routeShortName: string,
  afterHms: string,
  date: string,
): Promise<EarliestTrip | null> {
  const rows = (await sql`
    WITH active_services AS (
      SELECT service_id FROM calendar
      WHERE ${date}::date BETWEEN start_date AND end_date
        AND CASE EXTRACT(DOW FROM ${date}::date)::int
              WHEN 0 THEN sunday WHEN 1 THEN monday WHEN 2 THEN tuesday
              WHEN 3 THEN wednesday WHEN 4 THEN thursday
              WHEN 5 THEN friday WHEN 6 THEN saturday
            END = 1
    )
    SELECT
      st1.stop_id AS from_stop,
      st2.stop_id AS to_stop,
      st1.trip_id,
      r.route_short_name,
      r.route_long_name,
      t.trip_headsign,
      st1.departure_time AS dep_time,
      st2.arrival_time AS arr_time
    FROM stop_times st1
    JOIN stop_times st2 ON st2.trip_id = st1.trip_id
      AND st2.stop_id = ${toStopId}
      AND st2.stop_sequence > st1.stop_sequence
    JOIN trips t ON t.trip_id = st1.trip_id
      AND t.service_id IN (SELECT service_id FROM active_services)
    JOIN routes r ON r.route_id = t.route_id
    WHERE st1.stop_id = ${fromStopId}
      AND r.route_short_name = ${routeShortName}
      AND st1.departure_time >= ${afterHms}
      AND COALESCE(st1.pickup_type, 0) = 0
      AND COALESCE(st2.drop_off_type, 0) = 0
    ORDER BY st1.departure_time
    LIMIT 1
  `) as Array<EarliestTrip>;
  return rows[0] ?? null;
}

// For each (from_stop, to_stop) pair, find the earliest scheduled trip
// departing at or after `afterHms` on the given date. This lets us
// surface departures MOTIS Pareto-pruned away — e.g. MOTIS picks
// 90→347 at 08:39 and discards the 25→347 at 08:32 even though the
// 25 leaves earlier and arrives only 4 min later. We synthesize an
// itinerary using this earlier trip and let client-side aggregation
// pick the earliest as the representative for that route shape.
async function fetchEarliestPerPair(
  pairs: Array<{ fromId: string; toId: string; afterHms: string }>,
  date: string,
): Promise<Map<string, EarliestTrip>> {
  if (pairs.length === 0) return new Map();
  const fromIds = Array.from(new Set(pairs.map((p) => p.fromId)));
  const toIds = Array.from(new Set(pairs.map((p) => p.toId)));
  // Loosest threshold for SQL prefilter; per-pair refinement happens in JS.
  const loosestAfter = pairs.reduce(
    (min, p) => (p.afterHms < min ? p.afterHms : min),
    "99:99:99",
  );
  const thresholdByPair = new Map(
    pairs.map((p) => [`${p.fromId}|${p.toId}`, p.afterHms]),
  );

  // Pull top 10 candidates per pair so we can pick the earliest one
  // whose departure clears the per-pair threshold (request_time +
  // walk_to_stop). The first SQL row often departs *before* the user
  // could physically reach the stop.
  const rows = (await sql`
    WITH active_services AS (
      SELECT service_id FROM calendar
      WHERE ${date}::date BETWEEN start_date AND end_date
        AND CASE EXTRACT(DOW FROM ${date}::date)::int
              WHEN 0 THEN sunday
              WHEN 1 THEN monday
              WHEN 2 THEN tuesday
              WHEN 3 THEN wednesday
              WHEN 4 THEN thursday
              WHEN 5 THEN friday
              WHEN 6 THEN saturday
            END = 1
    ),
    matched AS (
      SELECT
        st1.stop_id AS from_stop,
        st2.stop_id AS to_stop,
        st1.trip_id,
        r.route_short_name,
        r.route_long_name,
        t.trip_headsign,
        st1.departure_time AS dep_time,
        st2.arrival_time AS arr_time,
        ROW_NUMBER() OVER (
          PARTITION BY st1.stop_id, st2.stop_id
          ORDER BY st1.departure_time
        ) AS rn
      FROM stop_times st1
      JOIN stop_times st2 ON st2.trip_id = st1.trip_id
        AND st2.stop_sequence > st1.stop_sequence
      JOIN trips t ON t.trip_id = st1.trip_id
        AND t.service_id IN (SELECT service_id FROM active_services)
      JOIN routes r ON r.route_id = t.route_id
      WHERE st1.stop_id IN ${sql(fromIds)}
        AND st2.stop_id IN ${sql(toIds)}
        AND st1.departure_time >= ${loosestAfter}
        AND r.route_short_name IS NOT NULL
        AND COALESCE(st1.pickup_type, 0) = 0
        AND COALESCE(st2.drop_off_type, 0) = 0
    )
    SELECT * FROM matched WHERE rn <= 10
  `) as Array<EarliestTrip & { rn: number }>;

  // Group rows by pair, sort by dep_time, return the first that clears
  // the pair-specific threshold.
  const byPair = new Map<string, EarliestTrip[]>();
  for (const row of rows) {
    const key = `${row.from_stop}|${row.to_stop}`;
    if (!thresholdByPair.has(key)) continue; // not requested
    (byPair.get(key) ?? byPair.set(key, []).get(key)!).push(row);
  }
  const byKey = new Map<string, EarliestTrip>();
  for (const [key, candidates] of byPair) {
    const threshold = thresholdByPair.get(key)!;
    candidates.sort((a, b) => a.dep_time.localeCompare(b.dep_time));
    const valid = candidates.find((c) => c.dep_time >= threshold);
    if (valid) byKey.set(key, valid);
  }
  return byKey;
}

type IntermediateStop = {
  stop_id: string;
  stop_name: string;
  arrival_time: string;
  departure_time: string;
};

// Shape of a leg's stop endpoint. parent_station is COALESCE(parent_station,
// stop_id) when the endpoint resolves to a known stop — every populated
// stop is its own parent if no SYN_ or native parent exists. stop_code is
// the rider-visible "station number" printed on the physical bus-stop
// sign (MoT GTFS populates this separately from stop_id; sample mapping:
// stop_id=13685 → stop_code=25835). Endpoints without a stop_id (raw
// start/end coords on terminal walk legs) carry neither. Plumbing only —
// populated by a backfill pass at response time alongside parent_station.
type LegEndpoint = {
  name: string;
  lat: number;
  lon: number;
  stop_id?: string;
  parent_station?: string;
  stop_code?: string;
};

type ShapedItinerary = {
  duration_seconds: number;
  start_time: string;
  end_time: string;
  transfers: number;
  legs: Array<{
    mode: string;
    from: LegEndpoint;
    to: LegEndpoint;
    start_time: string;
    end_time: string;
    duration_seconds: number;
    distance_m?: number;
    route_short_name?: string;
    route_long_name?: string;
    headsign?: string;
    alternate_lines?: string[];
    intermediate_stops?: IntermediateStop[];
    // GTFS trip_id of the physical run. Threaded through from MOTIS
    // (native field on rail/bus legs) and from each synthesizer's leg
    // construction so synth candidate grouping keys on trip identity,
    // not route_short_name.
    trip_id?: string;
    // Realtime, from MOTIS (GTFS-RT applied). realtime=true means
    // start_time/end_time are live predictions; scheduled_* carry the
    // static times so the client can show the delay. Only MOTIS-original
    // legs carry these; synthesizer-created legs are schedule-based and
    // leave them unset (= not realtime).
    realtime?: boolean;
    scheduled_start_time?: string;
    scheduled_end_time?: string;
  }>;
};

function hmsToSeconds(hms: string): number {
  const [h, m, s] = hms.split(":").map(Number);
  return (h ?? 0) * 3600 + (m ?? 0) * 60 + (s ?? 0);
}

// MOTIS rounds leg start_time to the nearest minute, but stop_times has
// second precision (e.g. 23:27:59). An exact equality match would miss
// the underlying GTFS row. Tolerate ±2 minutes when picking the trip;
// in dense schedules that still uniquely identifies one trip because
// headways are 5-15 min apart on most lines.
const TRIP_MATCH_TOLERANCE_SEC = 120;

// For each transit leg keyed by (from_stop, to_stop, route, dep_time),
// return the stops the trip passes through between board and alight
// (exclusive of both endpoints). Two-query approach: list candidate
// trips for each (from, to, line) tuple, JS picks the closest dep_time
// match per leg, then a second query expands picked trips to their
// intermediate stops.
async function fetchIntermediateStops(
  legs: Array<{
    fromId: string;
    toId: string;
    line: string;
    depHms: string;
    // Target seconds since midnight of the SERVICE DAY identified by
    // `date`. For legs falling into rolling-tomorrow (e.g. requested
    // at 23:50 with a leg at 00:30), caller adds 86400 so a HH≥24
    // entry in today's service matches.
    targetSec: number;
  }>,
  date: string,
): Promise<Map<string, IntermediateStop[]>> {
  if (legs.length === 0) return new Map();

  const fromIds = Array.from(new Set(legs.map((l) => l.fromId)));
  const toIds = Array.from(new Set(legs.map((l) => l.toId)));
  const lines = Array.from(new Set(legs.map((l) => l.line)));

  // Also pull yesterday's service trips with HH≥24 — those are physically
  // early-morning trips that, in our requested-date frame, normalize to
  // dep_sec - 86400 (so a Sunday "24:07:59" trip becomes 479 sec, which
  // matches a Monday 00:07 leg with target 420).
  const candidates = (await sql`
    WITH active_today AS (
      SELECT service_id FROM calendar
      WHERE ${date}::date BETWEEN start_date AND end_date
        AND CASE EXTRACT(DOW FROM ${date}::date)::int
              WHEN 0 THEN sunday WHEN 1 THEN monday WHEN 2 THEN tuesday
              WHEN 3 THEN wednesday WHEN 4 THEN thursday
              WHEN 5 THEN friday WHEN 6 THEN saturday
            END = 1
    ),
    active_yesterday AS (
      SELECT service_id FROM calendar
      WHERE (${date}::date - INTERVAL '1 day')::date
              BETWEEN start_date AND end_date
        AND CASE EXTRACT(DOW FROM (${date}::date - INTERVAL '1 day')::date)::int
              WHEN 0 THEN sunday WHEN 1 THEN monday WHEN 2 THEN tuesday
              WHEN 3 THEN wednesday WHEN 4 THEN thursday
              WHEN 5 THEN friday WHEN 6 THEN saturday
            END = 1
    )
    SELECT
      st1.trip_id,
      st1.stop_id AS from_stop,
      st1.stop_sequence AS from_seq,
      st2.stop_id AS to_stop,
      st2.stop_sequence AS to_seq,
      r.route_short_name,
      CASE
        WHEN t.service_id IN (SELECT service_id FROM active_today) THEN (
          SPLIT_PART(st1.departure_time, ':', 1)::int * 3600
          + SPLIT_PART(st1.departure_time, ':', 2)::int * 60
          + SPLIT_PART(st1.departure_time, ':', 3)::int
        )
        ELSE (
          SPLIT_PART(st1.departure_time, ':', 1)::int * 3600
          + SPLIT_PART(st1.departure_time, ':', 2)::int * 60
          + SPLIT_PART(st1.departure_time, ':', 3)::int
        ) - 86400
      END AS dep_sec
    FROM stop_times st1
    JOIN stop_times st2 ON st2.trip_id = st1.trip_id
      AND st2.stop_sequence > st1.stop_sequence
    JOIN trips t ON t.trip_id = st1.trip_id
      AND (
        t.service_id IN (SELECT service_id FROM active_today)
        OR (
          t.service_id IN (SELECT service_id FROM active_yesterday)
          AND SPLIT_PART(st1.departure_time, ':', 1)::int >= 24
        )
      )
    JOIN routes r ON r.route_id = t.route_id
    WHERE st1.stop_id IN ${sql(fromIds)}
      AND st2.stop_id IN ${sql(toIds)}
      AND r.route_short_name IN ${sql(lines)}
      AND COALESCE(st1.pickup_type, 0) = 0
      AND COALESCE(st2.drop_off_type, 0) = 0
  `) as Array<{
    trip_id: string;
    from_stop: string;
    from_seq: number;
    to_stop: string;
    to_seq: number;
    route_short_name: string;
    dep_sec: number;
  }>;

  type Pick = {
    tripId: string;
    fromSeq: number;
    toSeq: number;
    legKey: string;
  };
  const picks: Pick[] = [];
  for (const leg of legs) {
    let best: (typeof candidates)[number] | null = null;
    let bestDelta = Infinity;
    for (const c of candidates) {
      if (
        c.from_stop !== leg.fromId ||
        c.to_stop !== leg.toId ||
        c.route_short_name !== leg.line
      ) {
        continue;
      }
      const delta = Math.abs(c.dep_sec - leg.targetSec);
      if (delta < bestDelta) {
        bestDelta = delta;
        best = c;
      }
    }
    if (best && bestDelta <= TRIP_MATCH_TOLERANCE_SEC) {
      picks.push({
        tripId: best.trip_id,
        fromSeq: best.from_seq,
        toSeq: best.to_seq,
        legKey: `${leg.fromId}|${leg.toId}|${leg.line}|${leg.depHms}`,
      });
    }
  }
  if (picks.length === 0) return new Map();

  const tripIds = Array.from(new Set(picks.map((p) => p.tripId)));
  const stopRows = (await sql`
    SELECT
      st.trip_id,
      s.stop_id AS stop_id,
      s.stop_name AS stop_name,
      st.stop_sequence,
      st.arrival_time,
      st.departure_time
    FROM stop_times st
    JOIN stops s ON s.stop_id = st.stop_id
    WHERE st.trip_id IN ${sql(tripIds)}
    ORDER BY st.trip_id, st.stop_sequence
  `) as Array<{
    trip_id: string;
    stop_id: string;
    stop_name: string;
    stop_sequence: number;
    arrival_time: string;
    departure_time: string;
  }>;

  const stopsByTrip = new Map<string, typeof stopRows>();
  for (const row of stopRows) {
    const list = stopsByTrip.get(row.trip_id) ?? [];
    list.push(row);
    stopsByTrip.set(row.trip_id, list);
  }

  const byKey = new Map<string, IntermediateStop[]>();
  for (const pick of picks) {
    const allStops = stopsByTrip.get(pick.tripId) ?? [];
    const intermediates = allStops
      .filter(
        (s) =>
          s.stop_sequence > pick.fromSeq && s.stop_sequence < pick.toSeq,
      )
      .map((s) => ({
        stop_id: s.stop_id,
        stop_name: s.stop_name,
        arrival_time: s.arrival_time,
        departure_time: s.departure_time,
      }));
    byKey.set(pick.legKey, intermediates);
  }
  return byKey;
}

// MOTIS surfaces the synthetic parent's display name (a slash-joined
// concatenation of every clustered pole's stop_name) for legs that
// board/alight at a member pole, even though leg.to.stop_id is the
// real child. We import the ORIGINAL feed into Postgres before the
// enrichment script rewrites the zip, so DB stop_names are clean —
// this pass replaces every leg's from/to.name with the corresponding
// clean DB value.
async function fetchCleanStopNames(
  stopIds: string[],
): Promise<Map<string, string>> {
  if (stopIds.length === 0) return new Map();
  const rows = (await sql`
    SELECT stop_id, stop_name
    FROM stops
    WHERE stop_id IN ${sql(stopIds)}
  `) as Array<{ stop_id: string; stop_name: string }>;
  const map = new Map<string, string>();
  for (const r of rows) map.set(r.stop_id, r.stop_name);
  return map;
}

// Resolve per-stop metadata for the leg-endpoint backfill: parent_station
// (COALESCE'd with stop_id so every populated stop is its own parent when
// no native or SYN_ parent exists — the boarding-strategy aggregation key),
// and stop_code (the rider-visible "station number" printed on the
// physical bus-stop sign; null when the feed doesn't populate one).
// Single SQL hit feeds both the v2 grouping logic (parent_station) and
// the rider-visible station-number display (stop_code).
type StopMetadata = {
  parent_station: string;
  stop_code: string | null;
};
async function fetchStopMetadata(
  stopIds: string[],
): Promise<Map<string, StopMetadata>> {
  if (stopIds.length === 0) return new Map();
  const rows = (await sql`
    SELECT
      stop_id,
      COALESCE(parent_station, stop_id) AS parent_station,
      stop_code
    FROM stops
    WHERE stop_id IN ${sql(stopIds)}
  `) as Array<{
    stop_id: string;
    parent_station: string;
    stop_code: string | null;
  }>;
  const map = new Map<string, StopMetadata>();
  for (const r of rows) {
    map.set(r.stop_id, {
      parent_station: r.parent_station,
      stop_code: r.stop_code,
    });
  }
  return map;
}

// Resolve trip_id → (route_id, direction_id, agency_id, route_type)
// for v2 headway lookups + operator-color rendering. Phase 1's
// getHeadway keys on (route_id, direction_id, dow, hour); MOTIS legs
// carry trip_id natively but neither route_id nor operator metadata.
// agency_id / route_type are sourced from the routes table via JOIN.
// Single batched SQL.
type TripRouteInfo = {
  route_id: string;
  direction_id: number;
  agency_id: string;
  route_type: number;
};
async function fetchTripRouteMap(
  tripIds: string[],
): Promise<Map<string, TripRouteInfo>> {
  if (tripIds.length === 0) return new Map();
  const rows = (await sql`
    SELECT t.trip_id,
           t.route_id,
           COALESCE(t.direction_id, 0)::int AS direction_id,
           r.agency_id,
           r.route_type::int AS route_type
    FROM trips t
    JOIN routes r ON r.route_id = t.route_id
    WHERE t.trip_id IN ${sql(tripIds)}
  `) as Array<{
    trip_id: string;
    route_id: string;
    direction_id: number;
    agency_id: string;
    route_type: number;
  }>;
  const map = new Map<string, TripRouteInfo>();
  for (const r of rows) {
    map.set(r.trip_id, {
      route_id: r.route_id,
      direction_id: r.direction_id,
      agency_id: r.agency_id,
      route_type: Number(r.route_type) || 0,
    });
  }
  return map;
}

// dow_bucket + hour-of-day in Asia/Jerusalem for a leg's start_time.
// JS getDay()/getHours() use the server's local TZ — UTC servers
// would compute Friday-22:00-IDT as Saturday. Use Intl.DateTimeFormat
// with explicit timeZone="Asia/Jerusalem" to anchor the buckets to
// the GTFS feed's calendar timezone.
function dowAndHourInIdt(iso: string): { dow: DowBucket; hour: number } {
  const date = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jerusalem",
    weekday: "short",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const hourStr = parts.find((p) => p.type === "hour")?.value ?? "0";
  // Intl can render hour as "24" for midnight in some locales/options;
  // normalize to 0-23.
  const hour = parseInt(hourStr, 10) % 24;
  let dow: DowBucket = "weekday";
  if (weekday === "Fri") dow = "fri";
  else if (weekday === "Sat") dow = "sat";
  return { dow, hour };
}

// v2-only: enrich every transit leg with route_id, direction_id, and
// headway_seconds (median for the leg's dow_bucket + hour-of-day in
// IDT). Cached per (route_id, direction_id, dow, hour) to avoid
// duplicate getHeadway calls when many legs share keys. Mutates the
// passed itineraries in place. Best-effort: a DB blip leaves
// route_id/headway undefined and aggregate() falls back to short_name
// grouping with no risk premium.
//
// Returns a sync-health summary so the caller can surface a
// `degraded_routing` flag on the response when the MOTIS index
// disagrees with the trips table (the most common cause of trip_id
// lookup misses). The sentinel matters because risk_premium(null)
// is 0 and the score silently loses its risk dimension —
// degraded_routing makes that visible to clients.
interface EnrichmentSyncStats {
  total_transit_legs: number;
  legs_with_trip_id: number;
  trip_id_hits: number;
  trip_id_misses: number;
  /** True when more than half the trip_id lookups missed. Indicates
   *  MOTIS index is out of sync with Postgres trips table. */
  degraded: boolean;
}

async function enrichLegsWithHeadway(
  itineraries: ShapedItinerary[],
): Promise<EnrichmentSyncStats> {
  const stats: EnrichmentSyncStats = {
    total_transit_legs: 0,
    legs_with_trip_id: 0,
    trip_id_hits: 0,
    trip_id_misses: 0,
    degraded: false,
  };

  const tripIds = new Set<string>();
  for (const it of itineraries) {
    for (const leg of it.legs) {
      if (leg.mode.toUpperCase() === "WALK") continue;
      stats.total_transit_legs += 1;
      if (leg.trip_id) {
        tripIds.add(leg.trip_id);
        stats.legs_with_trip_id += 1;
      }
    }
  }
  if (tripIds.size === 0) return stats;

  let tripMap = new Map<string, TripRouteInfo>();
  try {
    tripMap = await fetchTripRouteMap([...tripIds]);
  } catch (err) {
    console.error("[plan v2] trip→route lookup failed:", err);
    return stats;
  }

  // Cache headway lookups per (route_id, direction_id, dow, hour).
  const headwayCache = new Map<
    string,
    Promise<number | null>
  >();
  const lookupHeadway = (
    routeId: string,
    directionId: number,
    dow: DowBucket,
    hour: number,
  ): Promise<number | null> => {
    const k = `${routeId}|${directionId}|${dow}|${hour}`;
    let p = headwayCache.get(k);
    if (!p) {
      p = getHeadway(routeId, directionId, dow, hour)
        .then((h) => h?.medianHeadwaySeconds ?? null)
        .catch(() => null);
      headwayCache.set(k, p);
    }
    return p;
  };

  // Walk legs and queue lookups in parallel.
  type LegRef = ShapedItinerary["legs"][number] & {
    route_id?: string;
    direction_id?: number;
    headway_seconds?: number | null;
    agency_id?: string;
    route_type?: number;
  };
  const tasks: Promise<void>[] = [];
  for (const it of itineraries) {
    for (const leg of it.legs as LegRef[]) {
      if (leg.mode.toUpperCase() === "WALK") continue;
      if (!leg.trip_id) continue;
      const ri = tripMap.get(leg.trip_id);
      if (!ri) {
        stats.trip_id_misses += 1;
        continue;
      }
      stats.trip_id_hits += 1;
      leg.route_id = ri.route_id;
      leg.direction_id = ri.direction_id;
      leg.agency_id = ri.agency_id;
      leg.route_type = ri.route_type;
      const { dow, hour } = dowAndHourInIdt(leg.start_time);
      tasks.push(
        lookupHeadway(ri.route_id, ri.direction_id, dow, hour).then((h) => {
          leg.headway_seconds = h;
        }),
      );
    }
  }
  await Promise.all(tasks);

  // MOTIS↔Postgres sync sentinel. If more than half of the legs that
  // carry a trip_id can't be resolved against the trips table, the
  // MOTIS index almost certainly predates the most recent Postgres
  // refresh. Risk premium silently degrades to 0 in that state.
  // Threshold of 0.5 is intentionally loose: a fraction of legitimate
  // misses is normal (synth legs, edge-case routes), but >50% means
  // structural skew that calls for an out-of-band MOTIS refresh.
  if (stats.legs_with_trip_id > 0) {
    const missRate = stats.trip_id_misses / stats.legs_with_trip_id;
    if (missRate > 0.5) {
      stats.degraded = true;
      // Log once per request — caller surfaces degraded_routing on
      // the response, no need to spam per-leg.
      console.warn(
        `[plan] MOTIS↔Postgres sync skew: ${stats.trip_id_misses}/${stats.legs_with_trip_id} trip_ids missing from trips table — risk_premium will degrade to 0. Run infra/motis/refresh.sh.`,
      );
    }
  }

  return stats;
}

// For each first-transit-leg signature MOTIS returned, look up the
// earliest scheduled trip serving the same (from, to) pair within the
// search window. If it's earlier than MOTIS's dep, build a synthetic
// itinerary by replacing the first transit leg with the earlier trip
// and shifting the access walk before it. Subsequent legs keep their
// MOTIS times — any gap shows up as wait at the transfer stop, which
// the client-side ranker will penalize via transfer-wait reluctance.
// Don't synthesize an itinerary whose alt-arrival creates a transfer
// wait longer than this. Even if the client-side ranker correctly
// penalizes it, a 50+ min wait at a transfer stop is not a usable
// alternative the user would choose.
const MAX_SYNTHETIC_TRANSFER_WAIT_SEC = 15 * 60;

async function synthesizeEarlierItineraries(
  shaped: ShapedItinerary[],
  earliestMap: Map<string, EarliestTrip>,
  date: string,
): Promise<ShapedItinerary[]> {
  // Group MOTIS itineraries by first-transit-leg signature, keep the
  // one with the earliest start_time as the rep we'll clone.
  const repBySig = new Map<string, ShapedItinerary>();
  for (const it of shaped) {
    const idx = it.legs.findIndex(
      (l) => l.mode.toUpperCase() !== "WALK",
    );
    if (idx === -1) continue;
    const fl = it.legs[idx];
    if (!fl.from.stop_id || !fl.to.stop_id) continue;
    const sig = `${fl.from.stop_id}|${fl.to.stop_id}`;
    const existing = repBySig.get(sig);
    if (!existing || new Date(it.start_time) < new Date(existing.start_time)) {
      repBySig.set(sig, it);
    }
  }

  // Build one synthesis task per shape, run in parallel — each may need
  // a per-pair next-leg lookup.
  const tasks = Array.from(repBySig.entries()).map(async ([sig, rep]) => {
    const earliest = earliestMap.get(sig);
    if (!earliest) return null;

    const firstTransitIdx = rep.legs.findIndex(
      (l) => l.mode.toUpperCase() !== "WALK",
    );
    const motisFirst = rep.legs[firstTransitIdx];

    const altDepIso = hmsToIsoUtc(earliest.dep_time, date);
    const altArrIso = hmsToIsoUtc(earliest.arr_time, date);

    // Skip if the DB earliest isn't actually earlier than MOTIS.
    if (
      new Date(altDepIso).getTime() >=
      new Date(motisFirst.start_time).getTime()
    ) {
      return null;
    }

    // Look at the next non-walk leg after the first transit. If there
    // is one, MOTIS's chosen trip for it was paired with MOTIS's first
    // leg — for our earlier-departing alt we need the next available
    // trip on the same line that fits *our* arrival timing, otherwise
    // the user waits 20+ min at the transfer stop.
    const secondTransitIdx = rep.legs.findIndex(
      (l, i) => i > firstTransitIdx && l.mode.toUpperCase() !== "WALK",
    );

    let altSecondLeg: EarliestTrip | null = null;
    let secondLegStartIso = ""; // computed if altSecondLeg !== null

    if (secondTransitIdx !== -1) {
      const motisSecond = rep.legs[secondTransitIdx];
      // Sum walk between first and second transit legs so we know when
      // the user can earliest board the second leg.
      let intermediateWalkSec = 0;
      for (let i = firstTransitIdx + 1; i < secondTransitIdx; i++) {
        if (rep.legs[i].mode.toUpperCase() === "WALK") {
          intermediateWalkSec += rep.legs[i].duration_seconds;
        }
      }
      const secondBoardEarliestMs =
        new Date(altArrIso).getTime() + intermediateWalkSec * 1000;
      const secondBoardHms = timeInJerusalem(
        new Date(secondBoardEarliestMs).toISOString(),
      );

      if (
        motisSecond.from.stop_id &&
        motisSecond.to.stop_id &&
        motisSecond.route_short_name
      ) {
        try {
          altSecondLeg = await fetchNextLegTrip(
            motisSecond.from.stop_id,
            motisSecond.to.stop_id,
            motisSecond.route_short_name,
            secondBoardHms,
            date,
          );
        } catch (err) {
          console.error("[plan] next-leg lookup failed:", err);
        }
      }

      if (!altSecondLeg) return null; // no usable second leg → skip

      const altSecondDepIso = hmsToIsoUtc(altSecondLeg.dep_time, date);
      const transferWaitSec =
        (new Date(altSecondDepIso).getTime() -
          secondBoardEarliestMs) /
        1000;
      // Sanity cap — even with the next-leg swap, if the next trip is
      // genuinely far away, the user shouldn't be offered an itinerary
      // with a 30+ min wait. The client ranker would deprioritize it
      // but at this scale of wait the route stops being a real option.
      if (transferWaitSec > MAX_SYNTHETIC_TRANSFER_WAIT_SEC) return null;

      secondLegStartIso = altSecondDepIso;
    }

    const shiftMs =
      new Date(motisFirst.start_time).getTime() -
      new Date(altDepIso).getTime();

    const newLegs = rep.legs.map((leg, i) => {
      if (i < firstTransitIdx) {
        // Pre-first-transit walk — slide earlier to line up with alt.
        return {
          ...leg,
          start_time: new Date(
            new Date(leg.start_time).getTime() - shiftMs,
          ).toISOString(),
          end_time: new Date(
            new Date(leg.end_time).getTime() - shiftMs,
          ).toISOString(),
        };
      }
      if (i === firstTransitIdx) {
        const altDur =
          (new Date(altArrIso).getTime() -
            new Date(altDepIso).getTime()) /
          1000;
        return {
          ...leg,
          start_time: altDepIso,
          end_time: altArrIso,
          duration_seconds: altDur,
          route_short_name:
            earliest.route_short_name ?? leg.route_short_name,
          route_long_name:
            earliest.route_long_name ?? leg.route_long_name,
          headsign: earliest.trip_headsign ?? leg.headsign,
          trip_id: earliest.trip_id,
          // Different physical trip from the MOTIS exemplar — alts
          // need re-enrichment for this trip's (from, to) pair.
          alternate_lines: undefined,
        };
      }
      if (
        secondTransitIdx !== -1 &&
        i > firstTransitIdx &&
        i < secondTransitIdx &&
        leg.mode.toUpperCase() === "WALK"
      ) {
        // Intermediate walk — anchor at altArrIso, keep duration.
        const startMs = new Date(altArrIso).getTime();
        return {
          ...leg,
          start_time: new Date(startMs).toISOString(),
          end_time: new Date(
            startMs + leg.duration_seconds * 1000,
          ).toISOString(),
        };
      }
      if (i === secondTransitIdx && altSecondLeg) {
        const altSecondDepIso = secondLegStartIso;
        const altSecondArrIso = hmsToIsoUtc(altSecondLeg.arr_time, date);
        const altSecondDur =
          (new Date(altSecondArrIso).getTime() -
            new Date(altSecondDepIso).getTime()) /
          1000;
        return {
          ...leg,
          start_time: altSecondDepIso,
          end_time: altSecondArrIso,
          duration_seconds: altSecondDur,
          route_short_name:
            altSecondLeg.route_short_name ?? leg.route_short_name,
          route_long_name:
            altSecondLeg.route_long_name ?? leg.route_long_name,
          headsign: altSecondLeg.trip_headsign ?? leg.headsign,
          trip_id: altSecondLeg.trip_id,
          alternate_lines: undefined,
        };
      }
      if (
        secondTransitIdx !== -1 &&
        i > secondTransitIdx &&
        altSecondLeg
      ) {
        // Post-second-leg walks — anchor to second leg's new arrival.
        const altSecondArrIso = hmsToIsoUtc(altSecondLeg.arr_time, date);
        const earlierWalkEndMs = new Date(altSecondArrIso).getTime();
        // Find offset from this leg's start to the new arrival point.
        const motisSecondEnd = rep.legs[secondTransitIdx].end_time;
        const offsetMs =
          new Date(leg.start_time).getTime() -
          new Date(motisSecondEnd).getTime();
        const newStartMs = earlierWalkEndMs + offsetMs;
        return {
          ...leg,
          start_time: new Date(newStartMs).toISOString(),
          end_time: new Date(
            newStartMs + leg.duration_seconds * 1000,
          ).toISOString(),
        };
      }
      // Single-transit-leg case: post-first-transit WALK legs need to
      // re-anchor to the alt bus alighting time. Without this branch,
      // the terminal walk keeps the original MOTIS timestamp while the
      // bus leg has been shifted to an earlier window — creating the
      // 3+ hour phantom gap reported as Bug 1 (e.g. card claims dur=237m
      // for a 28-min trip because rep.end_time anchors to the original
      // MOTIS walk end, not the alt arrival + walk duration). Mirrors
      // the post-second-leg branch above, anchored on the alt FIRST-leg
      // arrival.
      if (
        i > firstTransitIdx &&
        secondTransitIdx === -1 &&
        leg.mode.toUpperCase() === "WALK"
      ) {
        const motisFirstEndMs = new Date(motisFirst.end_time).getTime();
        const offsetMs =
          new Date(leg.start_time).getTime() - motisFirstEndMs;
        const newStartMs = new Date(altArrIso).getTime() + offsetMs;
        return {
          ...leg,
          start_time: new Date(newStartMs).toISOString(),
          end_time: new Date(
            newStartMs + leg.duration_seconds * 1000,
          ).toISOString(),
        };
      }
      return leg;
    });

    const newStart = newLegs[0].start_time;
    const newEnd = newLegs[newLegs.length - 1].end_time;
    const newDuration =
      (new Date(newEnd).getTime() - new Date(newStart).getTime()) / 1000;

    return {
      ...rep,
      start_time: newStart,
      end_time: newEnd,
      duration_seconds: newDuration,
      legs: newLegs,
    } satisfies ShapedItinerary;
  });

  const results = await Promise.all(tasks);
  return results.filter((x): x is ShapedItinerary => x !== null);
}

// ─── Alternate bus → train synthesis ─────────────────────────────────
//
// MOTIS V1's Pareto front prunes on (arrival, transfers, dep_time) only,
// no McRAPTOR / generalized cost. For inter-city trips with a heavy-rail
// option, MOTIS picks ONE bus line that minimises arrival time
// (typically the one whose alight stop is closest to the rail platform),
// and prunes every other bus line that boards near origin and reaches
// near the same train station. The user knows their daily commute and
// expects to see "their" bus → train option even if MOTIS judged a
// different bus to be marginally faster. This synthesiser re-discovers
// every (origin-near-bus, near-rail-bus) combination by SQL and emits
// one synthetic itinerary per missing line, paired with MOTIS's already
// chosen train trip.

type AlternateFirstLegRow = {
  route_short_name: string;
  route_long_name: string | null;
  trip_headsign: string | null;
  trip_id: string;
  origin_stop_id: string;
  origin_stop_name: string;
  origin_stop_lat: number;
  origin_stop_lon: number;
  origin_walk_m: number;
  bus_dep_hms: string;
  rail_near_stop_id: string;
  rail_near_stop_name: string;
  rail_near_stop_lat: number;
  rail_near_stop_lon: number;
  rail_walk_m: number;
  bus_arr_hms: string;
};

async function fetchAlternateFirstLegsForTrain(opts: {
  fromLat: number;
  fromLon: number;
  railBoardStopId: string;
  earliestBusDepSec: number; // seconds since requested-day midnight
  latestBusArrSec: number; // seconds since requested-day midnight
  date: string;
}): Promise<AlternateFirstLegRow[]> {
  // Two-query plan: a single-CTE query that returns ONE row per line
  // (the canonical (origin, near-rail) pair with least total walking)
  // is cheap (~1s); folding "all trips on that pair" into the same
  // query as a second-stage CTE produced a 60s plan because the
  // planner couldn't see the canonical_pair size and chose a
  // pathological nested-loop. Instead we run it as two roundtrips
  // and unnest the canonical pair tuples into the trip-enumeration
  // query as parallel arrays — the planner gets concrete row counts
  // and picks the index-friendly plan (~5ms).
  //
  // No line exclusion: even when MOTIS already surfaced one line on
  // this corridor, that line may have an earlier dep-time variant
  // pruned by a competing line on the same (arrival, transfers)
  // Pareto cell. The synth's job is to re-emit those.
  const pairs = (await sql`
    WITH origin_stops AS (
      SELECT
        s.stop_id,
        s.stop_name,
        s.stop_lat,
        s.stop_lon,
        CEIL(
          ST_Distance(
            s.geom::geography,
            ST_MakePoint(${opts.fromLon}, ${opts.fromLat})::geography
          )
        )::int AS origin_walk_m
      FROM stops s
      WHERE ST_DWithin(
              s.geom::geography,
              ST_MakePoint(${opts.fromLon}, ${opts.fromLat})::geography,
              500
            )
        AND COALESCE(s.location_type, 0) = 0
    ),
    rail_geom AS (
      SELECT geom FROM stops WHERE stop_id = ${opts.railBoardStopId}
    ),
    rail_near_stops AS (
      SELECT
        s.stop_id,
        s.stop_name,
        s.stop_lat,
        s.stop_lon,
        CEIL(
          ST_Distance(s.geom::geography, rg.geom::geography)
        )::int AS rail_walk_m
      FROM stops s, rail_geom rg
      WHERE ST_DWithin(s.geom::geography, rg.geom::geography, 500)
        AND COALESCE(s.location_type, 0) = 0
    ),
    active_today AS (
      SELECT service_id FROM calendar
      WHERE ${opts.date}::date BETWEEN start_date AND end_date
        AND CASE EXTRACT(DOW FROM ${opts.date}::date)::int
              WHEN 0 THEN sunday WHEN 1 THEN monday WHEN 2 THEN tuesday
              WHEN 3 THEN wednesday WHEN 4 THEN thursday
              WHEN 5 THEN friday WHEN 6 THEN saturday
            END = 1
    )
    SELECT DISTINCT ON (r.route_short_name)
      r.route_short_name,
      r.route_long_name,
      r.route_id,
      st1.stop_id AS origin_stop_id,
      o.stop_name AS origin_stop_name,
      o.stop_lat AS origin_stop_lat,
      o.stop_lon AS origin_stop_lon,
      o.origin_walk_m,
      st2.stop_id AS rail_near_stop_id,
      rn.stop_name AS rail_near_stop_name,
      rn.stop_lat AS rail_near_stop_lat,
      rn.stop_lon AS rail_near_stop_lon,
      rn.rail_walk_m
    FROM stop_times st1
    JOIN stop_times st2 ON st2.trip_id = st1.trip_id
      AND st2.stop_sequence > st1.stop_sequence
    JOIN trips t ON t.trip_id = st1.trip_id
      AND t.service_id IN (SELECT service_id FROM active_today)
    JOIN routes r ON r.route_id = t.route_id
    JOIN origin_stops o ON o.stop_id = st1.stop_id
    JOIN rail_near_stops rn ON rn.stop_id = st2.stop_id
    WHERE r.route_type = 3
      AND r.route_short_name IS NOT NULL
      AND (
        SPLIT_PART(st1.departure_time, ':', 1)::int * 3600
        + SPLIT_PART(st1.departure_time, ':', 2)::int * 60
        + SPLIT_PART(st1.departure_time, ':', 3)::int
      ) >= ${opts.earliestBusDepSec}
      AND (
        SPLIT_PART(st2.arrival_time, ':', 1)::int * 3600
        + SPLIT_PART(st2.arrival_time, ':', 2)::int * 60
        + SPLIT_PART(st2.arrival_time, ':', 3)::int
      ) <= ${opts.latestBusArrSec}
      AND COALESCE(st1.pickup_type, 0) = 0
      AND COALESCE(st2.drop_off_type, 0) = 0
    -- For each line, pick the (origin_stop, near_rail_stop) pair with
    -- the LEAST TOTAL WALKING. Sorting by departure_time alone meant
    -- a stop 5x farther from home but with a trip 30s earlier won —
    -- e.g. for line 55 the synthesizer was choosing 13682 (275m walk
    -- from home) over 13685 (60m walk) just because the earliest 55
    -- trip in the window happened to depart 13682 first.
    ORDER BY r.route_short_name,
             (o.origin_walk_m + rn.rail_walk_m) ASC,
             st1.departure_time ASC
  `) as Array<{
    route_short_name: string;
    route_long_name: string | null;
    route_id: string;
    origin_stop_id: string;
    origin_stop_name: string;
    origin_stop_lat: number;
    origin_stop_lon: number;
    origin_walk_m: number;
    rail_near_stop_id: string;
    rail_near_stop_name: string;
    rail_near_stop_lat: number;
    rail_near_stop_lon: number;
    rail_walk_m: number;
  }>;

  if (pairs.length === 0) return [];

  // Second stage: enumerate every viable trip on each canonical pair.
  // Originally tried a single SQL with unnest/jsonb_to_recordset to
  // avoid N roundtrips, but bun:sql wraps both text[] elements and
  // JSON-cast strings in literal quotes that don't strip in PG (a
  // string `'foo'` arrives as `'"foo"'`, breaking joins). Per-pair
  // parallel queries are simple and stay fast at our cardinality
  // (≤5 pairs per corridor × 3 corridors = ~15 indexed scans, all
  // fired with Promise.all).
  const tripRowSets = await Promise.all(
    pairs.map(
      (p) =>
        sql`
          SELECT
            ${p.route_short_name}::text AS route_short_name,
            st1.trip_id,
            st1.departure_time AS bus_dep_hms,
            st2.arrival_time AS bus_arr_hms,
            t.trip_headsign
          FROM stop_times st1
          JOIN stop_times st2 ON st2.trip_id = st1.trip_id
            AND st2.stop_id = ${p.rail_near_stop_id}
            AND st2.stop_sequence > st1.stop_sequence
          JOIN trips t ON t.trip_id = st1.trip_id
            AND t.route_id = ${p.route_id}
            AND t.service_id IN (
              SELECT service_id FROM calendar
              WHERE ${opts.date}::date BETWEEN start_date AND end_date
                AND CASE EXTRACT(DOW FROM ${opts.date}::date)::int
                      WHEN 0 THEN sunday WHEN 1 THEN monday
                      WHEN 2 THEN tuesday WHEN 3 THEN wednesday
                      WHEN 4 THEN thursday WHEN 5 THEN friday
                      WHEN 6 THEN saturday
                    END = 1
            )
          WHERE st1.stop_id = ${p.origin_stop_id}
            AND (
              SPLIT_PART(st1.departure_time, ':', 1)::int * 3600
              + SPLIT_PART(st1.departure_time, ':', 2)::int * 60
              + SPLIT_PART(st1.departure_time, ':', 3)::int
            ) >= ${opts.earliestBusDepSec}
            AND (
              SPLIT_PART(st2.arrival_time, ':', 1)::int * 3600
              + SPLIT_PART(st2.arrival_time, ':', 2)::int * 60
              + SPLIT_PART(st2.arrival_time, ':', 3)::int
            ) <= ${opts.latestBusArrSec}
            AND COALESCE(st1.pickup_type, 0) = 0
            AND COALESCE(st2.drop_off_type, 0) = 0
          ORDER BY st1.departure_time
        ` as Promise<
          Array<{
            route_short_name: string;
            trip_id: string;
            bus_dep_hms: string;
            bus_arr_hms: string;
            trip_headsign: string | null;
          }>
        >,
    ),
  );
  const tripRows = tripRowSets.flat();

  // Stitch trip rows back to canonical pair metadata in JS — the
  // pair fields are constant per route_short_name and we don't need
  // the DB to redundantly emit them on every trip row.
  const pairByLine = new Map<string, (typeof pairs)[number]>();
  for (const p of pairs) pairByLine.set(p.route_short_name, p);
  return tripRows.flatMap((tr) => {
    const p = pairByLine.get(tr.route_short_name);
    if (!p) return [];
    return [
      {
        route_short_name: p.route_short_name,
        route_long_name: p.route_long_name,
        trip_headsign: tr.trip_headsign,
        trip_id: tr.trip_id,
        origin_stop_id: p.origin_stop_id,
        origin_stop_name: p.origin_stop_name,
        origin_stop_lat: p.origin_stop_lat,
        origin_stop_lon: p.origin_stop_lon,
        origin_walk_m: p.origin_walk_m,
        bus_dep_hms: tr.bus_dep_hms,
        rail_near_stop_id: p.rail_near_stop_id,
        rail_near_stop_name: p.rail_near_stop_name,
        rail_near_stop_lat: p.rail_near_stop_lat,
        rail_near_stop_lon: p.rail_near_stop_lon,
        rail_walk_m: p.rail_walk_m,
        bus_arr_hms: tr.bus_arr_hms,
      },
    ];
  });
}

type TrainTripRow = {
  trip_id: string;
  route_short_name: string | null;
  route_long_name: string | null;
  trip_headsign: string | null;
  dep_hms: string;
  arr_hms: string;
  dep_sec: number;
  arr_sec: number;
};

// Fetch every train trip on a corridor (rail_from → rail_to) within a
// time window. We can't rely on MOTIS's anchors alone — its Pareto
// front prunes later trains when an earlier one is faster, but a
// later train may be exactly what makes a slower bus catchable.
async function fetchTrainTripsInWindow(opts: {
  railFromStopId: string;
  railToStopId: string;
  earliestSec: number;
  latestSec: number;
  date: string;
}): Promise<TrainTripRow[]> {
  const rows = (await sql`
    WITH active_today AS (
      SELECT service_id FROM calendar
      WHERE ${opts.date}::date BETWEEN start_date AND end_date
        AND CASE EXTRACT(DOW FROM ${opts.date}::date)::int
              WHEN 0 THEN sunday WHEN 1 THEN monday WHEN 2 THEN tuesday
              WHEN 3 THEN wednesday WHEN 4 THEN thursday
              WHEN 5 THEN friday WHEN 6 THEN saturday
            END = 1
    )
    SELECT
      st1.trip_id,
      r.route_short_name,
      r.route_long_name,
      t.trip_headsign,
      st1.departure_time AS dep_hms,
      st2.arrival_time AS arr_hms,
      (SPLIT_PART(st1.departure_time, ':', 1)::int * 3600
       + SPLIT_PART(st1.departure_time, ':', 2)::int * 60
       + SPLIT_PART(st1.departure_time, ':', 3)::int) AS dep_sec,
      (SPLIT_PART(st2.arrival_time, ':', 1)::int * 3600
       + SPLIT_PART(st2.arrival_time, ':', 2)::int * 60
       + SPLIT_PART(st2.arrival_time, ':', 3)::int) AS arr_sec
    FROM stop_times st1
    JOIN stop_times st2 ON st2.trip_id = st1.trip_id
      AND st2.stop_id = ${opts.railToStopId}
      AND st2.stop_sequence > st1.stop_sequence
    JOIN trips t ON t.trip_id = st1.trip_id
      AND t.service_id IN (SELECT service_id FROM active_today)
    JOIN routes r ON r.route_id = t.route_id
    WHERE st1.stop_id = ${opts.railFromStopId}
      AND r.route_type = 2
      AND (
        SPLIT_PART(st1.departure_time, ':', 1)::int * 3600
        + SPLIT_PART(st1.departure_time, ':', 2)::int * 60
        + SPLIT_PART(st1.departure_time, ':', 3)::int
      ) BETWEEN ${opts.earliestSec} AND ${opts.latestSec}
      AND COALESCE(st1.pickup_type, 0) = 0
      AND COALESCE(st2.drop_off_type, 0) = 0
    ORDER BY st1.departure_time
    LIMIT 30
  `) as TrainTripRow[];
  return rows;
}

async function synthesizeAlternateBusToTrain(
  itineraries: ShapedItinerary[],
  fromLat: number,
  fromLon: number,
  requestTimeIso: string,
  date: string,
): Promise<ShapedItinerary[]> {
  // Group MOTIS rail legs by corridor (rail_board → rail_dest). The
  // exemplar leg supplies stop names + final-walk shape; the actual
  // train trip used by each synthesised itinerary comes from the DB
  // pre-fetch — this is what lets us pair "61 leaves home at 20:05"
  // with "next train at 20:30" even when MOTIS's response only had
  // earlier trains.
  type Corridor = {
    railBoardStopId: string;
    railBoardLat: number;
    railBoardLon: number;
    railBoardName: string;
    railDestStopId: string;
    // Every leg AFTER the rail leg in this exemplar itinerary. For
    // 5-leg WBWRW exemplars this is just the terminal walk; for
    // 7-leg WBWRWBW exemplars (the inter-city case where MOTIS
    // emits a final BUS connection) it's [walk, bus, walk]. Synth
    // shifts the entire tail to anchor at the alt train arrival —
    // without this, the synth previously took only legs[i+1] (the
    // in-station transfer walk) and dropped the post-rail BUS +
    // final WALK, producing structurally truncated cards that ended
    // 2.6 km from the destination and got dismissed as
    // proximity_violation. Real-device Bug 2.
    postRailTail: ShapedItinerary["legs"];
    exemplarTrainLeg: ShapedItinerary["legs"][number];
  };
  const corridors = new Map<string, Corridor>();
  for (const it of itineraries) {
    for (let i = 0; i < it.legs.length; i++) {
      const leg = it.legs[i];
      const m = leg.mode.toUpperCase();
      if (m !== "RAIL" && m !== "REGIONAL_RAIL") continue;
      if (!leg.from.stop_id || !leg.to.stop_id) continue;
      const key = `${leg.from.stop_id}|${leg.to.stop_id}`;
      if (corridors.has(key)) continue;
      const postRailTail = it.legs.slice(i + 1);
      corridors.set(key, {
        railBoardStopId: leg.from.stop_id,
        railBoardLat: leg.from.lat,
        railBoardLon: leg.from.lon,
        railBoardName: leg.from.name,
        railDestStopId: leg.to.stop_id,
        postRailTail,
        exemplarTrainLeg: leg,
      });
    }
  }
  if (corridors.size === 0) return [];

  const requestSec = hmsToSeconds(timeInJerusalem(requestTimeIso));
  const requestMs = new Date(requestTimeIso).getTime();
  // Search up to 90 min ahead of the request — covers ~one full headway
  // beyond the depart-delay filter the client uses, so the user
  // genuinely sees "the next train you can catch with this bus" even
  // when the next bus on that line leaves a bit later than the fastest
  // direct option.
  const SYNTHESIS_WINDOW_SEC = 90 * 60;

  const corridorWork = await Promise.all(
    Array.from(corridors.values()).map(async (corridor) => {
      const [trainTrips, busCandidates] = await Promise.all([
        fetchTrainTripsInWindow({
          railFromStopId: corridor.railBoardStopId,
          railToStopId: corridor.railDestStopId,
          earliestSec: Math.max(0, requestSec - 60),
          latestSec: requestSec + SYNTHESIS_WINDOW_SEC,
          date,
        }).catch((err) => {
          console.error("[plan] train-trips fetch failed:", err);
          return [] as TrainTripRow[];
        }),
        fetchAlternateFirstLegsForTrain({
          fromLat,
          fromLon,
          railBoardStopId: corridor.railBoardStopId,
          earliestBusDepSec: Math.max(0, requestSec - 60),
          // Loose upper bound — JS pairs each candidate with a specific
          // DB train; the SQL just needs to return all viable buses.
          latestBusArrSec: requestSec + SYNTHESIS_WINDOW_SEC,
          date,
        }).catch((err) => {
          console.error("[plan] alt bus→train lookup failed:", err);
          return [] as AlternateFirstLegRow[];
        }),
      ]);
      return { corridor, trainTrips, busCandidates };
    }),
  );

  const synthesised: ShapedItinerary[] = [];

  // 20 min covers one full inter-city headway; beyond that the user
  // is better off taking a different bus or the direct bus combo
  // (which our score already prefers).
  const PLATFORM_WAIT_CAP_SEC = 20 * 60;
  // Per (corridor, train_trip) cell, keep at most this many lines
  // ranked by total walking. A pathological corridor can have 20+
  // bus lines all viable for the same train trip; capping prevents
  // candidate-pool blowup while preserving the user's most likely
  // commute (closest stops to home + rail).
  const LINES_PER_CELL_CAP = 5;

  // Hoisted out of the corridor loop so the same logical (line,
  // train_trip) cell isn't emitted twice when MOTIS returns
  // multiple rail-board stops for the same destination (e.g. Tel
  // Aviv stops 37292 / 37350 / 37358 all leading into the same
  // Herzliya → Jerusalem trip). Same train_trip.trip_id from
  // different corridors collapses to one card.
  const emittedCells = new Set<string>();

  for (const { corridor, trainTrips, busCandidates } of corridorWork) {
    if (trainTrips.length === 0) continue;

    // Group rows by line so we can find the dep-LATEST viable bus
    // per line per train_trip cell. fetchAlternateFirstLegsForTrain
    // returns ALL trips on each line's canonical (origin, near-rail)
    // pair within the search window.
    const byLine = new Map<
      string,
      Array<{
        row: AlternateFirstLegRow;
        busDepSec: number;
        busArrSec: number;
      }>
    >();
    for (const r of busCandidates) {
      const arr = byLine.get(r.route_short_name) ?? [];
      arr.push({
        row: r,
        busDepSec: hmsToSeconds(r.bus_dep_hms),
        busArrSec: hmsToSeconds(r.bus_arr_hms),
      });
      byLine.set(r.route_short_name, arr);
    }

    for (const trainTrip of trainTrips) {
      // Per (corridor, train_trip) cell: for each line, the
      // dep-LATEST bus that still catches this train. This is the
      // bus MOTIS V1 RAPTOR would have picked from this line's
      // trips, were it not Pareto-pruned by a competing line on the
      // same (arrival, transfers) pair.
      type CellPick = {
        line: string;
        row: AlternateFirstLegRow;
        totalWalkM: number;
      };
      const cellPicks: CellPick[] = [];
      for (const [line, lineRows] of byLine) {
        const railWalkSecForLine = Math.max(
          60,
          Math.ceil((lineRows[0].row.rail_walk_m * WALK_CIRCUITY) / 1.2),
        );
        const viable = lineRows.filter((e) => {
          const platform =
            trainTrip.dep_sec - (e.busArrSec + railWalkSecForLine);
          return (
            platform >= 0 &&
            platform <= PLATFORM_WAIT_CAP_SEC &&
            e.busDepSec >= requestSec - 60
          );
        });
        if (viable.length === 0) continue;
        const latest = viable.reduce((acc, e) =>
          e.busDepSec > acc.busDepSec ? e : acc,
        );
        cellPicks.push({
          line,
          row: latest.row,
          totalWalkM: latest.row.origin_walk_m + latest.row.rail_walk_m,
        });
      }
      if (cellPicks.length === 0) continue;

      // Volume cap: keep top N by total walking. Logged so we can
      // tell from prod logs when corridors are saturating the cap.
      cellPicks.sort((a, b) => a.totalWalkM - b.totalWalkM);
      if (cellPicks.length > LINES_PER_CELL_CAP) {
        const dropped = cellPicks
          .slice(LINES_PER_CELL_CAP)
          .map((p) => p.line);
        const kept = cellPicks
          .slice(0, LINES_PER_CELL_CAP)
          .map((p) => p.line);
        console.warn(
          `[plan] (corridor=${corridor.railBoardStopId}, train=${trainTrip.trip_id}) ${cellPicks.length} viable lines, capped to ${LINES_PER_CELL_CAP} by walking. kept=${kept.join(",")} dropped=${dropped.join(",")}`,
        );
        cellPicks.length = LINES_PER_CELL_CAP;
      }

      for (const pick of cellPicks) {
        const cellKey = `${pick.line}|${trainTrip.trip_id}`;
        if (emittedCells.has(cellKey)) continue;
        emittedCells.add(cellKey);

        const c = pick.row;
        const railWalkSec = Math.max(
          60,
          Math.ceil((c.rail_walk_m * WALK_CIRCUITY) / 1.2),
        );
        const originWalkSec = Math.max(
          60,
          Math.ceil((c.origin_walk_m * WALK_CIRCUITY) / 1.2),
        );
        const busDepIso = hmsToIsoUtc(c.bus_dep_hms, date);
        const busArrIso = hmsToIsoUtc(c.bus_arr_hms, date);
        const originWalkStartIso = new Date(
          new Date(busDepIso).getTime() - originWalkSec * 1000,
        ).toISOString();
        const railWalkEndIso = new Date(
          new Date(busArrIso).getTime() + railWalkSec * 1000,
        ).toISOString();
        if (new Date(originWalkStartIso).getTime() < requestMs - 60_000) {
          continue;
        }

        const trainDepIso = hmsToIsoUtc(trainTrip.dep_hms, date);
        const trainArrIso = hmsToIsoUtc(trainTrip.arr_hms, date);
        if (
          new Date(railWalkEndIso).getTime() >
          new Date(trainDepIso).getTime()
        ) {
          continue;
        }
        const trainDurationSec =
          (new Date(trainArrIso).getTime() -
            new Date(trainDepIso).getTime()) /
          1000;

        const legs: ShapedItinerary["legs"] = [
          {
            mode: "WALK",
            from: { name: "START", lat: fromLat, lon: fromLon },
            to: {
              name: c.origin_stop_name,
              lat: c.origin_stop_lat,
              lon: c.origin_stop_lon,
              stop_id: c.origin_stop_id,
            },
            start_time: originWalkStartIso,
            end_time: busDepIso,
            duration_seconds: originWalkSec,
            distance_m: c.origin_walk_m,
          },
          {
            mode: "BUS",
            from: {
              name: c.origin_stop_name,
              lat: c.origin_stop_lat,
              lon: c.origin_stop_lon,
              stop_id: c.origin_stop_id,
            },
            to: {
              name: c.rail_near_stop_name,
              lat: c.rail_near_stop_lat,
              lon: c.rail_near_stop_lon,
              stop_id: c.rail_near_stop_id,
            },
            start_time: busDepIso,
            end_time: busArrIso,
            duration_seconds:
              (new Date(busArrIso).getTime() -
                new Date(busDepIso).getTime()) /
              1000,
            route_short_name: c.route_short_name,
            route_long_name: c.route_long_name ?? undefined,
            headsign: c.trip_headsign ?? undefined,
            trip_id: c.trip_id,
          },
          {
            mode: "WALK",
            from: {
              name: c.rail_near_stop_name,
              lat: c.rail_near_stop_lat,
              lon: c.rail_near_stop_lon,
              stop_id: c.rail_near_stop_id,
            },
            to: {
              name: corridor.railBoardName,
              lat: corridor.railBoardLat,
              lon: corridor.railBoardLon,
              stop_id: corridor.railBoardStopId,
            },
            start_time: busArrIso,
            end_time: railWalkEndIso,
            duration_seconds: railWalkSec,
            distance_m: c.rail_walk_m,
          },
          // Reuse the corridor's exemplar leg shape but swap in the
          // matched-from-DB train trip's actual times + route info.
          {
            ...corridor.exemplarTrainLeg,
            start_time: trainDepIso,
            end_time: trainArrIso,
            duration_seconds: trainDurationSec,
            route_short_name:
              trainTrip.route_short_name ??
              corridor.exemplarTrainLeg.route_short_name,
            route_long_name:
              trainTrip.route_long_name ??
              corridor.exemplarTrainLeg.route_long_name,
            headsign:
              trainTrip.trip_headsign ??
              corridor.exemplarTrainLeg.headsign,
            trip_id: trainTrip.trip_id,
            // Different train trip than the exemplar — alts inherited
            // from spread are stale; clear so re-enrichment picks the
            // right pair (rail_from → rail_to is unchanged so this
            // typically yields the same set, but staying defensive).
            alternate_lines: undefined,
          },
        ];
        // Shift the entire post-rail tail (every leg after the rail
        // leg in the exemplar) to anchor at the new alt train arrival.
        // For 5-leg exemplars this is just the terminal walk; for
        // 7-leg WBWRWBW exemplars it includes the in-station transfer
        // walk + post-rail BUS + final walk to destination.
        //
        // Each leg's start/end shifts uniformly by
        // (newTrainArr − exemplarTrainArr). The synthesized post-rail
        // BUS leg keeps the exemplar's trip_id (which references a
        // different train arrival's connection) — known debt accepted
        // for this round. route_short_name, stops, and timing all
        // display correctly; the stale trip_id only affects the
        // intermediate-stops list in trip-detail rendering. Option 2
        // (DB-look-up post-rail bus per cell) queued as follow-up.
        const exemplarTrainArrMs = new Date(
          corridor.exemplarTrainLeg.end_time,
        ).getTime();
        const newTrainArrMs = new Date(trainArrIso).getTime();
        const tailShiftMs = newTrainArrMs - exemplarTrainArrMs;
        for (const tailLeg of corridor.postRailTail) {
          const origStartMs = new Date(tailLeg.start_time).getTime();
          const origEndMs = new Date(tailLeg.end_time).getTime();
          legs.push({
            ...tailLeg,
            start_time: new Date(origStartMs + tailShiftMs).toISOString(),
            end_time: new Date(origEndMs + tailShiftMs).toISOString(),
          });
        }

        const startTime = legs[0].start_time;
        const endTime = legs[legs.length - 1].end_time;
        const durationSec =
          (new Date(endTime).getTime() - new Date(startTime).getTime()) /
          1000;

        synthesised.push({
          duration_seconds: durationSec,
          start_time: startTime,
          end_time: endTime,
          transfers: 1,
          legs,
        });
      }
    }
  }
  return synthesised;
}

// ─── Common-transfer-point synthesis ─────────────────────────────────
//
// MOTIS V1's Pareto front emits at most one (first_line, second_line)
// itinerary per (arrival, transfers) cell. When several
// (first_line, *) options share a downstream hub where multiple
// connector lines converge, the rider's actual best move is to ride
// the first leg to that hub and board whichever connector arrives
// first. MOTIS doesn't surface that "common-transfer-point" itinerary;
// it only surfaces the per-connector specific paths, each forcing the
// rider to pre-commit. This synthesizer fills that gap.
//
// Algorithm: group MOTIS itineraries by first transit line; for groups
// with ≥2 distinct second-lines, scan the full downstream stop
// sequence of an exemplar first-leg trip; at each stop on that
// sequence, find every line that ALSO stops there AND reaches a stop
// near the destination; pick the transfer stop maximising connector
// union size, breaking ties by earliest expected arrival at the
// destination. Build one synthetic card with the fastest connector as
// primary and the rest as alternates.
//
// Replacement: the caller drops component itineraries whose arrival
// is within 3 min of the synthetic's earliest. Slower components
// (>3 min off) stay so the rider sees that committing to a specific
// connector buys nothing.

const COMMON_TRANSFER_DEST_RADIUS_M = 500;
const COMMON_TRANSFER_PLATFORM_WAIT_CAP_SEC = 20 * 60;
const COMMON_TRANSFER_HARD_CAP = 10;
const COMMON_TRANSFER_CONNECTORS_PER_CARD = 5;
// Defense-in-depth cap on the first-leg lines union surfaced as
// alternate_lines on a synth card's first transit leg. Once the
// alts-staleness fix is in place, the natural union for a synth's
// (from, transfer_stop) pair is typically 1-3 lines (only the lines
// genuinely running that exact segment). 3 keeps the displayed
// "X/Y/Z → ..." readable even if the alts query somehow over-returns.
const COMMON_TRANSFER_FIRST_LEG_UNION_CAP = 3;

type DestNearStop = {
  stop_id: string;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
  dest_walk_m: number;
};

async function fetchDestNearStops(opts: {
  toLat: number;
  toLon: number;
}): Promise<DestNearStop[]> {
  return (await sql`
    SELECT
      s.stop_id,
      s.stop_name,
      s.stop_lat,
      s.stop_lon,
      CEIL(
        ST_Distance(
          s.geom::geography,
          ST_MakePoint(${opts.toLon}, ${opts.toLat})::geography
        )
      )::int AS dest_walk_m
    FROM stops s
    WHERE ST_DWithin(
            s.geom::geography,
            ST_MakePoint(${opts.toLon}, ${opts.toLat})::geography,
            ${COMMON_TRANSFER_DEST_RADIUS_M}
          )
      AND COALESCE(s.location_type, 0) = 0
  `) as DestNearStop[];
}

type FirstLegTripStopRow = {
  trip_id: string;
  stop_sequence: number;
  stop_id: string;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
  arrival_time: string;
  departure_time: string;
};

// Resolve each (first_line, board_stop, alight_stop, dep_hms) tuple to
// a concrete trip_id, then return the FULL downstream stop sequence
// from the boarding stop onward. We need stops AFTER the alight too —
// the synthesizer might choose a transfer stop later in the trip than
// MOTIS picked.
async function fetchFirstLegTripSequences(
  legs: Array<{
    fromId: string;
    line: string;
    depHms: string;
    targetSec: number;
  }>,
  date: string,
): Promise<Map<string, FirstLegTripStopRow[]>> {
  if (legs.length === 0) return new Map();

  const fromIds = Array.from(new Set(legs.map((l) => l.fromId)));
  const lines = Array.from(new Set(legs.map((l) => l.line)));

  const candidates = (await sql`
    WITH active_today AS (
      SELECT service_id FROM calendar
      WHERE ${date}::date BETWEEN start_date AND end_date
        AND CASE EXTRACT(DOW FROM ${date}::date)::int
              WHEN 0 THEN sunday WHEN 1 THEN monday WHEN 2 THEN tuesday
              WHEN 3 THEN wednesday WHEN 4 THEN thursday
              WHEN 5 THEN friday WHEN 6 THEN saturday
            END = 1
    )
    SELECT
      st.trip_id,
      st.stop_id AS from_stop,
      st.stop_sequence AS from_seq,
      r.route_short_name,
      (
        SPLIT_PART(st.departure_time, ':', 1)::int * 3600
        + SPLIT_PART(st.departure_time, ':', 2)::int * 60
        + SPLIT_PART(st.departure_time, ':', 3)::int
      ) AS dep_sec
    FROM stop_times st
    JOIN trips t ON t.trip_id = st.trip_id
      AND t.service_id IN (SELECT service_id FROM active_today)
    JOIN routes r ON r.route_id = t.route_id
    WHERE st.stop_id IN ${sql(fromIds)}
      AND r.route_short_name IN ${sql(lines)}
      AND r.route_type = 3
      AND COALESCE(st.pickup_type, 0) = 0
  `) as Array<{
    trip_id: string;
    from_stop: string;
    from_seq: number;
    route_short_name: string;
    dep_sec: number;
  }>;

  // Match each requested leg to its closest-dep_time trip (within a
  // ±2 min tolerance — same heuristic fetchIntermediateStops uses).
  const picks = new Map<string, { tripId: string; fromSeq: number }>();
  for (const leg of legs) {
    let best: (typeof candidates)[number] | null = null;
    let bestDelta = Infinity;
    for (const c of candidates) {
      if (c.from_stop !== leg.fromId || c.route_short_name !== leg.line) {
        continue;
      }
      const delta = Math.abs(c.dep_sec - leg.targetSec);
      if (delta < bestDelta) {
        bestDelta = delta;
        best = c;
      }
    }
    if (best && bestDelta <= TRIP_MATCH_TOLERANCE_SEC) {
      picks.set(`${leg.fromId}|${leg.line}|${leg.depHms}`, {
        tripId: best.trip_id,
        fromSeq: best.from_seq,
      });
    }
  }
  if (picks.size === 0) return new Map();

  const tripIds = Array.from(new Set(Array.from(picks.values()).map((p) => p.tripId)));
  const stopRows = (await sql`
    SELECT
      st.trip_id,
      st.stop_sequence,
      st.stop_id,
      s.stop_name,
      s.stop_lat,
      s.stop_lon,
      st.arrival_time,
      st.departure_time
    FROM stop_times st
    JOIN stops s ON s.stop_id = st.stop_id
    WHERE st.trip_id IN ${sql(tripIds)}
    ORDER BY st.trip_id, st.stop_sequence
  `) as FirstLegTripStopRow[];

  const stopsByTrip = new Map<string, FirstLegTripStopRow[]>();
  for (const r of stopRows) {
    const list = stopsByTrip.get(r.trip_id) ?? [];
    list.push(r);
    stopsByTrip.set(r.trip_id, list);
  }

  // Return per-leg-key the downstream stop sequence (from boarding
  // onward, EXCLUSIVE of the boarding stop itself — the rider can't
  // alight where they boarded).
  const out = new Map<string, FirstLegTripStopRow[]>();
  for (const [legKey, pick] of picks) {
    const all = stopsByTrip.get(pick.tripId) ?? [];
    out.set(
      legKey,
      all.filter((s) => s.stop_sequence > pick.fromSeq),
    );
  }
  return out;
}

type ConnectorTripRow = {
  transfer_stop: string;
  trip_id: string;
  conn_dep_hms: string;
  conn_dep_sec: number;
  conn_line: string;
  conn_long_name: string | null;
  conn_route_id: string;
  conn_headsign: string | null;
  conn_end_stop: string;
  conn_end_stop_name: string;
  conn_end_stop_lat: number;
  conn_end_stop_lon: number;
  conn_end_walk_m: number;
  conn_arr_hms: string;
  conn_arr_sec: number;
};

// For each candidate transfer stop, return every connector trip that
// boards at that stop AND alights at a stop within
// COMMON_TRANSFER_DEST_RADIUS_M of the destination. Window-bounded.
async function fetchConnectorsAtTransferStops(opts: {
  transferStops: string[];
  toLat: number;
  toLon: number;
  earliestSec: number;
  latestSec: number;
  date: string;
}): Promise<ConnectorTripRow[]> {
  if (opts.transferStops.length === 0) return [];
  return (await sql`
    WITH active_today AS (
      SELECT service_id FROM calendar
      WHERE ${opts.date}::date BETWEEN start_date AND end_date
        AND CASE EXTRACT(DOW FROM ${opts.date}::date)::int
              WHEN 0 THEN sunday WHEN 1 THEN monday WHEN 2 THEN tuesday
              WHEN 3 THEN wednesday WHEN 4 THEN thursday
              WHEN 5 THEN friday WHEN 6 THEN saturday
            END = 1
    ),
    dest_near AS (
      SELECT
        s.stop_id,
        s.stop_name,
        s.stop_lat,
        s.stop_lon,
        CEIL(
          ST_Distance(
            s.geom::geography,
            ST_MakePoint(${opts.toLon}, ${opts.toLat})::geography
          )
        )::int AS dest_walk_m
      FROM stops s
      WHERE ST_DWithin(
              s.geom::geography,
              ST_MakePoint(${opts.toLon}, ${opts.toLat})::geography,
              ${COMMON_TRANSFER_DEST_RADIUS_M}
            )
        AND COALESCE(s.location_type, 0) = 0
    )
    SELECT
      st1.stop_id AS transfer_stop,
      st1.trip_id,
      st1.departure_time AS conn_dep_hms,
      (
        SPLIT_PART(st1.departure_time, ':', 1)::int * 3600
        + SPLIT_PART(st1.departure_time, ':', 2)::int * 60
        + SPLIT_PART(st1.departure_time, ':', 3)::int
      ) AS conn_dep_sec,
      r.route_short_name AS conn_line,
      r.route_long_name AS conn_long_name,
      r.route_id AS conn_route_id,
      t.trip_headsign AS conn_headsign,
      st2.stop_id AS conn_end_stop,
      dn.stop_name AS conn_end_stop_name,
      dn.stop_lat AS conn_end_stop_lat,
      dn.stop_lon AS conn_end_stop_lon,
      dn.dest_walk_m AS conn_end_walk_m,
      st2.arrival_time AS conn_arr_hms,
      (
        SPLIT_PART(st2.arrival_time, ':', 1)::int * 3600
        + SPLIT_PART(st2.arrival_time, ':', 2)::int * 60
        + SPLIT_PART(st2.arrival_time, ':', 3)::int
      ) AS conn_arr_sec
    FROM stop_times st1
    JOIN stop_times st2 ON st2.trip_id = st1.trip_id
      AND st2.stop_sequence > st1.stop_sequence
    JOIN trips t ON t.trip_id = st1.trip_id
      AND t.service_id IN (SELECT service_id FROM active_today)
    JOIN routes r ON r.route_id = t.route_id
    JOIN dest_near dn ON dn.stop_id = st2.stop_id
    WHERE st1.stop_id IN ${sql(opts.transferStops)}
      AND r.route_type = 3
      AND r.route_short_name IS NOT NULL
      AND (
        SPLIT_PART(st1.departure_time, ':', 1)::int * 3600
        + SPLIT_PART(st1.departure_time, ':', 2)::int * 60
        + SPLIT_PART(st1.departure_time, ':', 3)::int
      ) BETWEEN ${opts.earliestSec} AND ${opts.latestSec}
      AND COALESCE(st1.pickup_type, 0) = 0
      AND COALESCE(st2.drop_off_type, 0) = 0
  `) as ConnectorTripRow[];
}

// ─── Strict logical dominance (Rule 3) ────────────────────────────────
//
// Drop card Y when there exists card X such that:
//   - X.first_leg.route_short_name == Y.first_leg.route_short_name
//   - X.connector_set ⊇ Y.connector_set
//   - X.arrival ≤ Y.arrival
//   - X.transfers ≤ Y.transfers
//   - X.walk ≤ Y.walk
//   - at least one of the above is strict (avoid identity)
//
// This is the formalisation of "rank A makes rank B redundant" in the
// connector-union-card pattern: every dimension a rider could care
// about is weakly worse on Y, and at least one strictly worse.
//
// Keyed on route_short_name, not trip_id. The arrival-time check
// is the right protector for the "later trip is still useful" case:
// a later same-line trip that still has a competitive arrival
// survives (its arrival can be earlier than another card's despite
// being a later departure, e.g. faster routing variant), while a
// later same-line trip whose arrival is dominated by another card
// is noise. Trip_id-keyed missed this — it preserved later 47s
// whose arrival was dominated by an earlier 47 hub-synth.
//
// Replaces the per-synth `commonTransferReplacedKeys` machinery,
// which was a special-case Rule 3 keyed on connector membership +
// 3-min time tolerance. One global filter is the right shape; two
// implementations of the same rule will diverge.

function firstTransitLeg(
  it: ShapedItinerary,
): ShapedItinerary["legs"][number] | undefined {
  return it.legs.find((l) => l.mode.toUpperCase() !== "WALK");
}

function connectorSetLines(it: ShapedItinerary): Set<string> {
  // Lines used in any transit leg AFTER the first. A leg contributes
  // its route_short_name plus all server-attached alternate_lines —
  // alternates are equivalent options the rider can take instead of
  // the primary, so they count as part of the set.
  const set = new Set<string>();
  const transit = it.legs.filter((l) => l.mode.toUpperCase() !== "WALK");
  for (let i = 1; i < transit.length; i++) {
    const leg = transit[i];
    if (leg.route_short_name) set.add(leg.route_short_name);
    for (const alt of leg.alternate_lines ?? []) set.add(alt);
  }
  return set;
}

function totalWalkSeconds(it: ShapedItinerary): number {
  let s = 0;
  for (const leg of it.legs) {
    if (leg.mode.toUpperCase() === "WALK") s += leg.duration_seconds;
  }
  return s;
}

function strictlyDominates(
  x: ShapedItinerary,
  y: ShapedItinerary,
): boolean {
  if (x === y) return false;
  const xFirst = firstTransitLeg(x);
  const yFirst = firstTransitLeg(y);
  if (!xFirst || !yFirst) return false;

  // Same first-leg route_short_name. Note: NOT trip_id-keyed.
  //
  // Earlier iterations of this filter required identical trip_id, on
  // the theory that two physical departures of the same line at e.g.
  // 12:01 and 12:21 are independent options. In practice the
  // arrival-time check below is the right protector: a later trip
  // that still has a competitive arrival survives (because some
  // earlier trip's arrival can't be ≤ a later trip's), while a later
  // trip whose arrival is dominated by another card on the list is
  // noise — same line, same (or subset) connectors, later arrival,
  // no rider would prefer it. route_short_name keying lets the
  // dominance fire on these "next 47 doesn't help" cases.
  //
  // Risk: short_names that conflate unrelated routes across agencies
  // (the bus-32 case: 24 unrelated routes share short_name "32").
  // The connector-set superset check + arrival/walk checks contain
  // the risk: two unrelated routes that both reach the user's
  // destination would have to coincidentally share the connector
  // shape AND the slower one's arrival to fire a drop, which is
  // implausible for genuinely different physical routes.
  if (!xFirst.route_short_name || !yFirst.route_short_name) return false;
  if (xFirst.route_short_name !== yFirst.route_short_name) return false;

  // X.connector_set ⊇ Y.connector_set
  const xConn = connectorSetLines(x);
  const yConn = connectorSetLines(y);
  for (const c of yConn) if (!xConn.has(c)) return false;

  const xArr = new Date(x.end_time).getTime();
  const yArr = new Date(y.end_time).getTime();
  if (xArr > yArr) return false;

  if (x.transfers > y.transfers) return false;

  const xWalk = totalWalkSeconds(x);
  const yWalk = totalWalkSeconds(y);
  if (xWalk > yWalk) return false;

  // At least one strict — otherwise X and Y are identical on every
  // axis we care about and dropping either is arbitrary.
  const strictArr = xArr < yArr;
  const strictXfer = x.transfers < y.transfers;
  const strictWalk = xWalk < yWalk;
  const strictConn = xConn.size > yConn.size;
  return strictArr || strictXfer || strictWalk || strictConn;
}

type DominanceDrop = {
  dropped: ShapedItinerary;
  dominator: ShapedItinerary;
};

function strictDominanceFilter(
  itineraries: ShapedItinerary[],
): { kept: ShapedItinerary[]; drops: DominanceDrop[] } {
  const dropped = new Set<number>();
  const drops: DominanceDrop[] = [];
  // Don't skip already-dropped i's — even a card that's later
  // dropped by a third dominator can validly dominate something
  // else, and the relation should be order-independent.
  for (let i = 0; i < itineraries.length; i++) {
    for (let j = 0; j < itineraries.length; j++) {
      if (i === j || dropped.has(j)) continue;
      if (strictlyDominates(itineraries[i], itineraries[j])) {
        dropped.add(j);
        drops.push({
          dropped: itineraries[j],
          dominator: itineraries[i],
        });
      }
    }
  }
  return {
    kept: itineraries.filter((_, idx) => !dropped.has(idx)),
    drops,
  };
}

// ─── TransitWorseThanWalkFilter (OTP2 port) ────────────────────────────
//
// If walking from origin to destination is competitive with the
// transit options, drop the transit options that aren't competitive
// with walking. OTP2's `removeTransitWithHigherCostThanBestOnStreetOnly`
// uses the cost-limit function `"1m + 1.30 t"` — drop transit T if
// T.duration > walk.duration · 1.30 + 60s. Israel-relevant for
// short Tel Aviv urban trips where 800m of walking beats waiting
// 15 minutes for a bus.
//
// MOTIS V1 doesn't return walk-only itineraries at default mode set,
// so we synthesize a baseline cost from haversine × circuity ÷ speed.
// This is rougher than OTP2's actual OSM-routed walk cost but
// adequate for the threshold semantics — when the trip is long
// enough that walking is irrelevant, the limit is so loose that
// nothing drops; when the trip is short, the haversine baseline
// is close enough to actual walking distance that the filter
// behaves correctly.
const WALK_SPEED_MPS = 1.2;
const TRANSIT_VS_WALK_MULTIPLIER = 1.3;
const TRANSIT_VS_WALK_OFFSET_SEC = 60;

function haversineMeters(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

type WalkCompareDrop = {
  dropped: ShapedItinerary;
  walkBaselineSec: number;
  limitSec: number;
};

function transitWorseThanWalkFilter(
  itineraries: ShapedItinerary[],
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): { kept: ShapedItinerary[]; drops: WalkCompareDrop[] } {
  const distM = haversineMeters(
    { lat: fromLat, lon: fromLon },
    { lat: toLat, lon: toLon },
  );
  const walkBaselineSec = (distM * WALK_CIRCUITY) / WALK_SPEED_MPS;
  const limitSec =
    walkBaselineSec * TRANSIT_VS_WALK_MULTIPLIER +
    TRANSIT_VS_WALK_OFFSET_SEC;
  const kept: ShapedItinerary[] = [];
  const drops: WalkCompareDrop[] = [];
  for (const it of itineraries) {
    if (it.duration_seconds > limitSec) {
      drops.push({ dropped: it, walkBaselineSec, limitSec });
    } else {
      kept.push(it);
    }
  }
  return { kept, drops };
}

// ─── DirectVsTransferFilter (Phase 2 #4) ──────────────────────────────
//
// If a 0-transfer (direct) option exists, drop transfer-using cards
// whose savings vs the direct option are below max(5 min, 15% of
// direct duration). The user must save meaningfully to justify the
// transfer's cognitive overhead.
//
// Relative-not-absolute on purpose. Trimet's OTP2 issue #3309 settled
// this: a fixed minute threshold breaks for both very-short trips
// (10 min IS the whole trip) and very-long trips (10 min saved on a
// 4-hour intercity ride is irrelevant). The max(absolute, relative)
// form caps both ends — at least 5 min saved on short trips, at
// least 15% saved on long ones.
//
// No-op when no 0-transfer card exists (typical for inter-city ODs
// where transfer is necessary).
const DIRECT_VS_TRANSFER_OFFSET_SEC = 5 * 60;
const DIRECT_VS_TRANSFER_RELATIVE = 0.15;

type DirectVsTransferDrop = {
  dropped: ShapedItinerary;
  direct: ShapedItinerary;
  requiredSavingsSec: number;
  actualSavingsSec: number;
};

function directVsTransferFilter(
  itineraries: ShapedItinerary[],
): { kept: ShapedItinerary[]; drops: DirectVsTransferDrop[] } {
  let bestDirect: ShapedItinerary | undefined;
  for (const it of itineraries) {
    if (
      it.transfers === 0 &&
      (!bestDirect || it.duration_seconds < bestDirect.duration_seconds)
    ) {
      bestDirect = it;
    }
  }
  if (!bestDirect) {
    return { kept: itineraries, drops: [] };
  }
  const directDur = bestDirect.duration_seconds;
  const requiredSavingsSec = Math.max(
    DIRECT_VS_TRANSFER_OFFSET_SEC,
    directDur * DIRECT_VS_TRANSFER_RELATIVE,
  );
  const kept: ShapedItinerary[] = [];
  const drops: DirectVsTransferDrop[] = [];
  for (const it of itineraries) {
    if (it.transfers > 0) {
      const actualSavingsSec = directDur - it.duration_seconds;
      if (actualSavingsSec < requiredSavingsSec) {
        drops.push({
          dropped: it,
          direct: bestDirect,
          requiredSavingsSec,
          actualSavingsSec,
        });
        continue;
      }
    }
    kept.push(it);
  }
  return { kept, drops };
}

type CommonTransferOutput = {
  synthetic: ShapedItinerary[];
};

async function synthesizeCommonTransferPoint(
  shaped: ShapedItinerary[],
  toLat: number,
  toLon: number,
  requestTimeIso: string,
  date: string,
): Promise<CommonTransferOutput> {
  const empty: CommonTransferOutput = {
    synthetic: [],
  };

  // Group MOTIS itineraries with shape walk-bus-walk-bus-walk by the
  // first leg's TRIP_ID (the underlying GTFS physical run), not by
  // route_short_name. Same-name lines across different agencies/
  // corridors share short_names but are not interchangeable
  // (the bus-32 case: 24 unrelated routes share short_name "32").
  // Same-trip = genuinely the same physical bus = genuinely
  // interchangeable. Falls back to route_short_name when trip_id is
  // missing — defensive only; threading was added so this fallback
  // shouldn't trip in practice.
  // Bus→train and longer shapes are handled by their own
  // synthesizers.
  type GroupItin = {
    firstLineLeg: ShapedItinerary["legs"][number];
    secondLineLeg: ShapedItinerary["legs"][number];
    full: ShapedItinerary;
    finalWalkLeg: ShapedItinerary["legs"][number] | null;
  };
  const byFirstTrip = new Map<string, GroupItin[]>();
  for (const it of shaped) {
    const transit = it.legs.filter((l) => l.mode.toUpperCase() !== "WALK");
    if (transit.length !== 2) continue;
    if (
      transit[0].mode.toUpperCase() !== "BUS" ||
      transit[1].mode.toUpperCase() !== "BUS"
    ) {
      continue;
    }
    if (!transit[0].route_short_name || !transit[1].route_short_name) continue;
    if (!transit[0].from.stop_id) continue;
    const lastLeg = it.legs[it.legs.length - 1];
    const finalWalk =
      lastLeg && lastLeg.mode.toUpperCase() === "WALK" ? lastLeg : null;
    const groupKey = transit[0].trip_id ?? `name:${transit[0].route_short_name}`;
    const arr = byFirstTrip.get(groupKey) ?? [];
    arr.push({
      firstLineLeg: transit[0],
      secondLineLeg: transit[1],
      full: it,
      finalWalkLeg: finalWalk,
    });
    byFirstTrip.set(groupKey, arr);
  }

  // Only synthesize where ≥2 distinct second-lines exist on the same
  // first-leg trip.
  type Candidate = {
    groupKey: string;
    firstLine: string;
    items: GroupItin[];
    distinctSecond: Set<string>;
    exemplar: GroupItin;
  };
  const candidates: Candidate[] = [];
  for (const [groupKey, items] of byFirstTrip) {
    const distinctSecond = new Set<string>();
    for (const i of items) {
      if (i.secondLineLeg.route_short_name) {
        distinctSecond.add(i.secondLineLeg.route_short_name);
      }
    }
    if (distinctSecond.size < 2) continue;
    // Exemplar = the one whose first-leg trip we'll enumerate. Pick the
    // earliest-departing first leg in the group — gives us the longest
    // downstream window to find connectors in.
    const exemplar = items.reduce((a, b) =>
      new Date(a.firstLineLeg.start_time).getTime() <
      new Date(b.firstLineLeg.start_time).getTime()
        ? a
        : b,
    );
    candidates.push({
      groupKey,
      firstLine: exemplar.firstLineLeg.route_short_name!,
      items,
      distinctSecond,
      exemplar,
    });
  }
  if (candidates.length === 0) return empty;

  // Stage A: dest-near stops + first-leg trip downstream stop sequences
  // (parallel).
  const firstLegLookups = candidates.map((c) => ({
    fromId: c.exemplar.firstLineLeg.from.stop_id!,
    line: c.firstLine,
    depHms: timeInJerusalem(c.exemplar.firstLineLeg.start_time),
    targetSec: hmsToSeconds(timeInJerusalem(c.exemplar.firstLineLeg.start_time)),
  }));
  const [destNearStops, firstLegSequences] = await Promise.all([
    fetchDestNearStops({ toLat, toLon }).catch((err) => {
      console.error("[plan] dest-near lookup failed:", err);
      return [] as DestNearStop[];
    }),
    fetchFirstLegTripSequences(firstLegLookups, date).catch((err) => {
      console.error("[plan] first-leg trip sequence lookup failed:", err);
      return new Map<string, FirstLegTripStopRow[]>();
    }),
  ]);
  if (destNearStops.length === 0) return empty;

  // Build the global candidate-transfer-stop set from all first-leg
  // sequences. Single bulk connector query keyed on this set.
  const transferStopSet = new Set<string>();
  for (const seq of firstLegSequences.values()) {
    for (const s of seq) transferStopSet.add(s.stop_id);
  }
  if (transferStopSet.size === 0) return empty;

  const requestSec = hmsToSeconds(timeInJerusalem(requestTimeIso));
  const SYNTHESIS_WINDOW_SEC = 90 * 60;
  const connectorRows = await fetchConnectorsAtTransferStops({
    transferStops: Array.from(transferStopSet),
    toLat,
    toLon,
    earliestSec: Math.max(0, requestSec - 60),
    latestSec: requestSec + SYNTHESIS_WINDOW_SEC,
    date,
  }).catch((err) => {
    console.error("[plan] connector lookup failed:", err);
    return [] as ConnectorTripRow[];
  });
  if (connectorRows.length === 0) return empty;

  // Index connectors by transfer stop for quick lookup per candidate.
  const connectorsByStop = new Map<string, ConnectorTripRow[]>();
  for (const r of connectorRows) {
    const list = connectorsByStop.get(r.transfer_stop) ?? [];
    list.push(r);
    connectorsByStop.set(r.transfer_stop, list);
  }

  const synthetic: ShapedItinerary[] = [];

  for (const cand of candidates) {
    if (synthetic.length >= COMMON_TRANSFER_HARD_CAP) {
      console.warn(
        `[plan] common-transfer synth hit hard cap of ${COMMON_TRANSFER_HARD_CAP}, skipping remaining candidates`,
      );
      break;
    }
    const exemplarLegKey = `${cand.exemplar.firstLineLeg.from.stop_id}|${cand.firstLine}|${timeInJerusalem(cand.exemplar.firstLineLeg.start_time)}`;
    const seq = firstLegSequences.get(exemplarLegKey);
    if (!seq || seq.length === 0) continue;

    // For each candidate transfer stop on the exemplar's downstream
    // sequence, compute (a) the union of connector lines that reach
    // dest, (b) the earliest expected arrival at dest via any
    // connector. Earliest arrival = conn_arr_sec + end_walk_sec.
    type StopScore = {
      seq: FirstLegTripStopRow;
      firstLegArrSec: number;
      // Per-line: the chosen (earliest-dest-arrival) connector trip.
      bestPerLine: Map<string, ConnectorTripRow>;
      earliestDestArrSec: number;
      lineUnion: string[];
    };
    const stopScores: StopScore[] = [];
    for (const stop of seq) {
      const conns = connectorsByStop.get(stop.stop_id);
      if (!conns) continue;
      const firstLegArrSec = hmsToSeconds(stop.arrival_time);
      // Pick the earliest viable trip per line at this stop. "Viable" =
      // connector dep ≥ first-leg arrival (with a minimum boarding
      // buffer of 60s — pickup_type filtering already excludes
      // forbidden boards), within the platform-wait cap, and not
      // before the request time.
      const bestPerLine = new Map<string, ConnectorTripRow>();
      for (const c of conns) {
        const wait = c.conn_dep_sec - firstLegArrSec;
        if (wait < 0 || wait > COMMON_TRANSFER_PLATFORM_WAIT_CAP_SEC) continue;
        if (c.conn_dep_sec < requestSec - 60) continue;
        const existing = bestPerLine.get(c.conn_line);
        // Earliest dest arrival = conn_arr_sec + end_walk_sec. Pick
        // the connector trip+endpoint that minimises that, per line.
        const candArr = c.conn_arr_sec + Math.ceil((c.conn_end_walk_m * WALK_CIRCUITY) / 1.2);
        const existingArr = existing
          ? existing.conn_arr_sec + Math.ceil((existing.conn_end_walk_m * WALK_CIRCUITY) / 1.2)
          : Infinity;
        if (candArr < existingArr) bestPerLine.set(c.conn_line, c);
      }
      // Exclude the exemplar's own first line from the connector union
      // — riding 47 then transferring to 47 is not a transfer.
      bestPerLine.delete(cand.firstLine);
      if (bestPerLine.size < 2) continue;
      let earliestDestArrSec = Infinity;
      for (const c of bestPerLine.values()) {
        const arr = c.conn_arr_sec + Math.ceil((c.conn_end_walk_m * WALK_CIRCUITY) / 1.2);
        if (arr < earliestDestArrSec) earliestDestArrSec = arr;
      }
      stopScores.push({
        seq: stop,
        firstLegArrSec,
        bestPerLine,
        earliestDestArrSec,
        lineUnion: Array.from(bestPerLine.keys()),
      });
    }
    if (stopScores.length === 0) continue;

    // Score: (connector union size DESC, earliest dest arrival ASC).
    stopScores.sort((a, b) => {
      const sizeDiff = b.bestPerLine.size - a.bestPerLine.size;
      if (sizeDiff !== 0) return sizeDiff;
      return a.earliestDestArrSec - b.earliestDestArrSec;
    });
    const winner = stopScores[0];

    // Cap connectors per card by combined-walking proxy (origin walk
    // is fixed per card; rank by (conn_dep_wait + conn_ride +
    // end_walk) ascending and keep top N).
    const connectorList = Array.from(winner.bestPerLine.values());
    connectorList.sort((a, b) => {
      const aArr = a.conn_arr_sec + Math.ceil((a.conn_end_walk_m * WALK_CIRCUITY) / 1.2);
      const bArr = b.conn_arr_sec + Math.ceil((b.conn_end_walk_m * WALK_CIRCUITY) / 1.2);
      return aArr - bArr;
    });
    if (connectorList.length > COMMON_TRANSFER_CONNECTORS_PER_CARD) {
      const dropped = connectorList
        .slice(COMMON_TRANSFER_CONNECTORS_PER_CARD)
        .map((c) => c.conn_line);
      const kept = connectorList
        .slice(0, COMMON_TRANSFER_CONNECTORS_PER_CARD)
        .map((c) => c.conn_line);
      console.warn(
        `[plan] common-transfer (${cand.firstLine} @ ${winner.seq.stop_id}) ${connectorList.length} connectors, capped to ${COMMON_TRANSFER_CONNECTORS_PER_CARD}. kept=${kept.join(",")} dropped=${dropped.join(",")}`,
      );
      connectorList.length = COMMON_TRANSFER_CONNECTORS_PER_CARD;
    }

    const primaryConnector = connectorList[0];
    const requestMs = new Date(requestTimeIso).getTime();

    // Build the synthetic card. Legs: walk(origin→firstLeg-board) +
    // bus(firstLine, board→transfer_stop) + walk(transfer_stop→
    // primaryConnector.transfer_stop, 0m if same) + bus(connector,
    // transfer_stop→connector_end) + walk(connector_end→dest).
    const firstLeg = cand.exemplar.firstLineLeg;
    const originWalk = cand.exemplar.full.legs[0];
    if (!originWalk || originWalk.mode.toUpperCase() !== "WALK") continue;

    const firstLegRideStartIso = originWalk.end_time;
    const firstLegArrIso = hmsToIsoUtc(winner.seq.arrival_time, date);
    const transferWaitEndIso = hmsToIsoUtc(primaryConnector.conn_dep_hms, date);
    const connectorArrIso = hmsToIsoUtc(primaryConnector.conn_arr_hms, date);
    const endWalkSec = Math.max(
      60,
      Math.ceil((primaryConnector.conn_end_walk_m * WALK_CIRCUITY) / 1.2),
    );
    const destArrIso = new Date(
      new Date(connectorArrIso).getTime() + endWalkSec * 1000,
    ).toISOString();
    if (new Date(originWalk.start_time).getTime() < requestMs - 60_000) {
      continue;
    }
    if (
      new Date(firstLegArrIso).getTime() > new Date(transferWaitEndIso).getTime()
    ) {
      // Should not happen given our filter, but guard.
      continue;
    }

    const legs: ShapedItinerary["legs"] = [
      // Reuse exemplar's origin walk verbatim — start coordinate, walk
      // duration, distance all already correct.
      { ...originWalk },
      {
        ...firstLeg,
        to: {
          name: winner.seq.stop_name,
          lat: winner.seq.stop_lat,
          lon: winner.seq.stop_lon,
          stop_id: winner.seq.stop_id,
        },
        end_time: firstLegArrIso,
        duration_seconds:
          (new Date(firstLegArrIso).getTime() -
            new Date(firstLegRideStartIso).getTime()) /
          1000,
        // trip_id stays the same as the exemplar — we're modifying
        // where to alight, not which physical trip the rider boards.
        trip_id: firstLeg.trip_id,
        // Drop the exemplar's alts list. They were computed for the
        // exemplar's original (from, to) pair; since we changed `to`
        // to the synth's chosen transfer stop, those alts are stale.
        // The handler's enrichment step then fills in alts for the
        // new (from, transfer_stop) pair.
        alternate_lines: undefined,
      },
      {
        mode: "WALK",
        from: {
          name: winner.seq.stop_name,
          lat: winner.seq.stop_lat,
          lon: winner.seq.stop_lon,
          stop_id: winner.seq.stop_id,
        },
        to: {
          name: winner.seq.stop_name,
          lat: winner.seq.stop_lat,
          lon: winner.seq.stop_lon,
          stop_id: winner.seq.stop_id,
        },
        start_time: firstLegArrIso,
        end_time: transferWaitEndIso,
        duration_seconds:
          (new Date(transferWaitEndIso).getTime() -
            new Date(firstLegArrIso).getTime()) /
          1000,
        distance_m: 0,
      },
      {
        mode: "BUS",
        from: {
          name: winner.seq.stop_name,
          lat: winner.seq.stop_lat,
          lon: winner.seq.stop_lon,
          stop_id: winner.seq.stop_id,
        },
        to: {
          name: primaryConnector.conn_end_stop_name,
          lat: primaryConnector.conn_end_stop_lat,
          lon: primaryConnector.conn_end_stop_lon,
          stop_id: primaryConnector.conn_end_stop,
        },
        start_time: transferWaitEndIso,
        end_time: connectorArrIso,
        duration_seconds:
          (new Date(connectorArrIso).getTime() -
            new Date(transferWaitEndIso).getTime()) /
          1000,
        route_short_name: primaryConnector.conn_line,
        route_long_name: primaryConnector.conn_long_name ?? undefined,
        headsign: primaryConnector.conn_headsign ?? undefined,
        trip_id: primaryConnector.trip_id,
        // Surface the full connector union as alternates so the mobile
        // /-separated display reads "47 → 89/176/271".
        alternate_lines: connectorList.map((c) => c.conn_line),
      },
      {
        mode: "WALK",
        from: {
          name: primaryConnector.conn_end_stop_name,
          lat: primaryConnector.conn_end_stop_lat,
          lon: primaryConnector.conn_end_stop_lon,
          stop_id: primaryConnector.conn_end_stop,
        },
        to: { name: "END", lat: toLat, lon: toLon },
        start_time: connectorArrIso,
        end_time: destArrIso,
        duration_seconds: endWalkSec,
        distance_m: primaryConnector.conn_end_walk_m,
      },
    ];

    const startTime = legs[0].start_time;
    const endTime = legs[legs.length - 1].end_time;
    const durationSec =
      (new Date(endTime).getTime() - new Date(startTime).getTime()) / 1000;

    synthetic.push({
      duration_seconds: durationSec,
      start_time: startTime,
      end_time: endTime,
      transfers: 1,
      legs,
    });
    // Component-replacement was previously done here via
    // commonTransferReplacedKeys (3-min tolerance, second-line ∈
    // connector union). That logic is now subsumed by the global
    // strictDominanceFilter applied after all sources are merged —
    // one filter, one rule.
  }

  return { synthetic };
}

app.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = planRequest.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
  }
  const { from, to, time, arriveBy } = parsed.data;
  // Read pipeline early — affects MOTIS call parameters (v2 fetches
  // deeper transfers with retry-on-empty; v1 stays at maxTransfers=2
  // because v1's synthesizers had latent construction bugs that only
  // surfaced when MOTIS started returning 3-transfer itineraries).
  const pipeline = c.req.query("pipeline") === "v2" ? "v2" : "v1";

  // Multi-query enumeration: fire the standard maxTransfers=2 query
  // AND a parallel maxTransfers=0 query, then merge. Per the research,
  // RAPTOR's (arrival, transfers, dep_time) Pareto preserves direct
  // itineraries IN PRINCIPLE, but MOTIS V1's filter-chain equivalent
  // can drop them when a faster transfer combo exists for the same
  // shape. Production OTP2 fixes this with Entur's GroupByAllSameStations
  // / OtherThanSameLegsMaxGeneralizedCostFilter (PR #3638) — MOTIS V1
  // doesn't have those, so the canonical workaround is to just ASK MOTIS
  // for the direct option separately and merge.
  let result: { itineraries?: MotisItinerary[] };
  try {
    // Phase 7 retry pattern: v2 starts at maxTransfers=3 with
    // retryOnEmpty=true (motisPlan retries with maxTransfers=5 if the
    // initial call returns 0). v1 stays at maxTransfers=2 (default
    // inside motis.ts) — see retryOnEmpty comment in motis.ts for the
    // synth-bug rationale. The maxTransfers=0 parallel call is
    // unchanged on both pipelines (canonical Pareto-direct workaround).
    const [standard, direct] = await Promise.all([
      motisPlan({
        fromLat: from.lat,
        fromLon: from.lon,
        toLat: to.lat,
        toLon: to.lon,
        time: time ?? new Date().toISOString(),
        arriveBy,
        ...(pipeline === "v2"
          ? { maxTransfers: 3, retryOnEmpty: true }
          : {}),
      }) as Promise<{ itineraries?: MotisItinerary[] }>,
      motisPlan({
        fromLat: from.lat,
        fromLon: from.lon,
        toLat: to.lat,
        toLon: to.lon,
        time: time ?? new Date().toISOString(),
        arriveBy,
        maxTransfers: 0,
      }).catch((err) => {
        // Direct enumeration is a best-effort augment; if it fails we
        // still want the standard search to ship.
        console.error("[plan] direct-only enumeration failed:", err);
        return { itineraries: [] } as { itineraries?: MotisItinerary[] };
      }) as Promise<{ itineraries?: MotisItinerary[] }>,
    ]);
    // Merge + dedupe by start_time + first transit leg's trip_id.
    // MOTIS rarely overlaps the two query results meaningfully; this
    // is just a guard against double-rendering identical journeys.
    const merged = [
      ...(standard.itineraries ?? []),
      ...(direct.itineraries ?? []),
    ];
    const seen = new Set<string>();
    const deduped: MotisItinerary[] = [];
    for (const it of merged) {
      const firstTransit = it.legs.find((l) => l.mode.toUpperCase() !== "WALK");
      const key = `${it.startTime}|${firstTransit?.routeShortName ?? ""}|${
        firstTransit?.from?.stopId ?? ""
      }`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(it);
    }
    result = { itineraries: deduped };
  } catch (err) {
    return c.json(
      {
        error: "routing_failed",
        message: err instanceof Error ? err.message : "unknown",
      },
      502,
    );
  }

  // First pass: shape the legs and collect the unique (from, to) stop
  // pairs of every transit leg so we can fetch their alternate lines in
  // a single batched query.
  const shapedItineraries = (result.itineraries ?? []).map((it) => ({
    duration_seconds: it.duration,
    start_time: it.startTime,
    end_time: it.endTime,
    transfers: it.transfers,
    legs: it.legs.map((leg) => ({
      mode: leg.mode,
      from: {
        name: leg.from.name,
        lat: leg.from.lat,
        lon: leg.from.lon,
        stop_id: leg.from.stopId ? extractStopId(leg.from.stopId) : undefined,
      },
      to: {
        name: leg.to.name,
        lat: leg.to.lat,
        lon: leg.to.lon,
        stop_id: leg.to.stopId ? extractStopId(leg.to.stopId) : undefined,
      },
      start_time: leg.startTime,
      end_time: leg.endTime,
      duration_seconds: leg.duration,
      distance_m: leg.distance,
      route_short_name: leg.routeShortName,
      route_long_name: leg.routeLongName,
      headsign: leg.headsign,
      trip_id: normalizeMotisTripId(leg.tripId),
      alternate_lines: undefined as string[] | undefined,
      // Realtime passthrough (only on transit legs MOTIS marked). Carry
      // scheduled times so the client can render the delay.
      realtime:
        leg.mode.toUpperCase() !== "WALK" && leg.realTime === true
          ? true
          : undefined,
      scheduled_start_time:
        leg.realTime === true ? leg.scheduledStartTime : undefined,
      scheduled_end_time:
        leg.realTime === true ? leg.scheduledEndTime : undefined,
    })),
  }));

  const pairKeys = new Set<string>();
  const pairs: Array<{ fromId: string; toId: string }> = [];
  for (const it of shapedItineraries) {
    for (const leg of it.legs) {
      if (leg.mode.toUpperCase() === "WALK") continue;
      if (!leg.from.stop_id || !leg.to.stop_id) continue;
      const key = `${leg.from.stop_id}|${leg.to.stop_id}`;
      if (pairKeys.has(key)) continue;
      pairKeys.add(key);
      pairs.push({ fromId: leg.from.stop_id, toId: leg.to.stop_id });
    }
  }

  // Best-effort enrichment — if the SQL fails for any reason (DB blip,
  // long query) we still want to ship MOTIS's results. Just log.
  let alternateMap = new Map<string, string[]>();
  try {
    alternateMap = await fetchAlternateLines(
      pairs,
      dateInJerusalem(time ?? new Date().toISOString()),
    );
  } catch (err) {
    console.error("[plan] alternate-lines lookup failed:", err);
  }

  const enrichedItineraries: ShapedItinerary[] = shapedItineraries.map(
    (it) => ({
      ...it,
      legs: it.legs.map((leg) => {
        if (leg.mode.toUpperCase() === "WALK") return leg;
        if (!leg.from.stop_id || !leg.to.stop_id) return leg;
        const alts = alternateMap.get(
          `${leg.from.stop_id}|${leg.to.stop_id}`,
        );
        return alts && alts.length > 0
          ? { ...leg, alternate_lines: alts }
          : leg;
      }),
    }),
  );

  // Synthesize earlier-departing itineraries for shapes MOTIS Pareto-
  // pruned. Builds one extra itinerary per first-leg pair; the client
  // aggregator collapses them with their MOTIS-returned counterparts.
  // Per-pair threshold = requested_time + walk_to_stop, so we never
  // suggest a bus the user couldn't physically reach in time.
  const requestedTimeIso = time ?? new Date().toISOString();
  const requestedDate = dateInJerusalem(requestedTimeIso);
  const requestedMs = new Date(requestedTimeIso).getTime();
  const firstLegPairs: Array<{
    fromId: string;
    toId: string;
    afterHms: string;
  }> = [];
  const seenPair = new Set<string>();
  for (const it of enrichedItineraries) {
    const idx = it.legs.findIndex(
      (l) => l.mode.toUpperCase() !== "WALK",
    );
    if (idx === -1) continue;
    const fl = it.legs[idx];
    if (!fl.from.stop_id || !fl.to.stop_id) continue;
    const key = `${fl.from.stop_id}|${fl.to.stop_id}`;
    if (seenPair.has(key)) continue;
    seenPair.add(key);
    // Sum durations of pre-transit walk legs to get the access time
    // budget the user needs from origin to this boarding stop.
    let walkSec = 0;
    for (let i = 0; i < idx; i++) {
      if (it.legs[i].mode.toUpperCase() === "WALK") {
        walkSec += it.legs[i].duration_seconds;
      }
    }
    // Add a 60s buffer on top of the raw walk time. A 7-min walk to the
    // stop with a bus departing 13 seconds after that walk's nominal end
    // is practically impossible to make — the user has no margin for
    // signal phases or pace variation. Pad the threshold so we only
    // surface buses that are catchable with realistic walking.
    const earliestArrivalMs =
      requestedMs + walkSec * 1000 + 60 * 1000;
    const afterHms = timeInJerusalem(
      new Date(earliestArrivalMs).toISOString(),
    );
    firstLegPairs.push({
      fromId: fl.from.stop_id,
      toId: fl.to.stop_id,
      afterHms,
    });
  }

  let synthetic: ShapedItinerary[] = [];
  try {
    const earliestMap = await fetchEarliestPerPair(
      firstLegPairs,
      requestedDate,
    );
    // Re-run alternate-lines enrichment for the synthetic legs (same
    // data we already have in alternateMap; reuse).
    const tagged = await synthesizeEarlierItineraries(
      enrichedItineraries,
      earliestMap,
      requestedDate,
    );
    synthetic = tagged.map((it) => ({
      ...it,
      legs: it.legs.map((leg) => {
        if (leg.mode.toUpperCase() === "WALK") return leg;
        if (!leg.from.stop_id || !leg.to.stop_id) return leg;
        const alts = alternateMap.get(
          `${leg.from.stop_id}|${leg.to.stop_id}`,
        );
        return alts && alts.length > 0
          ? { ...leg, alternate_lines: alts }
          : leg;
      }),
    }));
  } catch (err) {
    console.error("[plan] earliest-trip synthesis failed:", err);
  }

  // Bus→train synthesis: explicitly build itineraries for every bus
  // line that reaches both near origin and near a rail platform that
  // MOTIS already chose. Force-surfaces the user's local lines (e.g.
  // 55, 61) that MOTIS Pareto-prunes when a slightly faster bus is
  // available, since users routinely prefer "their" bus over a
  // marginally faster one. See synthesizeAlternateBusToTrain.
  let alternateBusToTrain: ShapedItinerary[] = [];
  try {
    alternateBusToTrain = await synthesizeAlternateBusToTrain(
      [...enrichedItineraries, ...synthetic],
      from.lat,
      from.lon,
      requestedTimeIso,
      requestedDate,
    );
    // Apply alternate-lines enrichment to synthesised itineraries too —
    // they'll use the same alternates map we already computed.
    alternateBusToTrain = alternateBusToTrain.map((it) => ({
      ...it,
      legs: it.legs.map((leg) => {
        if (leg.mode.toUpperCase() === "WALK") return leg;
        if (!leg.from.stop_id || !leg.to.stop_id) return leg;
        const alts = alternateMap.get(
          `${leg.from.stop_id}|${leg.to.stop_id}`,
        );
        return alts && alts.length > 0
          ? { ...leg, alternate_lines: alts }
          : leg;
      }),
    }));
  } catch (err) {
    console.error("[plan] alt bus→train synthesis failed:", err);
  }

  // Common-transfer-point synthesis: for any first-leg line where
  // MOTIS emitted ≥2 distinct second-line variants, find a downstream
  // hub on the first-leg trip where those connectors converge, and
  // emit one card "first → connector_alternates at hub". Fills the
  // gap MOTIS V1's Pareto front leaves: it picks one
  // (arrival, transfers) winner per cell, so siblings that share an
  // upstream hub never surface as a single transfer-flexible card.
  let commonTransferSynth: ShapedItinerary[] = [];
  try {
    const result = await synthesizeCommonTransferPoint(
      // Feed all bus→bus shapes into the candidate pool — including
      // synthesizeEarlierItineraries' output, which adds (47, X)
      // variants at additional dep-times that MOTIS itself didn't
      // surface. The replacement pass below then filters across all
      // three sources, not just MOTIS-direct.
      [...enrichedItineraries, ...synthetic, ...alternateBusToTrain],
      to.lat,
      to.lon,
      requestedTimeIso,
      requestedDate,
    );
    commonTransferSynth = result.synthetic.map((it) => ({
      ...it,
      legs: it.legs.map((leg) => {
        if (leg.mode.toUpperCase() === "WALK") return leg;
        if (!leg.from.stop_id || !leg.to.stop_id) return leg;
        // Don't overwrite the connector leg's alternates — synthesizer
        // already populated them with the connector union. Only apply
        // alternate-line enrichment to the first leg, where the synth
        // intentionally cleared alternate_lines so we can re-fetch
        // them for the new (from, transfer_stop) pair.
        if (leg.alternate_lines && leg.alternate_lines.length > 0) return leg;
        let alts =
          alternateMap.get(`${leg.from.stop_id}|${leg.to.stop_id}`) ?? [];
        if (alts.length === 0) return leg;
        if (alts.length > COMMON_TRANSFER_FIRST_LEG_UNION_CAP) {
          // Sort numeric-first then lexical (matches the mobile
          // sortLines behaviour) and truncate. Always keep the leg's
          // primary if it appears in alts.
          const sorted = [...alts].sort((a, b) => {
            const na = Number(a);
            const nb = Number(b);
            const aNum = !Number.isNaN(na);
            const bNum = !Number.isNaN(nb);
            if (aNum && bNum) return na - nb;
            if (aNum) return -1;
            if (bNum) return 1;
            return a.localeCompare(b);
          });
          const primary = leg.route_short_name;
          const kept: string[] = [];
          if (primary && sorted.includes(primary)) kept.push(primary);
          for (const l of sorted) {
            if (kept.length >= COMMON_TRANSFER_FIRST_LEG_UNION_CAP) break;
            if (l !== primary) kept.push(l);
          }
          const dropped = sorted.filter((l) => !kept.includes(l));
          console.warn(
            `[plan] common-transfer first-leg alts (${leg.from.stop_id}→${leg.to.stop_id}, primary=${primary}) ${alts.length} lines, capped to ${COMMON_TRANSFER_FIRST_LEG_UNION_CAP}. kept=${kept.join(",")} dropped=${dropped.join(",")}`,
          );
          alts = kept;
        }
        return { ...leg, alternate_lines: alts };
      }),
    }));
  } catch (err) {
    console.error("[plan] common-transfer synthesis failed:", err);
  }

  // Strict-dominance pass across ALL sources (MOTIS-direct, the
  // earlier-trip synth, the bus→train synth, and the common-transfer
  // synth). Drops Y when there's an X with the same first-leg trip_id,
  // a connector_set that's a superset of Y's, and weakly-better
  // arrival/transfers/walk. Replaces the per-synth replacement
  // bookkeeping that synthesizeCommonTransferPoint used to do — one
  // global filter, one rule, no ambiguity about which source's
  // outputs are subject to it.
  const allCandidates = [
    ...enrichedItineraries,
    ...synthetic,
    ...alternateBusToTrain,
    ...commonTransferSynth,
  ];

  // v2 pipeline branch — boarding-strategy aggregation. Feature-flagged
  // via `?pipeline=v2` query param (already read at handler entry to
  // gate the MOTIS retry pattern); default falls through to v1's
  // filter chain unchanged. v2 skips the filters entirely and runs
  // aggregation over the full synth pool.
  if (pipeline === "v2") {
    // Enrichment: clean names + parent_station + headway. v1 path
    // does the first two after filters (line ~2900); we duplicate
    // upstream so aggregation has parent_station available. Headway
    // is v2-only (DB lookup; v1 doesn't read it).
    const v2StopIds = new Set<string>();
    for (const it of allCandidates) {
      for (const leg of it.legs) {
        if (leg.from.stop_id) v2StopIds.add(leg.from.stop_id);
        if (leg.to.stop_id) v2StopIds.add(leg.to.stop_id);
      }
    }
    const [v2Names, v2Meta] = await Promise.all([
      fetchCleanStopNames([...v2StopIds]).catch(() => new Map<string, string>()),
      fetchStopMetadata([...v2StopIds]).catch(
        () => new Map<string, StopMetadata>(),
      ),
    ]);
    for (const it of allCandidates) {
      for (const leg of it.legs) {
        if (leg.from.stop_id) {
          const n = v2Names.get(leg.from.stop_id);
          if (n) leg.from.name = n;
          const m = v2Meta.get(leg.from.stop_id);
          if (m) {
            leg.from.parent_station = m.parent_station;
            if (m.stop_code) leg.from.stop_code = m.stop_code;
          }
        }
        if (leg.to.stop_id) {
          const n = v2Names.get(leg.to.stop_id);
          if (n) leg.to.name = n;
          const m = v2Meta.get(leg.to.stop_id);
          if (m) {
            leg.to.parent_station = m.parent_station;
            if (m.stop_code) leg.to.stop_code = m.stop_code;
          }
        }
        // v2 uses transit_slots[].lines as the line-union source of
        // truth (Phase 3 aggregation, keyed on the full transit-
        // endpoint sequence). leg.alternate_lines was populated by
        // v1's fetchAlternateLines for synthesizer line-discovery —
        // it's stop-pair-keyed (from_stop, to_stop) and can include
        // lines that route through different intermediate parents
        // than the representative's actual path. Surfacing it in v2
        // trip detail led to the rider seeing 24/25/125/126 in the
        // ALSO picker for a card that's actually 25/125 only — a
        // tap on 24 would land at a different destination. Strip it
        // here so v2 consumers can only read the card's slot lines.
        if (leg.alternate_lines) {
          leg.alternate_lines = undefined;
        }
      }
    }
    const enrichmentStats = await enrichLegsWithHeadway(allCandidates);

    // queryTime threads through aggregator + enrichment so both
    // surfaces apply the same temporal-relevance principle: a line
    // surfaces in slot.lines only if some contributing trip departs
    // the boarding parent within [queryTime, queryTime + 60min].
    // Closes the date-agnostic-group-key bug where MOTIS spans
    // multiple service days and aggregator merges itineraries from
    // different days into one card.
    const _queryTimeIso = time ?? new Date().toISOString();
    const _queryTimeDate = new Date(_queryTimeIso);
    const aggregateResult = aggregateItineraries(
      allCandidates as EnrichedItinerary[],
      {
        destination: { lat: to.lat, lon: to.lon },
        queryTime: _queryTimeDate,
        windowMinutes: 60,
      },
    );

    const diag = aggregateResult.diagnostics;
    console.log(
      `[plan v2] input=${diag.input_itineraries_count} walk_only=${diag.walk_only_card_count} transit_groups=${diag.transit_groups_count} after_grouping=${diag.cards_after_grouping} merged=${diag.merged_in_collapse} after_collapse=${diag.cards_after_collapse} emitted=${diag.cards_emitted}`,
    );
    if (diag.slot_caps_hit.length > 0) {
      for (const s of diag.slot_caps_hit) {
        console.log(
          `[plan v2] slot cap hit: group=${s.group_key} slot=${s.slot_idx} +${s.truncated_count} more`,
        );
      }
    }
    for (const v of diag.proximity_violations) {
      console.error(
        `[plan v2 ASSERTION VIOLATION] card #${v.card_idx} (group=${v.group_key}) last leg ends at (${v.last_leg_to_lat},${v.last_leg_to_lon}), ${v.distance_m}m from destination — Phase 5 Tier 3 will dismiss`,
      );
    }

    // Phase 4: experience-cost scoring + sort. Cards return in score
    // order (best first).
    const nowDate = new Date(time ?? new Date().toISOString());
    const scored = scoreAndSort(
      aggregateResult.cards,
      allCandidates as EnrichedItinerary[],
      { now: nowDate },
    );

    // Phase 5: tier classification. Tier 3 dismissed (proximity
    // violations + depart-cutoff). Tier 2 cards held in reserve;
    // surfaced only as fallback when Tier 1 is empty (the Eilat
    // case). Phase 6 will add the missed-cycle buffer rule that
    // promotes 3+-transfer cards to Tier 1 when they save 2h+ over
    // alternatives.
    const proximityKeys = new Set(
      diag.proximity_violations.map((v) => v.group_key),
    );
    const tierResult = classifyTiers(
      scored,
      allCandidates as EnrichedItinerary[],
      {
        now: nowDate,
        proximity_violation_group_keys: proximityKeys,
      },
    );
    console.log(
      `[plan v2] tiers: t1=${tierResult.counts.tier_1} t2=${tierResult.counts.tier_2} t3=${tierResult.counts.tier_3} shipped=${tierResult.shipped.length}${tierResult.fallback_active ? " [FALLBACK]" : ""}${tierResult.two_xfer_demoted_count > 0 ? ` two_xfer_demoted=${tierResult.two_xfer_demoted_count}` : ""}`,
    );

    // Post-classify Postgres line enrichment. MOTIS Pareto-prunes
    // slower-headway feeders during routing (correct for routing,
    // wrong for the rider's line surface — see plan/enrich.ts header).
    // Re-query the corridor per slot and merge missing routes into
    // slot.lines so cards reflect every viable boarding option, not
    // just the ones MOTIS happened to return.
    //
    // Run AFTER tier classification (on tierResult.shipped) instead
    // of before scoring: enriching all 30+ aggregated cards costs
    // ~750ms in queries; restricting to the ~10 shipped cards keeps
    // the pass under the 100ms budget. Trade-off: scores were
    // computed against pre-enrichment effective_headway, so the
    // missed-cycle buffer pass below sees the slightly improved
    // headway but the score's risk_premium dimension does not. In
    // practice the headway delta from adding low-frequency lines is
    // small enough not to reorder cards across the dominance
    // boundary.
    const serviceDate = computeServiceDateInIdt(_queryTimeIso);
    const enrichmentResult = await enrichCardsFromPostgres(
      tierResult.shipped,
      serviceDate,
      _queryTimeDate,
      sql,
    );
    if (enrichmentResult.lines_added > 0) {
      console.log(
        `[plan v2] enrichment added ${enrichmentResult.lines_added} line(s) across slots ` +
          `(${enrichmentResult.queries_executed} queries, ${enrichmentResult.cache_hits} cache hits, ${enrichmentResult.query_time_ms}ms total)`,
      );
    }

    // Phase 6: missed-cycle buffer ranking. Ranking heuristic only —
    // adds a per-card penalty to scores when a transfer's time
    // savings don't survive its connector's headway. Re-sorts the
    // shipped set by adjusted score. No tier changes.
    const bufferedCards = applyMissedCycleBuffer(
      tierResult.shipped,
      allCandidates as EnrichedItinerary[],
    );
    const bufferAdjusted = bufferedCards.filter(
      (c) => c.buffer_adjustment > 0,
    ).length;
    if (bufferAdjusted > 0) {
      console.log(
        `[plan v2] buffer adjusted ${bufferAdjusted}/${bufferedCards.length} card(s)`,
      );
    }

    // Phase 6.5: strict dominance pass. Drops cards that are pure
    // subsets of another card on every dimension (same boarding +
    // alighting + mode_pattern, B's arrival ≤ A's, B's lines ⊇ A's,
    // with at least one strict advantage). Catches the
    // "347→25 next to 347→24/25/126+1 at identical 12:09→12:57"
    // class that buffer ranking can't reach because there's no time
    // savings to weigh.
    const dominanceResult = applyStrictDominance(
      bufferedCards,
      allCandidates as EnrichedItinerary[],
    );
    const finalCards = dominanceResult.kept;

    // Sentinel: count LineInfos that lack agency_id (empty-string
    // sentinel set by buildLineUnion when a contributing leg's
    // route_id couldn't be resolved against the trips table). Healthy
    // state == 0; > 0 mirrors the degraded_routing case where MOTIS
    // and Postgres disagree on trip_ids.
    //
    // Parallel sentinel for headsign — drives trip-detail destination
    // text. Headsign is diagnostic-soft (null is acceptable when
    // MOTIS doesn't surface one and enrichment didn't fire), so the
    // counter is informational rather than a sync-skew indicator.
    let lineInfoMissingAgencyIdCount = 0;
    let lineInfoMissingHeadsignCount = 0;
    for (const card of finalCards) {
      for (const slot of card.transit_slots) {
        for (const line of slot.lines) {
          if (!line.agency_id) lineInfoMissingAgencyIdCount += 1;
          if (line.headsign == null) lineInfoMissingHeadsignCount += 1;
        }
      }
    }
    if (lineInfoMissingAgencyIdCount > 0) {
      console.warn(
        `[plan v2] line_info_missing_agency_id_count=${lineInfoMissingAgencyIdCount} — ` +
          `MOTIS↔Postgres trip_id sync skew likely`,
      );
    }

    if (dominanceResult.diagnostics.dropped_count > 0) {
      console.log(
        `[plan v2] strict-dominance dropped ${dominanceResult.diagnostics.dropped_count} card(s)`,
      );
      for (const drop of dominanceResult.diagnostics.drops) {
        console.log(
          `[plan v2]   ${drop.dropped_group_key} ← ${drop.dominator_group_key} (${drop.reasons.join(",")}, +${drop.extra_lines_count} lines, Δarr=${drop.arrival_delta_seconds}s)`,
        );
      }
    }

    // realtime flag: true if any shipped card's representative itinerary
    // has a leg MOTIS marked realtime. Per-leg realtime + scheduled_*
    // ride on the legs in `itineraries` for the client to render.
    const anyRealtime = finalCards.some((card) => {
      const rep = allCandidates[card.representative_idx];
      return rep?.legs?.some((l) => (l as { realtime?: boolean }).realtime);
    });

    return c.json({
      realtime: anyRealtime,
      pipeline: "v2",
      // True when the MOTIS routing index disagrees with the
      // Postgres trips table (most often: a Postgres refresh ran
      // without the chained MOTIS refresh). In that state risk
      // premium silently degrades to 0 because headway lookups can't
      // resolve route_id. Clients can use this flag to surface a
      // "results may be off" indicator.
      degraded_routing: enrichmentStats.degraded,
      count: finalCards.length,
      cards: finalCards,
      // Source itineraries for trip-detail lookup by index. variants[].itinerary_idx
      // and representative_idx point into this array.
      itineraries: allCandidates,
      diagnostics: {
        ...diag,
        tier_counts: tierResult.counts,
        fallback_active: tierResult.fallback_active,
        two_xfer_demoted_count: tierResult.two_xfer_demoted_count,
        buffer_adjusted_count: bufferAdjusted,
        dominance_dropped_count: dominanceResult.diagnostics.dropped_count,
        dominance_drops: dominanceResult.diagnostics.drops,
        // Subset of dominance_dropped_count for the redundant-transfer
        // rule (transfer cards whose last leg shape mirrors a direct
        // alternative without earning ≥5 min walking or ≥3 min arrival).
        // Tracked separately for threshold tuning without losing the
        // strict-dominance rule's signal.
        dominance_redundant_transfer_dropped_count:
          dominanceResult.diagnostics.redundant_transfer_dropped_count,
        // Walking-tiebreak: drops higher-walking card when boarding /
        // alighting parents, line set, and arrival are all equal.
        // Surfaces the V3 rule's signal at line-level granularity.
        dominance_walking_tiebreak_dropped_count:
          dominanceResult.diagnostics.walking_tiebreak_dropped_count,
        enrichment_sync: enrichmentStats,
        // Postgres line enrichment (post-aggregate). See plan/enrich.ts
        // header for principle (MOTIS = Pareto-routing, aggregator =
        // rider-facing surface). Counts are for telemetry; UI ignores.
        enrichment_lines_added_count: enrichmentResult.lines_added,
        enrichment_queries_executed_count: enrichmentResult.queries_executed,
        enrichment_query_time_ms: enrichmentResult.query_time_ms,
        enrichment_cache_hits: enrichmentResult.cache_hits,
        enrichment_lines_excluded_by_time_window_count:
          enrichmentResult.lines_excluded_by_time_window,
        // Aggregator-layer time-window filter (closes the date-agnostic
        // group-key bug — MOTIS-original lines from different service
        // days were getting co-aggregated into one card). See
        // aggregate.ts AggregateOptions.queryTime.
        aggregate_variants_excluded_by_time_window_count:
          diag.variants_excluded_by_time_window,
        aggregate_cards_dropped_no_in_window_variants_count:
          diag.cards_dropped_no_in_window_variants,
        // LineInfo agency_id population sentinel (Phase 2 of operator-
        // color system). Healthy state == 0. > 0 indicates one or more
        // route_ids returned by MOTIS aren't in the routes table —
        // same class as the degraded_routing flag, surfaced separately
        // for tighter line-level granularity.
        line_info_missing_agency_id_count: lineInfoMissingAgencyIdCount,
        // Headsign sentinel — informational. null is acceptable when
        // MOTIS didn't surface one for the leg AND enrichment didn't
        // fire for the line; non-zero counts are common, not an
        // alarm. Mobile falls back to the leg's primary destination
        // text when a per-line headsign is null.
        line_info_missing_headsign_count: lineInfoMissingHeadsignCount,
      },
      // Full classification for debugging — every card with its
      // tier and reason. Useful when "why didn't card X show?" comes
      // up. UI can ignore.
      all_classified: tierResult.all_classified,
    });
  }

  const { kept: afterDominance, drops: dominanceDrops } =
    strictDominanceFilter(allCandidates);
  if (dominanceDrops.length > 0) {
    console.log(
      `[plan] strictDominance dropped ${dominanceDrops.length} card(s)`,
    );
    for (const d of dominanceDrops) {
      const dy = firstTransitLeg(d.dropped);
      const dx = firstTransitLeg(d.dominator);
      console.log(
        `[plan]   drop ${dy?.route_short_name ?? "?"}@${d.dropped.start_time} (end ${d.dropped.end_time}) ← dom by ${dx?.route_short_name ?? "?"}@${d.dominator.start_time} (end ${d.dominator.end_time})`,
      );
    }
  }

  // TransitWorseThanWalkFilter — port of OTP2's
  // removeTransitWithHigherCostThanBestOnStreetOnly. Drops transit
  // cards whose duration exceeds 1.30 × baseline_walk + 60s. Walk
  // baseline is computed from haversine since MOTIS doesn't return
  // walk-only itineraries.
  const { kept: afterWalk, drops: walkDrops } = transitWorseThanWalkFilter(
    afterDominance,
    from.lat,
    from.lon,
    to.lat,
    to.lon,
  );
  if (walkDrops.length > 0) {
    const w = walkDrops[0];
    console.log(
      `[plan] transitWorseThanWalk dropped ${walkDrops.length} card(s) (walk baseline=${w.walkBaselineSec.toFixed(0)}s, limit=${w.limitSec.toFixed(0)}s)`,
    );
    for (const d of walkDrops) {
      const dy = firstTransitLeg(d.dropped);
      console.log(
        `[plan]   drop ${dy?.route_short_name ?? "?"}@${d.dropped.start_time} (dur ${d.dropped.duration_seconds}s)`,
      );
    }
  }

  // DirectVsTransferFilter — drop transfer-using cards that don't
  // save meaningful time over the best 0-transfer option. No-op
  // when no direct card exists.
  const { kept: itineraries, drops: directDrops } =
    directVsTransferFilter(afterWalk);
  if (directDrops.length > 0) {
    const d0 = directDrops[0];
    console.log(
      `[plan] directVsTransfer dropped ${directDrops.length} card(s) (direct=${d0.direct.duration_seconds}s, required savings=${d0.requiredSavingsSec.toFixed(0)}s)`,
    );
    for (const d of directDrops) {
      const dy = firstTransitLeg(d.dropped);
      console.log(
        `[plan]   drop ${dy?.route_short_name ?? "?"}@${d.dropped.start_time} (dur ${d.dropped.duration_seconds}s, savings=${d.actualSavingsSec.toFixed(0)}s)`,
      );
    }
  }

  // Clean-name override — replace MOTIS's polluted display names with
  // the original DB stop_name for every leg endpoint that has a
  // resolved stop_id. See fetchCleanStopNames for why this is needed.
  const allStopIds = new Set<string>();
  for (const it of itineraries) {
    for (const leg of it.legs) {
      if (leg.from.stop_id) allStopIds.add(leg.from.stop_id);
      if (leg.to.stop_id) allStopIds.add(leg.to.stop_id);
    }
  }
  let cleanNames = new Map<string, string>();
  try {
    cleanNames = await fetchCleanStopNames(Array.from(allStopIds));
  } catch (err) {
    console.error("[plan] clean-name lookup failed:", err);
  }
  if (cleanNames.size > 0) {
    for (const it of itineraries) {
      for (const leg of it.legs) {
        if (leg.from.stop_id) {
          const n = cleanNames.get(leg.from.stop_id);
          if (n) leg.from.name = n;
        }
        if (leg.to.stop_id) {
          const n = cleanNames.get(leg.to.stop_id);
          if (n) leg.to.name = n;
        }
      }
    }
  }

  // Stop-metadata backfill — for every leg endpoint that has a stop_id,
  // resolve COALESCE(parent_station, stop_id) (so consumers can group
  // legs by parent without null-handling) and stop_code (rider-visible
  // station-number from the bus-stop sign). Best-effort like
  // clean-names; a DB blip leaves both undefined and downstream code
  // is expected to fall back gracefully. Reuses allStopIds collected
  // above for clean-names — same set.
  let metaMap = new Map<string, StopMetadata>();
  try {
    metaMap = await fetchStopMetadata(Array.from(allStopIds));
  } catch (err) {
    console.error("[plan] stop-metadata lookup failed:", err);
  }
  if (metaMap.size > 0) {
    for (const it of itineraries) {
      for (const leg of it.legs) {
        if (leg.from.stop_id) {
          const m = metaMap.get(leg.from.stop_id);
          if (m) {
            leg.from.parent_station = m.parent_station;
            if (m.stop_code) leg.from.stop_code = m.stop_code;
          }
        }
        if (leg.to.stop_id) {
          const m = metaMap.get(leg.to.stop_id);
          if (m) {
            leg.to.parent_station = m.parent_station;
            if (m.stop_code) leg.to.stop_code = m.stop_code;
          }
        }
      }
    }
  }

  // Intermediate-stops enrichment — for every transit leg, look up the
  // stops the trip passes through between board and alight. Keyed on
  // (from_stop, to_stop, route, dep_time) so synthesized legs (which
  // moved the dep_time vs MOTIS's pick) get the correct trip's pattern.
  // Best-effort like the other enrichments.
  const stopLookups: Array<{
    fromId: string;
    toId: string;
    line: string;
    depHms: string;
    targetSec: number;
  }> = [];
  const seenStopLookups = new Set<string>();
  for (const it of itineraries) {
    for (const leg of it.legs) {
      if (leg.mode.toUpperCase() === "WALK") continue;
      if (!leg.from.stop_id || !leg.to.stop_id || !leg.route_short_name) {
        continue;
      }
      const legDate = dateInJerusalem(leg.start_time);
      const depHms = timeInJerusalem(leg.start_time);
      // Express the leg's dep as seconds since midnight of the
      // requested service day. Legs whose calendar date is the day
      // AFTER the requested date are "rolling tomorrow" (e.g. user
      // queries at 23:50, leg leaves at 00:30) and should match
      // today's-service trips encoded as HH≥24.
      let targetSec = hmsToSeconds(depHms);
      if (legDate > requestedDate) targetSec += 86400;
      const key = `${leg.from.stop_id}|${leg.to.stop_id}|${leg.route_short_name}|${depHms}`;
      if (seenStopLookups.has(key)) continue;
      seenStopLookups.add(key);
      stopLookups.push({
        fromId: leg.from.stop_id,
        toId: leg.to.stop_id,
        line: leg.route_short_name,
        depHms,
        targetSec,
      });
    }
  }

  let stopsMap = new Map<string, IntermediateStop[]>();
  try {
    stopsMap = await fetchIntermediateStops(stopLookups, requestedDate);
  } catch (err) {
    console.error("[plan] intermediate-stops lookup failed:", err);
  }

  const itinerariesWithStops: ShapedItinerary[] = itineraries.map((it) => ({
    ...it,
    legs: it.legs.map((leg) => {
      if (leg.mode.toUpperCase() === "WALK") return leg;
      if (!leg.from.stop_id || !leg.to.stop_id || !leg.route_short_name) {
        return leg;
      }
      const depHms = timeInJerusalem(leg.start_time);
      const stops = stopsMap.get(
        `${leg.from.stop_id}|${leg.to.stop_id}|${leg.route_short_name}|${depHms}`,
      );
      return stops && stops.length > 0
        ? { ...leg, intermediate_stops: stops }
        : leg;
    }),
  }));

  return c.json({
    realtime: false,
    count: itinerariesWithStops.length,
    itineraries: itinerariesWithStops,
  });
});

export default app;
