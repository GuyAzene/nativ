// Post-aggregate line enrichment from Postgres.
//
// OTP performs Pareto-routing — for any (boarding, alighting) pair it
// returns the best itineraries it found, pruning slower-headway feeders
// via RAPTOR's intra-trip dominance. That's correct for routing (return
// the best paths), but wrong for the rider-facing line surface
// (rider wants to see ALL lines that serve their corridor, not just the
// fastest one the engine picked at search time).
//
// The aggregator's `buildLineUnion` only sees what the engine chose to
// return. If route_id 9866 (line 126) runs every 20 min and serves the
// same corridor as route 25 (every 4-5 min), the engine will Pareto-prune
// 126 for any multi-leg journey because 25 catches the next-leg
// connection earlier. The 126 disappears from the output even though
// it's a perfectly valid rider option to wait 20 min for.
//
// This module fixes that gap. After aggregation builds slots from
// engine itineraries, we run a Postgres pass per slot:
//   For each (boarding_parent, alighting_parent) — find every route
//   that serves a stop under boarding_parent before a stop under
//   alighting_parent on the same trip, with active service on the
//   query date and ≥ minTrips trips on that date, then merge any
//   missing route_short_names into the slot's line union.
//
// The frequency floor (default 10 trips/day) excludes lines too rare
// to be a meaningful rider option — one bus per ~90 min during a 12h
// service window. Conservative; easier to lower than raise.
//
// Cache scope: REQUEST-level. A fresh Map<string, EnrichmentCandidate[]>
// per /plan call. Same (boarding, alighting, date) within one request
// hits cache; different requests get fresh queries so feed updates
// aren't masked by a stale long-lived cache.

import type { SQL } from "bun";
import type { AggregatedCard, LineInfo } from "./aggregate";
import { getHeadway, type DowBucket } from "../../headway";

// ─── Tunables ──────────────────────────────────────────────────────

// Default window (minutes after queryTime) within which a route's next
// boarding-stop departure must occur for the route to qualify for
// enrichment. Captures the rider's intuition: lines whose next
// departure is hours away on the query day are not actually a rider
// option right now — even if the calendar says they're "active today."
// 60 min covers the rider's expected pre-board buffer + a bit of
// schedule slop. Tunable per call site.
export const ENRICHMENT_WINDOW_MINUTES_DEFAULT = 60;

// Minimum trip count IN the time window (not all-day) for the route
// to qualify. The principle is "next departure within window" so
// ≥1 trip in window is the natural floor — a single qualifying trip
// makes the line a real boarding option for this rider. The all-day
// 10-trips-per-day floor from the original implementation no longer
// applies once the window filter is in place; it would over-exclude
// otherwise-legitimate qualifying lines whose next departure happens
// to be the only one in the next hour.
export const ENRICHMENT_MIN_TRIPS_DEFAULT = 1;

// ─── Types ─────────────────────────────────────────────────────────

export type EnrichmentCandidate = {
  route_id: string;
  route_short_name: string;
  direction_id: number;
  trip_count: number;
  // Earliest departure_time from the boarding_parent within the
  // query window for any trip on this route_id. Stored as the
  // GTFS time string ("HH:MM:SS", may exceed 24:00 for service-day
  // overflow). For diagnostics — confirms which trip qualified the
  // line for enrichment.
  next_departure_time: string;
  // Operator + GTFS route_type — drive operator-color rendering on
  // mobile. Phase 2 of the operator-color system.
  agency_id: string;
  route_type: number;
  // Representative trip_headsign for this route on a trip that
  // qualified for the in-window filter. Sourced from the
  // earliest-departing in-window trip, so it matches the rider's
  // expected destination at query time. null if the feed has no
  // headsign for the qualifying trip (rare).
  headsign: string | null;
  // The actual boarding POLE (stop_id) this route uses within the
  // boarding cluster, taken from the earliest in-window qualifying
  // trip. The cluster (parent_station) can span poles up to ~100m
  // apart with different street-corner names (e.g. אבן גבירול/פנקס
  // vs אבן גבירול/פרופ' שור, 83m). Callers use this to gate
  // enrichment to lines that board at (or within a tight radius of)
  // the card's representative boarding pole, so a rider isn't told
  // "24/48 from here" when 24 actually leaves a different corner.
  boarding_stop_id: string;
};

