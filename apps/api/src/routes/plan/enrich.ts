// Post-aggregate line enrichment from Postgres.
//
// MOTIS performs Pareto-routing — for any (boarding, alighting) pair it
// returns the best itineraries it found, pruning slower-headway feeders
// via RAPTOR's intra-trip dominance. That's correct for routing (return
// the best paths), but wrong for the rider-facing line surface
// (rider wants to see ALL lines that serve their corridor, not just the
// fastest one MOTIS picked at search time).
//
// The aggregator's `buildLineUnion` only sees what MOTIS chose to
// return. If route_id 9866 (line 126) runs every 20 min and serves the
// same corridor as route 25 (every 4-5 min), MOTIS will Pareto-prune
// 126 for any multi-leg journey because 25 catches the next-leg
// connection earlier. The 126 disappears from the output even though
// it's a perfectly valid rider option to wait 20 min for.
//
// This module fixes that gap. After aggregation builds slots from
// MOTIS itineraries, we run a Postgres pass per slot:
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

// Lines with fewer trips than this on the query date are excluded.
// 10 trips/day ≈ one bus per 90 min during a 12h service window —
// below this is too rare to surface as a rider option (effective
// missed-cycle risk too high). Adjustable per call site if a corridor
// turns out to have legitimate-but-sparse service we want surfaced.
export const ENRICHMENT_MIN_TRIPS_DEFAULT = 10;

// ─── Types ─────────────────────────────────────────────────────────

export type EnrichmentCandidate = {
  route_id: string;
  route_short_name: string;
  direction_id: number;
  trip_count: number;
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
};

// ─── SQL helper ────────────────────────────────────────────────────

/**
 * Find all (route_id, direction_id) pairs whose trips serve a stop
 * under boardingParent before a stop under alightingParent on the same
 * trip, with at least `minTrips` distinct trips active on serviceDate.
 *
 * Service-date filter logic:
 *   - calendar.start_date ≤ serviceDate ≤ calendar.end_date
 *   - DOW field matches (sunday/monday/.../saturday = 1)
 * The MoT feed has no calendar_dates table; if one is added later, an
 * AND NOT EXISTS exception clause should be appended.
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
 * @returns sorted by trip_count DESC then short_name (numeric-first).
 */
export async function findEnrichmentLines(
  client: SQL,
  boardingParent: string,
  alightingParent: string,
  serviceDate: string,
  minTrips: number = ENRICHMENT_MIN_TRIPS_DEFAULT,
): Promise<EnrichmentCandidate[]> {
  const rows = (await client`
    WITH boarding AS (
      SELECT trip_id, MIN(stop_sequence)::int AS first_b_seq
      FROM stop_times
      WHERE stop_id IN (
        SELECT stop_id FROM stops WHERE parent_station = ${boardingParent}
      )
        AND COALESCE(pickup_type, 0) = 0
      GROUP BY trip_id
    ),
    alighting AS (
      SELECT trip_id, MAX(stop_sequence)::int AS last_a_seq
      FROM stop_times
      WHERE stop_id IN (
        SELECT stop_id FROM stops WHERE parent_station = ${alightingParent}
      )
        AND COALESCE(drop_off_type, 0) = 0
      GROUP BY trip_id
    ),
    serving AS (
      SELECT b.trip_id
      FROM boarding b
      JOIN alighting a ON a.trip_id = b.trip_id
      WHERE a.last_a_seq > b.first_b_seq
    ),
    active AS (
      SELECT t.route_id,
             COALESCE(t.direction_id, 0)::int AS direction_id,
             t.trip_id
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
    )
    SELECT a.route_id,
           r.route_short_name,
           a.direction_id,
           COUNT(DISTINCT a.trip_id)::int AS trip_count
    FROM active a
    JOIN routes r ON r.route_id = a.route_id
    GROUP BY a.route_id, r.route_short_name, a.direction_id
    HAVING COUNT(DISTINCT a.trip_id) >= ${minTrips}
    ORDER BY trip_count DESC, r.route_short_name
  `) as Array<{
    route_id: string;
    route_short_name: string;
    direction_id: number;
    trip_count: number;
  }>;
  return rows;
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
 *   the desired outcome (the whole point is to surface lines MOTIS
 *   didn't return).
 */
export async function enrichCardsFromPostgres(
  cards: AggregatedCard[],
  serviceDate: string,
  queryTime: Date,
  client: SQL,
  options?: { minTrips?: number },
): Promise<EnrichmentStats> {
  const minTrips = options?.minTrips ?? ENRICHMENT_MIN_TRIPS_DEFAULT;
  const stats: EnrichmentStats = {
    lines_added: 0,
    queries_executed: 0,
    query_time_ms: 0,
    cache_hits: 0,
  };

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
        minTrips,
      );
      return [key, r] as const;
    } catch (err) {
      console.error(
        `[plan v2 enrich] findEnrichmentLines failed (${p.boarding}→${p.alighting}):`,
        err,
      );
      return [key, [] as EnrichmentCandidate[]] as const;
    }
  });
  const queryResults = await Promise.all(queryPromises);
  stats.query_time_ms = Date.now() - queryStart;
  stats.queries_executed = uniquePairs.size;
  for (const [key, result] of queryResults) {
    cache.set(key, result);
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
