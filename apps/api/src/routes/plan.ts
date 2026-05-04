import { Hono } from "hono";
import { z } from "zod";
import { sql } from "../db";
import { motisPlan } from "../motis";
import { extractStopId } from "../motis-helpers";
import { coordSchema } from "../schemas";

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
};

// Convert an ISO timestamp to a calendar date in Asia/Jerusalem (the
// timezone of the GTFS feed). Used to pick the correct calendar.txt row.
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

type ShapedItinerary = {
  duration_seconds: number;
  start_time: string;
  end_time: string;
  transfers: number;
  legs: Array<{
    mode: string;
    from: { name: string; lat: number; lon: number; stop_id?: string };
    to: { name: string; lat: number; lon: number; stop_id?: string };
    start_time: string;
    end_time: string;
    duration_seconds: number;
    distance_m?: number;
    route_short_name?: string;
    route_long_name?: string;
    headsign?: string;
    alternate_lines?: string[];
    intermediate_stops?: IntermediateStop[];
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
    finalWalkLeg: ShapedItinerary["legs"][number] | null;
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
      const finalWalk =
        i + 1 < it.legs.length &&
        it.legs[i + 1].mode.toUpperCase() === "WALK"
          ? it.legs[i + 1]
          : null;
      corridors.set(key, {
        railBoardStopId: leg.from.stop_id,
        railBoardLat: leg.from.lat,
        railBoardLon: leg.from.lon,
        railBoardName: leg.from.name,
        railDestStopId: leg.to.stop_id,
        finalWalkLeg: finalWalk,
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
          },
        ];
        // Slide the final walk to anchor at the new train arrival.
        if (corridor.finalWalkLeg) {
          const fw = corridor.finalWalkLeg;
          const newStart = trainArrIso;
          const newEnd = new Date(
            new Date(newStart).getTime() + fw.duration_seconds * 1000,
          ).toISOString();
          legs.push({ ...fw, start_time: newStart, end_time: newEnd });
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

app.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = planRequest.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
  }
  const { from, to, time, arriveBy } = parsed.data;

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
    const [standard, direct] = await Promise.all([
      motisPlan({
        fromLat: from.lat,
        fromLon: from.lon,
        toLat: to.lat,
        toLon: to.lon,
        time: time ?? new Date().toISOString(),
        arriveBy,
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
      alternate_lines: undefined as string[] | undefined,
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

  const itineraries = [
    ...enrichedItineraries,
    ...synthetic,
    ...alternateBusToTrain,
  ];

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