export type EnrichmentStats = {
  // Total LineInfos appended across every slot of every card.
  lines_added: number;
  // Number of distinct (boarding_parent, alighting_parent, date)
  // queries that hit Postgres (cache misses).
  queries_executed: number;
  // Total wall time spent inside findEnrichmentLines calls.
  query_time_ms: number;
  // Cache hits — for tuning (high hit rate = cache is paying off).
  cache_hits: number;
  // Number of routes returned by the SQL but excluded by the time-
  // window filter (i.e. would have qualified pre-filter but had no
  // trip in [queryTime, queryTime + windowMinutes]). Tracked at SQL
  // level by counting the difference between "active service" rows
  // and "active service AND in-window" rows.
  lines_excluded_by_time_window: number;
};

// ─── SQL helper ────────────────────────────────────────────────────

/**
 * Find all (route_id, direction_id) pairs whose trips serve a stop
 * under boardingParent before a stop under alightingParent on the same
 * trip, with active service on serviceDate AND at least one boarding
 * departure in [queryWindowStartSec, queryWindowEndSec].
 *
 * Service-date filter logic:
 *   - calendar.start_date ≤ serviceDate ≤ calendar.end_date
 *   - DOW field matches (sunday/monday/.../saturday = 1)
 * The MoT feed has no calendar_dates table; if one is added later, an
 * AND NOT EXISTS exception clause should be appended.
 *
 * Time-window filter: the boarding stop's departure_time (parsed as
 * an interval — GTFS allows >24h for service-day overflow) is
 * compared against the rider's query window in seconds-since-
 * service-date-midnight. Trips departing before the query time or
 * more than `windowMinutes` minutes after are excluded. The window
 * is over-the-day, so a query at 23:30 with a 60-min window
 * accepts departures up to 24:30 (i.e. service-day "24:30:00",
 * which is calendar-midnight + 30m next day). Conceptually the
 * boundary is "would the rider catch this if they showed up at
 * the boarding stop at queryTime?"
 *
 * Direction filter: implicit. The boarding stop_sequence < alighting
 * stop_sequence join condition ensures we only count trips going in
 * the rider's direction. If the same route_id has trips in both
 * directions both serving the parent pair (rare), they appear as
 * separate rows distinguished by direction_id.
 *
 * pickup_type / drop_off_type filter applied COALESCE-to-0 (per Phase
 * 3.1's pickup/drop-off rule) — drop-off-only stops at boarding and
 * pickup-only stops at alighting are excluded.
 *
 * Return value also includes the count of route_ids that DID have
 * active service but had no in-window trip (caller surfaces as
 * lines_excluded_by_time_window stat).
 *
 * @returns sorted by trip_count DESC then short_name (numeric-first).
 */
export async function findEnrichmentLines(
  client: SQL,
  boardingParent: string,
  alightingParent: string,
  serviceDate: string,
  queryWindowStartSec: number,
  queryWindowEndSec: number,
  minTrips: number = ENRICHMENT_MIN_TRIPS_DEFAULT,
): Promise<{
  candidates: EnrichmentCandidate[];
  excludedByTimeWindow: number;
}> {
  // The boarding subquery now returns the EARLIEST boarding-stop row
  // per trip (stop_sequence + departure_time aligned), so the
  // departure_time we compare to the time-window is the trip's actual
  // departure time at the boarding parent — not aggregated across
  // boarding members.
  const rows = (await client`
    WITH boarding_st AS (
      SELECT
        st.trip_id,
        st.stop_sequence,
        st.departure_time,
        st.stop_id,
        ROW_NUMBER() OVER (
          PARTITION BY st.trip_id ORDER BY st.stop_sequence
        ) AS rn
      FROM stop_times st
      WHERE st.stop_id IN (
        -- match the parent's child poles, OR the stop itself when the parent is
        -- a leaf stop_id (no parent_station) — else lines boarding at a leaf
        -- transfer stop (e.g. 34/39 at "מחלף הסירה") are silently missed.
        SELECT stop_id FROM stops WHERE parent_station = ${boardingParent} OR stop_id = ${boardingParent}
      )
        AND COALESCE(st.pickup_type, 0) = 0
    ),
    boarding AS (
      SELECT trip_id, stop_sequence AS first_b_seq, departure_time AS first_dep,
             stop_id AS first_b_stop
      FROM boarding_st
      WHERE rn = 1
    ),
    alighting AS (
      SELECT trip_id, MAX(stop_sequence)::int AS last_a_seq
      FROM stop_times
      WHERE stop_id IN (
        SELECT stop_id FROM stops WHERE parent_station = ${alightingParent} OR stop_id = ${alightingParent}
      )
        AND COALESCE(drop_off_type, 0) = 0
      GROUP BY trip_id
    ),
    serving AS (
      SELECT b.trip_id, b.first_dep, b.first_b_stop
      FROM boarding b
      JOIN alighting a ON a.trip_id = b.trip_id
      WHERE a.last_a_seq > b.first_b_seq
    ),
    active AS (
      SELECT t.route_id,
             COALESCE(t.direction_id, 0)::int AS direction_id,
             t.trip_id,
             t.trip_headsign,
             s.first_dep,
             s.first_b_stop,
             EXTRACT(EPOCH FROM CAST(s.first_dep AS interval))::int AS dep_sec
      FROM trips t
      JOIN serving s ON s.trip_id = t.trip_id
      JOIN calendar c ON c.service_id = t.service_id
      WHERE c.start_date::date <= ${serviceDate}::date
        AND c.end_date::date   >= ${serviceDate}::date
        AND CASE EXTRACT(DOW FROM ${serviceDate}::date)::int
          WHEN 0 THEN c.sunday
          WHEN 1 THEN c.monday
          WHEN 2 THEN c.tuesday
          WHEN 3 THEN c.wednesday
          WHEN 4 THEN c.thursday
          WHEN 5 THEN c.friday
          WHEN 6 THEN c.saturday
        END = 1
    ),
    in_window AS (
      SELECT *
      FROM active
      WHERE dep_sec >= ${queryWindowStartSec}
        AND dep_sec <= ${queryWindowEndSec}
    ),
    -- Per-route summary: in-window trip count + earliest in-window
    -- departure + headsign of the earliest-in-window trip. The
    -- headsign tracks the trip that "qualified" the route for
    -- enrichment, so the rider sees a destination consistent with
    -- the upcoming trip they'd actually catch.
    by_route_in_window AS (
      SELECT iw.route_id,
             iw.direction_id,
             COUNT(DISTINCT iw.trip_id)::int AS trip_count,
             MIN(iw.first_dep) AS next_departure_time,
             (array_agg(iw.trip_headsign ORDER BY iw.first_dep))[1]
               AS headsign,
             (array_agg(iw.first_b_stop ORDER BY iw.first_dep))[1]
               AS boarding_stop_id
      FROM in_window iw
      GROUP BY iw.route_id, iw.direction_id
    ),
    -- Count of (route_id, direction_id) pairs that had active service
    -- but no in-window trip — for the lines_excluded_by_time_window
    -- diagnostic.
    -- Use route+direction_id as the dedup key for "did we see this
    -- route_id in active at all" check.
    excluded_count AS (
      SELECT COUNT(DISTINCT (route_id, direction_id))::int AS n
      FROM active
      WHERE NOT EXISTS (
        SELECT 1 FROM in_window iw
        WHERE iw.route_id = active.route_id
          AND iw.direction_id = active.direction_id
      )
    )
    SELECT
      bw.route_id,
      r.route_short_name,
      bw.direction_id,
      bw.trip_count,
      bw.next_departure_time,
      bw.headsign,
      bw.boarding_stop_id,
      r.agency_id,
      r.route_type::int AS route_type,
      (SELECT n FROM excluded_count)::int AS excluded_by_window
    FROM by_route_in_window bw
    JOIN routes r ON r.route_id = bw.route_id
    WHERE bw.trip_count >= ${minTrips}
    ORDER BY bw.trip_count DESC, r.route_short_name
  `) as Array<{
    route_id: string;
    route_short_name: string;
    direction_id: number;
    trip_count: number;
    next_departure_time: string;
    headsign: string | null;
    boarding_stop_id: string;
    agency_id: string;
    route_type: number;
    excluded_by_window: number;
  }>;

  // excluded_by_window is the same value on every row (subquery scalar);
  // pull it once if any rows exist. If zero rows, run a tiny
  // fallback query to get the excluded count for the diagnostic.
  // Number() coercion guards against bigint-as-string from the
  // Bun.SQL driver (some bigints come back as strings; numeric
  // arithmetic on them in JS becomes string concatenation).
  let excludedByTimeWindow = 0;
  if (rows.length > 0) {
    excludedByTimeWindow = Number(rows[0].excluded_by_window) || 0;
  } else {
    // Empty in-window result. Either no active service at all (no
    // exclusion to report) or service exists but is entirely out of
    // window. Cheap secondary query to disambiguate; only runs in
    // the rare empty-result path.
    const fallback = (await client`
      WITH boarding_st AS (
        SELECT st.trip_id, st.stop_sequence,
               ROW_NUMBER() OVER (PARTITION BY st.trip_id ORDER BY st.stop_sequence) AS rn
        FROM stop_times st
        WHERE st.stop_id IN (
          SELECT stop_id FROM stops WHERE parent_station = ${boardingParent}
        ) AND COALESCE(st.pickup_type, 0) = 0
      ),
      boarding AS (SELECT trip_id, stop_sequence AS first_b_seq FROM boarding_st WHERE rn = 1),
      alighting AS (
        SELECT trip_id, MAX(stop_sequence)::int AS last_a_seq
        FROM stop_times
        WHERE stop_id IN (SELECT stop_id FROM stops WHERE parent_station = ${alightingParent})
          AND COALESCE(drop_off_type, 0) = 0
        GROUP BY trip_id
      ),
      serving AS (
        SELECT b.trip_id FROM boarding b
        JOIN alighting a ON a.trip_id = b.trip_id WHERE a.last_a_seq > b.first_b_seq
      )
      SELECT COUNT(DISTINCT (t.route_id, COALESCE(t.direction_id, 0)::int))::int AS n
      FROM trips t
      JOIN serving s ON s.trip_id = t.trip_id
      JOIN calendar c ON c.service_id = t.service_id
      WHERE c.start_date::date <= ${serviceDate}::date
        AND c.end_date::date   >= ${serviceDate}::date
        AND CASE EXTRACT(DOW FROM ${serviceDate}::date)::int
          WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
          WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday
          WHEN 5 THEN c.friday WHEN 6 THEN c.saturday
        END = 1
    `) as Array<{ n: number }>;
    excludedByTimeWindow = Number(fallback[0]?.n ?? 0) || 0;
  }

  const candidates: EnrichmentCandidate[] = rows.map((r) => ({
    route_id: r.route_id,
    route_short_name: r.route_short_name,
    direction_id: r.direction_id,
    trip_count: r.trip_count,
    next_departure_time: r.next_departure_time,
    headsign: r.headsign ?? null,
    boarding_stop_id: r.boarding_stop_id,
    agency_id: r.agency_id ?? "",
    route_type: Number(r.route_type) || 0,
  }));

  return { candidates, excludedByTimeWindow };
}

// ─── Card enrichment pass ──────────────────────────────────────────

/**
 * Recompute slot.effective_headway_seconds across the slot's full line
 * set after enrichment. Uses 1 / Σ(1/h) across DIFFERENT lines —
 * matches the formula in aggregate.ts's combineHeadways. Inlined here
 * to keep aggregate.ts's headway functions private.
 */
function combineHeadways(
  headways: Array<number | null | undefined>,
): number | null {
  let sumInv = 0;
  let count = 0;
  for (const h of headways) {
    if (typeof h === "number" && h > 0) {
      sumInv += 1 / h;
      count++;
    }
  }
  if (count === 0) return null;
  return Math.round(1 / sumInv);
}

// numeric-first ascending, then lexical. Matches aggregate.ts's
// lineSortKey for stable display.
function lineSortKey(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  const aNum = !Number.isNaN(na);
  const bNum = !Number.isNaN(nb);
  if (aNum && bNum) return na - nb;
  if (aNum) return -1;
  if (bNum) return 1;
  return a.localeCompare(b);
}

/**
 * Compute the time-of-day, in seconds since serviceDate's IDT
 * midnight, for a queryTime. If queryTime is on the day AFTER
 * serviceDate (rare — rider queries shortly past midnight but the
 * effective service date hasn't rolled), 24h is added so that
 * comparisons against GTFS stop_times (which uses >24h hours for
 * service-day overflow) work natively. Negative results indicate
 * queryTime is BEFORE serviceDate and are clamped to 0.
 */
export function queryTimeOffsetSeconds(
  queryTime: Date,
  serviceDate: string,
): number {
  // Get queryTime's IDT calendar date and time-of-day components.
  const dateFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jerusalem",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const idtDate = dateFmt.format(queryTime); // YYYY-MM-DD
  const timeFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jerusalem",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = timeFmt.formatToParts(queryTime);
  const h =
    parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10) % 24;
  const m = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  const s = parseInt(parts.find((p) => p.type === "second")?.value ?? "0", 10);
  let secOfDay = h * 3600 + m * 60 + s;
  if (idtDate > serviceDate) secOfDay += 24 * 3600;
  if (idtDate < serviceDate) secOfDay = 0;
  return secOfDay;
}

// Pick a representative dow_bucket + hour for a slot's headway lookup.
// Slot timing isn't tracked on the card; use the request time as a
// reasonable proxy (the request time is the rider's intended boarding
// window for slot 0; for connector slots the actual time is later but
// the hour rarely shifts the headway bucket).
function dowAndHourInIdt(date: Date): { dow: DowBucket; hour: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jerusalem",
    weekday: "short",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const hourStr = parts.find((p) => p.type === "hour")?.value ?? "0";
  const hour = parseInt(hourStr, 10) % 24;
  let dow: DowBucket = "weekday";
  if (weekday === "Fri") dow = "fri";
  else if (weekday === "Sat") dow = "sat";
  return { dow, hour };
}

/**
 * Enrich every transit slot of every card by querying Postgres for the
 * full set of routes serving the slot's (boarding_parent, alighting_
 * parent) corridor, and merging in any short_names not already in the
 * slot's line union.
 *
 * Mutates cards in place. Returns stats for diagnostics.
 *
 * Behavior notes:
 * - Cards with empty boarding_parent or alighting_parent are skipped
 *   (walk-only cards have empty endpoints by construction).
 * - For multi-slot cards, only slot 0 has reliable parent info on the
 *   card. Connector slots' (boarding, alighting) come from the
 *   itinerary's leg endpoints — we recover them per-slot from the
 *   group_key, which encodes the full transit-endpoint sequence.
 * - The cap (FIRST_LEG_UNION_CAP / CONNECTOR_UNION_CAP) is NOT
 *   re-enforced after enrichment. Display layers may show a few
 *   extra lines on the rare cards where enrichment fires; that's
 *   the desired outcome (the whole point is to surface lines OTP
 *   didn't return).
 */
export async function enrichCardsFromPostgres(
  cards: AggregatedCard[],
  serviceDate: string,
  queryTime: Date,
  client: SQL,
  options?: { minTrips?: number; windowMinutes?: number },
): Promise<EnrichmentStats> {
  const minTrips = options?.minTrips ?? ENRICHMENT_MIN_TRIPS_DEFAULT;
  const windowMinutes =
    options?.windowMinutes ?? ENRICHMENT_WINDOW_MINUTES_DEFAULT;
  const stats: EnrichmentStats = {
    lines_added: 0,
    queries_executed: 0,
    query_time_ms: 0,
    cache_hits: 0,
    lines_excluded_by_time_window: 0,
  };

  // Compute the SQL-side time-window bounds once per request. The
  // window is [queryTime, queryTime + windowMinutes] in seconds since
  // serviceDate's IDT midnight (matches GTFS stop_times.departure_time
  // semantics, which is also seconds-from-service-day-midnight).
  const windowStartSec = queryTimeOffsetSeconds(queryTime, serviceDate);
  const windowEndSec = windowStartSec + windowMinutes * 60;

  // Request-level cache. Key: "boardingParent|alightingParent|date".
  const cache = new Map<string, EnrichmentCandidate[]>();

  // Headway cache, keyed by (route_id, direction_id, dow, hour). Mirrors
  // plan.ts's enrichLegsWithHeadway cache structure so repeat lookups
  // within enrichment cost nothing.
  const headwayCache = new Map<string, Promise<number | null>>();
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

  const { dow, hour } = dowAndHourInIdt(queryTime);

  // ── Phase 1: collect every unique (boarding, alighting) pair we'll
  // need across all cards/slots. Avoids sequential awaits in the per-
  // slot loop (each query is ~25-40ms; 20 sequential queries = 500-
  // 800ms; same 20 in parallel = 30-50ms wall time).
  type SlotRef = {
    card: AggregatedCard;
    slotIdx: number;
    boarding: string;
    alighting: string;
    cacheKey: string;
  };
  const slotRefs: SlotRef[] = [];
  const uniquePairs = new Map<string, { boarding: string; alighting: string }>();

  for (const card of cards) {
    if (card.transit_slots.length === 0) continue;
    const seqStr = card.group_key.split("#")[0];
    const endpoints = seqStr.split("|");
    if (endpoints.length !== card.transit_slots.length * 2) continue;
    for (let i = 0; i < card.transit_slots.length; i++) {
      const slot = card.transit_slots[i];
      const boarding = endpoints[i * 2];
      const alighting = endpoints[i * 2 + 1];
      if (!boarding || !alighting) continue;
      if (slot.mode.toUpperCase() !== "BUS") continue;
      const cacheKey = `${boarding}|${alighting}|${serviceDate}`;
      slotRefs.push({ card, slotIdx: i, boarding, alighting, cacheKey });
      if (!uniquePairs.has(cacheKey)) {
        uniquePairs.set(cacheKey, { boarding, alighting });
      }
    }
  }

  if (slotRefs.length === 0) return stats;

  // ── Phase 2: fire every unique pair query in parallel.
  const queryStart = Date.now();
  const queryPromises = [...uniquePairs.entries()].map(async ([key, p]) => {
    try {
      const r = await findEnrichmentLines(
        client,
        p.boarding,
        p.alighting,
        serviceDate,
        windowStartSec,
        windowEndSec,
        minTrips,
      );
      return [key, r] as const;
    } catch (err) {
      console.error(
        `[plan v2 enrich] findEnrichmentLines failed (${p.boarding}→${p.alighting}):`,
        err,
      );
      return [
        key,
        { candidates: [] as EnrichmentCandidate[], excludedByTimeWindow: 0 },
      ] as const;
    }
  });
  const queryResults = await Promise.all(queryPromises);
  stats.query_time_ms = Date.now() - queryStart;
  stats.queries_executed = uniquePairs.size;
  for (const [key, result] of queryResults) {
    cache.set(key, result.candidates);
    stats.lines_excluded_by_time_window += result.excludedByTimeWindow;
  }
  // Account cache_hits as the number of slot lookups beyond the first
  // for each pair (slotRefs total minus unique pairs queried).
  stats.cache_hits = slotRefs.length - uniquePairs.size;

  // ── Phase 3: apply enrichment. Each slot reads its candidates from
  // the cache and merges missing short_names. Headway lookups go
  // through the per-request headwayCache and are awaited per-slot in
  // a Promise.all, so they parallelize too.
  for (const ref of slotRefs) {
    const slot = ref.card.transit_slots[ref.slotIdx];
    const candidates = cache.get(ref.cacheKey) ?? [];
    if (candidates.length === 0) continue;

    const existingShortNames = new Set(
      slot.lines.map((l) => l.route_short_name),
    );

    // Deduplicate candidates by short_name within the result — multiple
    // route_ids can share short_name (the documented "32" / "47"
    // pattern). Pick the highest-trip-count entry as the headway donor;
    // collect all route_ids sharing the short_name into the LineInfo.
    const byShortName = new Map<string, EnrichmentCandidate>();
    const routeIdsByShortName = new Map<string, string[]>();
    for (const c of candidates) {
      const prev = byShortName.get(c.route_short_name);
      if (!prev || c.trip_count > prev.trip_count) {
        byShortName.set(c.route_short_name, c);
      }
      const arr = routeIdsByShortName.get(c.route_short_name) ?? [];
      arr.push(c.route_id);
      routeIdsByShortName.set(c.route_short_name, arr);
    }

    const additions: Array<{
      cand: EnrichmentCandidate;
      headwayPromise: Promise<number | null>;
    }> = [];
    for (const cand of byShortName.values()) {
      if (existingShortNames.has(cand.route_short_name)) continue;
      additions.push({
        cand,
        headwayPromise: lookupHeadway(
          cand.route_id,
          cand.direction_id,
          dow,
          hour,
        ),
      });
    }

    if (additions.length === 0) continue;

    const headways = await Promise.all(
      additions.map((a) => a.headwayPromise),
    );

    for (let j = 0; j < additions.length; j++) {
      const { cand } = additions[j];
      const headway = headways[j];
      const routeIds = (
        routeIdsByShortName.get(cand.route_short_name) ?? [cand.route_id]
      )
        .slice()
        .sort();
      const newLine: LineInfo & { source?: "enriched" } = {
        route_short_name: cand.route_short_name,
        route_ids: routeIds,
        headway_seconds: headway,
        agency_id: cand.agency_id,
        route_type: cand.route_type,
        headsign: cand.headsign,
        source: "enriched",
      };
      slot.lines.push(newLine);
      stats.lines_added += 1;
    }

    // Re-sort slot.lines by short_name for stable display (matches
    // aggregate.ts's lineSortKey ordering).
    slot.lines.sort((a, b) =>
      lineSortKey(a.route_short_name, b.route_short_name),
    );

    // Recompute effective_headway across the new full line set.
    slot.effective_headway_seconds = combineHeadways(
      slot.lines.map((l) => l.headway_seconds),
    );
  }

  return stats;
}

// ─── Service-date helper ───────────────────────────────────────────

/**
 * Compute the service date (YYYY-MM-DD in IDT) for a given query time
 * (ISO 8601, typically UTC). The date is the calendar date in
 * Asia/Jerusalem at the query time — NOT the UTC date and NOT today's
 * date on the server. A query at 2026-05-07T22:30:00.000Z (= 01:30
 * IDT on May 8) returns "2026-05-08", and the SQL's calendar filter
 * picks up Friday's service rather than Thursday's.
 */
export function computeServiceDateInIdt(timeIso: string): string {
  const date = new Date(timeIso);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jerusalem",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}
