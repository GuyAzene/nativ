// Phase 3 of the routing pipeline rebuild — boarding-strategy
// aggregation. Replaces the v1 filter chain (StrictDominanceFilter,
// TransitWorseThanWalkFilter, DirectVsTransferFilter) with a grouping
// pass that emits one card per "decision the rider could make" rather
// than one card per Pareto itinerary.
//
// Pure function over EnrichedItinerary — no DB queries inside. The
// caller (apps/api/src/routes/plan.ts v2 branch) is responsible for:
//   1. Resolving parent_station on every leg endpoint (Phase 2).
//   2. Resolving route_id, direction_id, headway_seconds on every
//      transit leg (Phase 1's getHeadway).
// The aggregation reads those values; it never reaches into the DB.
//
// Phase 3 is structure only — no scoring, no tier classification, no
// missed-cycle ranking. Output is "aggregated cards in the right
// shape, in MOTIS-default order." Phase 4 scoring and Phase 6 buffer
// ranking will reorder.

// ─── Tunable constants ──────────────────────────────────────────────

// Max lines to render in the first-leg slot of a card. Beyond this,
// the rest are surfaced as "+N more" in trip-detail. Caps prevent
// the 13-line connector-union problem from yesterday's bad ship.
export const FIRST_LEG_UNION_CAP = 3;

// Same cap applied to mid-trip connector slots (e.g. the second
// transit leg in a BUS-BUS or the train in BUS-RAIL-BUS).
export const CONNECTOR_UNION_CAP = 3;

// Same-line + same-boarding-parent + adjacent-alighting collapse:
// two cards within this haversine distance of each other's
// alighting points get merged.
export const ADJACENT_ALIGHTING_RADIUS_M = 200;

// Destination-proximity assertion threshold. The brief's verification
// protocol rule. Cards whose itinerary's last leg ends farther than
// this from the rider's actual destination are flagged in
// diagnostics — not yet dropped (Phase 5 Tier 3 will dismiss them);
// surfacing the violation lets us catch construction bugs from day
// one.
export const DEST_PROXIMITY_RADIUS_M = 1000;

// ─── Types ──────────────────────────────────────────────────────────

// Subset of plan.ts's ShapedItinerary leg shape that aggregate.ts
// reads. Defined here without importing plan.ts so this module is
// pure and standalone-testable. Structural typing means a real
// ShapedItinerary leg is assignable to EnrichedLeg.
export type EnrichedLegEndpoint = {
  name: string;
  lat: number;
  lon: number;
  stop_id?: string;
  parent_station?: string;
};

export type EnrichedLeg = {
  mode: string;
  from: EnrichedLegEndpoint;
  to: EnrichedLegEndpoint;
  start_time: string;
  end_time: string;
  duration_seconds: number;
  distance_m?: number;
  route_short_name?: string;
  route_long_name?: string;
  headsign?: string;
  trip_id?: string;
  alternate_lines?: string[];
  // Headway/route enrichment attached upstream by plan.ts before
  // aggregation. route_id is the GTFS route_id (NOT route_short_name —
  // multiple unrelated routes share names; see the route_id_vs_short_name
  // memory note). Headway in seconds, null if no data.
  route_id?: string;
  direction_id?: number;
  headway_seconds?: number | null;
  // Agency that operates this leg's route. Drives operator-color
  // rendering on mobile (Phase 4). GTFS route_type follows GTFS spec:
  // 0 = light rail/tram, 2 = rail, 3 = bus, 5 = cable car, etc.
  agency_id?: string;
  route_type?: number;
  // Realtime (from MOTIS GTFS-RT). realtime=true => start_time/end_time
  // are live predictions; scheduled_* are the static times. Set only on
  // MOTIS-original transit legs; synthesizer legs leave them unset.
  realtime?: boolean;
  scheduled_start_time?: string;
  scheduled_end_time?: string;
  // Encoded polyline (precision 5) of the leg's true path: GTFS shape for
  // transit legs, OSM street route for walk legs. From the routing engine's
  // legGeometry; drawn on the client map. Absent when the engine omits it.
  geometry?: string;
};

export type EnrichedItinerary = {
  duration_seconds: number;
  start_time: string;
  end_time: string;
  transfers: number;
  legs: EnrichedLeg[];
};

// One line that participates in a card's slot. Multiple route_ids
// may co-aggregate under the same route_short_name when the feed
// has unrelated routes sharing names (the documented "32" / "47"
// pattern).
export type LineInfo = {
  route_short_name: string;
  route_ids: string[];
  // Combined headway across this line's route_ids using
  // 1 / sum(1/h_i). null if no route_id has data.
  headway_seconds: number | null;
  // GTFS agency_id that operates this line. Drives operator-color
  // rendering on mobile. When a line aggregates multiple route_ids
  // operated by different agencies (rare — see audit), this is the
  // dominant agency_id (the most-frequent route_id within the
  // contributing variants for MOTIS-original lines, or the highest-
  // trip-count candidate for enriched lines).
  agency_id: string;
  // GTFS route_type (0 = light rail/tram, 2 = rail, 3 = bus,
  // 5 = cable car). Same dominant-route_id rule as agency_id.
  route_type: number;
  // Representative trip_headsign for this line ("city_terminal"
  // format from the MoT feed, e.g. "תל אביב יפו_אזורי חן" or
  // "רמת השרון_מסוף קדמה"). Drives the destination text in trip-
  // detail's leg header so it follows the rider's selected line —
  // line 24 → "Ramat Hasharon", line 126 → "Tel Aviv". For MOTIS-
  // original lines, sourced from the dominant contributing leg's
  // headsign; for enriched lines, sourced from the route's
  // representative trip_headsign at SQL time. null when neither
  // path produced a value (defensive — line_info_missing_headsign_
  // count surfaces the rate as a sentinel).
  headsign: string | null;
  // Diagnostic-only: "enriched" when the line was added by the
  // post-aggregate Postgres enrichment pass (plan/enrich.ts), absent
  // otherwise. Lets debugging tools distinguish MOTIS-returned lines
  // from corridor-completion lines without affecting display logic.
  source?: "enriched";
};

export type CardLegSlot = {
  mode: string;
  // Sorted: numeric-first ascending, then lexical. Up to FIRST_LEG_UNION_CAP
  // (or CONNECTOR_UNION_CAP) entries; rest are summarized as truncated_count.
  lines: LineInfo[];
  truncated_count: number;
  // Combined effective headway across the slot's lines, using
  // 1 / Σ(1/h_i) across DIFFERENT route_short_names (independent
  // arrival processes serving overlapping stops). Null if no usable
  // per-line headways are available.
  //
  // Score against THIS, not leg.headway_seconds. The slot represents
  // the rider's actual boarding strategy (any line in the slot is
  // acceptable), so the combined headway captures real expected wait
  // for missed-cycle reasoning. For multi-line slots like
  // [24, 25, 125, 126], this is the value that correctly reflects
  // the rider's reduced missed-cycle risk relative to a single-line
  // slot like [21] alone.
  effective_headway_seconds: number | null;
};

export type CardVariant = {
  // Index into the input itineraries array. Lets the caller fetch
  // intermediate-stops / display details for trip-detail view by
  // looking up the original itinerary object.
  itinerary_idx: number;
  // Ordered route_short_names per transit slot for this variant.
  transit_lines: string[];
};

export type AggregatedCard = {
  // Composite group identity. Useful for debugging which key produced
  // which card. Format: "<from1>|<to1>|<from2>|<to2>|...#<mode_pattern>"
  // where each transit leg contributes its (from, to) parent_station
  // pair. Two itineraries share a group_key iff they traverse the same
  // physical sequence of (parent_station, mode) pairs.
  group_key: string;
  // First and last endpoints of the transit-endpoint sequence,
  // exposed for display and same-line-collapse use. Derived from the
  // sequence; not used for grouping in their own right.
  boarding_parent: string;
  alighting_parent: string;
  mode_pattern: string;

  // Index into the input itineraries — the "shown" representative.
  // Picked as the itinerary with the earliest start_time in the group.
  representative_idx: number;

  // One slot per transit leg in the mode_pattern. transit_slots[0] is
  // the first-leg slot (where INITIAL_WAIT cost lives); subsequent
  // slots are connectors.
  transit_slots: CardLegSlot[];

  // Combined effective headway for the FIRST-leg slot only — that's
  // where the rider's pre-trip wait happens. Connector-slot headways
  // are exposed per-slot in transit_slots[i].lines for Phase 4 scoring.
  effective_headway_seconds: number | null;

  // The earliest start_time across the group (== representative's
  // start_time given the picking rule).
  displayed_time: string;

  // All itineraries in the group, including the representative.
  // Ordered by start_time ascending.
  variants: CardVariant[];
};

// What aggregateItineraries returns. Diagnostics are for the caller
// to log; the function itself stays pure.
export type AggregateResult = {
  cards: AggregatedCard[];
  diagnostics: AggregateDiagnostics;
};

export type AggregateDiagnostics = {
  // Total input — every itinerary that arrived at the aggregator,
  // including walk-only ones.
  input_itineraries_count: number;
  // Itineraries with no transit legs that became their own WALK
  // cards (one card per walk-only itinerary; not aggregated across
  // each other since walk paths don't share boarding-strategy
  // identity).
  walk_only_card_count: number;
  // Distinct composite group keys produced from transit itineraries.
  // 1:1 with the count of transit cards emitted before the collapse
  // pass (each group emits exactly one card).
  transit_groups_count: number;
  // walk_only_card_count + transit_groups_count. Total cards before
  // the same-line collapse pass.
  cards_after_grouping: number;
  // Cards remaining after the adjacent-alighting merge pass. Phase 3
  // does no further filtering, so cards_emitted == cards_after_collapse.
  cards_after_collapse: number;
  cards_emitted: number;
  // cards_after_grouping - cards_after_collapse. Derivable but kept
  // for direct debugging readability.
  merged_in_collapse: number;
  // Per-card log of slot widths after capping. Useful for spotting
  // cards that hit the union cap (potential UX issues).
  slot_caps_hit: Array<{
    group_key: string;
    slot_idx: number;
    truncated_count: number;
  }>;
  // Cards whose representative's last-leg.to is farther than
  // DEST_PROXIMITY_RADIUS_M from the destination. Phase 5 will
  // dismiss these as Tier 3; Phase 3 just records and lets caller
  // log loudly.
  proximity_violations: Array<{
    card_idx: number;
    group_key: string;
    last_leg_to_lat: number;
    last_leg_to_lon: number;
    distance_m: number;
  }>;
  // Variants stripped from groups by the time-window filter (see
  // AggregateOptions.queryTime). Counts itineraries whose first
  // transit leg starts outside [queryTime, queryTime + window]. 0
  // when no queryTime is set.
  variants_excluded_by_time_window: number;
  // Cards dropped entirely because every variant in the group was
  // outside the window. These would have been emitted with a stale
  // representative and stale line union; better to drop than mislead.
  cards_dropped_no_in_window_variants: number;
};

export type AggregateOptions = {
  destination: { lat: number; lon: number };
  // Optional time-window filter on contributing variants. When set,
  // itineraries whose first transit leg starts OUTSIDE the window
  // [queryTime, queryTime + windowMinutes] are excluded BEFORE
  // grouping. Without this, MOTIS itineraries spanning multiple
  // service days (e.g. a Friday-afternoon query returning Saturday-
  // evening trips because numDays=365) get co-aggregated into one
  // card with date-irrelevant lines in slot.lines.
  //
  // Walk-only itineraries (no transit legs) are always kept — the
  // window applies only to transit-bearing itineraries.
  queryTime?: Date;
  windowMinutes?: number;
};

// ─── Helpers ────────────────────────────────────────────────────────

function haversineM(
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

function transitLegsOf(it: EnrichedItinerary): EnrichedLeg[] {
  return it.legs.filter((l) => l.mode.toUpperCase() !== "WALK");
}

function modePatternOf(it: EnrichedItinerary): string {
  return transitLegsOf(it)
    .map((l) => l.mode.toUpperCase())
    .join("-");
}

function endpointKey(ep: EnrichedLegEndpoint): string {
  return ep.parent_station ?? ep.stop_id ?? "";
}

/**
 * Effective headway across INDEPENDENT lines (different
 * route_short_names serving overlapping stops): 1 / Σ(1/h_i). Skips
 * null and non-positive values. Returns null if no valid headway is
 * available.
 *
 * DO NOT use for SAME-LINE variants (multiple itineraries that all
 * share one route_short_name — directional variants, agency variants,
 * calendar-day variants of the same physical bus). Same-line variants
 * represent the SAME arrival process; combining them via 1/Σ(1/h)
 * artificially inflates frequency by N×, e.g. 4 × 900s line variants
 * would aggregate to 225s, which is wildly wrong. For same-line
 * aggregation use `min(headways)` — see `buildLineUnion`.
 *
 * Approximation when some headways are null: computed over the
 * available subset (slightly overstates frequency since unknowns are
 * excluded). Documented in the brief.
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

/**
 * Per-line effective headway across SAME-LINE variants — the smallest
 * variant headway. Used inside `buildLineUnion` where each group is
 * the set of itineraries that share a single `route_short_name` for
 * a slot.
 *
 * Min (not harmonic) because the variants are the same arrival
 * process: the rider boards line N once, and the headway they
 * experience is whatever the line's actual schedule is. Picking the
 * smallest of the observed variant headways approximates "best-case
 * variant the planner picked"; in practice the variants are nearly
 * identical, so min is a clean safe choice.
 */
function minHeadway(
  headways: Array<number | null | undefined>,
): number | null {
  let m: number | null = null;
  for (const h of headways) {
    if (typeof h === "number" && h > 0) {
      if (m === null || h < m) m = h;
    }
  }
  return m;
}

// numeric-first ascending, then lexical. Matches the mobile sortLines
// helper so display ordering is consistent across server and client.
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

// Build the union of LineInfo entries for a single slot (i.e. transit
// leg position s) across all itineraries in a group. Each unique
// route_short_name becomes one LineInfo aggregating all underlying
// route_ids and their combined headway.
//
// agency_id / route_type are picked by majority vote across contributing
// legs (most-frequent route_id wins). For the common case where every
// contributing leg shares the same route_id this is trivial — for the
// rare collision case (same route_short_name operated by different
// agencies on different segments) the dominant operator wins.
function buildLineUnion(
  itineraries: EnrichedItinerary[],
  slotIdx: number,
): LineInfo[] {
  type Entry = {
    routeIds: Set<string>;
    headways: Array<number | null | undefined>;
    // route_id → { count, agency_id, route_type } across contributing
    // legs. The route_id with the highest `count` provides the
    // representative agency_id and route_type for the LineInfo.
    routeIdMeta: Map<
      string,
      {
        count: number;
        agency_id?: string;
        route_type?: number;
        // Headsign carried alongside agency_id/route_type. The leg's
        // headsign comes from MOTIS — typically "city_terminal"
        // format from the MoT GTFS feed (e.g. "תל אביב יפו_אזורי חן").
        // Same dominant-route_id rule as agency_id below.
        headsign?: string;
      }
    >;
  };
  const byShortName = new Map<string, Entry>();
  for (const it of itineraries) {
    const ts = transitLegsOf(it);
    const leg = ts[slotIdx];
    if (!leg) continue;
    const sn = leg.route_short_name ?? "?";
    const entry =
      byShortName.get(sn) ??
      ({
        routeIds: new Set<string>(),
        headways: [],
        routeIdMeta: new Map(),
      } as Entry);
    if (leg.route_id) {
      entry.routeIds.add(leg.route_id);
      const cur = entry.routeIdMeta.get(leg.route_id) ?? {
        count: 0,
        agency_id: undefined,
        route_type: undefined,
        headsign: undefined,
      };
      cur.count += 1;
      // Preserve any (agency_id, route_type, headsign) from the first
      // leg that carried them; later legs typically agree (same
      // route_id, same direction → same headsign).
      if (cur.agency_id == null && leg.agency_id != null) {
        cur.agency_id = leg.agency_id;
      }
      if (cur.route_type == null && leg.route_type != null) {
        cur.route_type = leg.route_type;
      }
      if (cur.headsign == null && leg.headsign != null && leg.headsign !== "") {
        cur.headsign = leg.headsign;
      }
      entry.routeIdMeta.set(leg.route_id, cur);
    }
    entry.headways.push(leg.headway_seconds);
    byShortName.set(sn, entry);
  }

  const lines: LineInfo[] = [];
  for (const [sn, e] of byShortName) {
    // Pick dominant (route_id) by count — its agency_id + route_type
    // + headsign become the LineInfo's. Falls back to the first one
    // with metadata if counts tie or none has metadata yet.
    let dominantAgency: string | undefined;
    let dominantRouteType: number | undefined;
    let dominantHeadsign: string | undefined;
    let bestCount = -1;
    for (const meta of e.routeIdMeta.values()) {
      if (meta.count > bestCount && meta.agency_id != null) {
        bestCount = meta.count;
        dominantAgency = meta.agency_id;
        dominantRouteType = meta.route_type;
        dominantHeadsign = meta.headsign;
      }
    }
    // Headsign fallback: if the dominant-by-count route_id had no
    // headsign, scan others for any non-empty value. Headsign is
    // diagnostic-soft — null is acceptable when MOTIS didn't surface
    // one and the line wasn't enriched.
    if (dominantHeadsign == null) {
      for (const meta of e.routeIdMeta.values()) {
        if (meta.headsign != null) {
          dominantHeadsign = meta.headsign;
          break;
        }
      }
    }
    // Same-line variants → min, NOT harmonic mean. See `combineHeadways`
    // and `minHeadway` JSDoc for the full rationale. Cross-line
    // (different route_short_names within a slot) combination happens
    // at slot level, not here.
    lines.push({
      route_short_name: sn,
      route_ids: [...e.routeIds].sort(),
      headway_seconds: minHeadway(e.headways),
      // Empty-string sentinel marks "MOTIS returned a leg whose
      // route_id couldn't be resolved against the trips table" — the
      // sync-skew case enrichLegsWithHeadway already surfaces via
      // degraded_routing. Caller-side counters (line_info_missing_
      // agency_id_count) tally these.
      agency_id: dominantAgency ?? "",
      route_type: dominantRouteType ?? -1,
      headsign: dominantHeadsign ?? null,
    });
  }
  // Sort by short_name (numeric-first) so the slot's display order is
  // stable. Phase 4 scoring may re-sort by frequency for ranking;
  // here we just want a deterministic display.
  lines.sort((a, b) => lineSortKey(a.route_short_name, b.route_short_name));
  return lines;
}

// Apply the union cap. Keep the most-frequent N lines (smallest
// headway = most frequent), record the rest as truncated_count. Lines
// with null headway are treated as least-frequent (sorted last).
function capLines(lines: LineInfo[], cap: number): {
  kept: LineInfo[];
  truncatedCount: number;
} {
  if (lines.length <= cap) return { kept: lines, truncatedCount: 0 };
  const sorted = [...lines].sort((a, b) => {
    const ah = a.headway_seconds;
    const bh = b.headway_seconds;
    if (ah == null && bh == null) {
      return lineSortKey(a.route_short_name, b.route_short_name);
    }
    if (ah == null) return 1;
    if (bh == null) return -1;
    return ah - bh;
  });
  const kept = sorted.slice(0, cap);
  // Re-sort kept by short_name for stable display.
  kept.sort((a, b) => lineSortKey(a.route_short_name, b.route_short_name));
  return { kept, truncatedCount: lines.length - cap };
}

// ─── Group key construction ─────────────────────────────────────────
//
// Two itineraries aggregate iff they traverse the same physical
// sequence of (parent_station, mode) pairs across all transit legs.
// The full endpoint sequence (not just first-boarding/last-alighting)
// is in the key, so itineraries that happen to start and end at the
// same parents but transfer at different intermediate stations stay
// in separate groups — fixes the bug where "55/61/90 → train" cards
// surfaced a single union even though the lines route through
// different connection points.
//
// Lines can differ within slots (FIRST_LEG_UNION_CAP / CONNECTOR_
// UNION_CAP collect them); departure times can differ; connection
// waits can differ; total durations can differ. Same physical-modal
// shape required, that's it.
//
// Earlier versions also keyed on a duration_band (10-min bucket).
// That over-split: same-shape multi-leg trips legitimately have
// different total durations because of varying connection waits
// (catching an earlier vs later train at the same transfer station),
// and they ended up in separate cards with identical line variants.

type GroupKeyParts = {
  // Pipe-joined sequence: (from_parent | to_parent) for every transit
  // leg, in order.
  transit_endpoints: string;
  mode_pattern: string;
  // Derived: first and last endpoint of the sequence. Same-line
  // collapse and card display read these.
  boarding_parent: string;
  alighting_parent: string;
};

function groupKeyParts(it: EnrichedItinerary): GroupKeyParts | null {
  const ts = transitLegsOf(it);
  if (ts.length === 0) return null; // walk-only — can't group
  const endpoints: string[] = [];
  for (const leg of ts) {
    const fromKey = endpointKey(leg.from);
    const toKey = endpointKey(leg.to);
    if (!fromKey || !toKey) return null;
    endpoints.push(fromKey, toKey);
  }
  return {
    transit_endpoints: endpoints.join("|"),
    mode_pattern: modePatternOf(it),
    boarding_parent: endpoints[0],
    alighting_parent: endpoints[endpoints.length - 1],
  };
}

function partsToKey(p: GroupKeyParts): string {
  return `${p.transit_endpoints}#${p.mode_pattern}`;
}

// ─── Card emission ──────────────────────────────────────────────────

function buildCard(
  itineraries: EnrichedItinerary[],
  indexes: number[],
  parts: GroupKeyParts,
): { card: AggregatedCard; capsHit: AggregateDiagnostics["slot_caps_hit"] } {
  // Sort group members by start_time ascending; representative = earliest.
  const ordered = [...indexes].sort(
    (a, b) =>
      new Date(itineraries[a].start_time).getTime() -
      new Date(itineraries[b].start_time).getTime(),
  );
  const repIdx = ordered[0];
  const rep = itineraries[repIdx];
  const groupItins = ordered.map((i) => itineraries[i]);

  // Build per-slot line union with caps.
  const transitLegCount = parts.mode_pattern.split("-").length;
  const transit_slots: CardLegSlot[] = [];
  const groupKey = partsToKey(parts);
  const capsHit: AggregateDiagnostics["slot_caps_hit"] = [];

  for (let slotIdx = 0; slotIdx < transitLegCount; slotIdx++) {
    const allLines = buildLineUnion(groupItins, slotIdx);
    const cap = slotIdx === 0 ? FIRST_LEG_UNION_CAP : CONNECTOR_UNION_CAP;
    const { kept, truncatedCount } = capLines(allLines, cap);
    const repTransit = transitLegsOf(rep)[slotIdx];

    // Slot-level effective headway across DIFFERENT lines in the
    // slot. Each kept LineInfo already carries the per-line min
    // headway (post-Step 1, B2 fix). Combining via 1/Σ(1/h) across
    // distinct lines is correct here — these ARE independent
    // arrival processes (different routes) and the rider can board
    // any of them.
    //
    // We aggregate from `allLines` (pre-cap) rather than `kept` so
    // the effective headway reflects every line the rider could
    // realistically board, not just the displayed N. Truncation is
    // a display concern; scoring should see the full union.
    const slotLineHeadways = allLines.map((l) => l.headway_seconds);
    const slotEffectiveHeadway = combineHeadways(slotLineHeadways);

    transit_slots.push({
      mode: repTransit?.mode ?? "?",
      lines: kept,
      truncated_count: truncatedCount,
      effective_headway_seconds: slotEffectiveHeadway,
    });
    if (truncatedCount > 0) {
      capsHit.push({
        group_key: groupKey,
        slot_idx: slotIdx,
        truncated_count: truncatedCount,
      });
    }
  }

  // Effective headway for the first-leg slot = combined headway across
  // every itinerary's first transit leg in the group (independent
  // lines, 1 / sum(1/h)).
  const firstLegHeadways = groupItins.map((it) => {
    const fl = transitLegsOf(it)[0];
    return fl?.headway_seconds;
  });
  const effective_headway_seconds = combineHeadways(firstLegHeadways);

  const variants: CardVariant[] = ordered.map((idx) => {
    const it = itineraries[idx];
    const lines = transitLegsOf(it).map((l) => l.route_short_name ?? "?");
    return { itinerary_idx: idx, transit_lines: lines };
  });

  const card: AggregatedCard = {
    group_key: groupKey,
    boarding_parent: parts.boarding_parent,
    alighting_parent: parts.alighting_parent,
    mode_pattern: parts.mode_pattern,
    representative_idx: repIdx,
    transit_slots,
    effective_headway_seconds,
    displayed_time: rep.start_time,
    variants,
  };

  return { card, capsHit };
}

// ─── Same-line + adjacent-alighting collapse ────────────────────────

// Merge two cards a and b: keep the one whose representative ends
// closer to the destination (shortest final walk), fold the other's
// variants in. Both cards must already share enough identity for this
// to be semantically correct (same first-leg short_name + same
// boarding_parent + adjacent alighting); the caller verifies that.
function mergeCards(
  itineraries: EnrichedItinerary[],
  destination: { lat: number; lon: number },
  a: AggregatedCard,
  b: AggregateCard_compat,
): AggregatedCard {
  const distA = lastLegToDistance(itineraries[a.representative_idx], destination);
  const distB = lastLegToDistance(itineraries[b.representative_idx], destination);
  const winner = distA <= distB ? a : b;
  const loser = winner === a ? b : a;
  // Preserve the winner's identity (group_key, parents, slots,
  // representative). Append loser's variants — dedup on itinerary_idx
  // since merging the same card twice would otherwise double-count.
  const seenIdx = new Set(winner.variants.map((v) => v.itinerary_idx));
  const mergedVariants = [...winner.variants];
  for (const v of loser.variants) {
    if (seenIdx.has(v.itinerary_idx)) continue;
    seenIdx.add(v.itinerary_idx);
    mergedVariants.push(v);
  }
  // Sort merged variants by start_time ascending.
  mergedVariants.sort(
    (x, y) =>
      new Date(itineraries[x.itinerary_idx].start_time).getTime() -
      new Date(itineraries[y.itinerary_idx].start_time).getTime(),
  );
  return { ...winner, variants: mergedVariants };
}
type AggregateCard_compat = AggregatedCard;

function lastLegToDistance(
  it: EnrichedItinerary,
  dest: { lat: number; lon: number },
): number {
  const last = it.legs[it.legs.length - 1];
  if (!last) return 0;
  return haversineM(last.to, dest);
}

// First-leg short_name (for collapse eligibility). null if no transit.
function firstLegShortName(it: EnrichedItinerary): string | null {
  const ts = transitLegsOf(it);
  return ts[0]?.route_short_name ?? null;
}

// Collapse same-line + adjacent-alighting cards. Two cards are
// eligible iff:
//   - mode_pattern is single-transit-leg (no "-"). Multi-transit-leg
//     trips have intermediate transfer parents that are part of the
//     journey identity — collapsing two cards with different
//     intermediates merges itineraries that go through different
//     physical paths. Phase 3's group key already keys on the full
//     transit-endpoint sequence, so multi-leg cards with matching
//     intermediates would already be in the same group; the only way
//     two multi-leg cards reach this collapse pass is by having
//     DIFFERENT intermediates, which is exactly the case we never
//     want to merge.
//   - same first-leg route_short_name (representative's first transit
//     leg)
//   - same boarding_parent
//   - their representatives' last-leg.to coords are within
//     ADJACENT_ALIGHTING_RADIUS_M of each other
// When a pair is eligible, merge. Repeat until no eligible pair
// remains. O(n²) per pass — n is small (visible-7-class).
function collapseAdjacentAlightings(
  itineraries: EnrichedItinerary[],
  destination: { lat: number; lon: number },
  cards: AggregatedCard[],
): { collapsed: AggregatedCard[]; mergedCount: number } {
  let working = [...cards];
  let mergedTotal = 0;
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < working.length; i++) {
      for (let j = i + 1; j < working.length; j++) {
        const a = working[i];
        const b = working[j];
        if (a.boarding_parent !== b.boarding_parent) continue;
        if (a.mode_pattern !== b.mode_pattern) continue;
        // Single-transit-leg only. The collapse was designed for the
        // "ride-further, walk-less on the same single bus" case
        // (different alighting points within the same physical hub).
        // Multi-leg trips through different intermediates are
        // different journeys; merging hides the non-matching
        // connector lines from the displayed slot.
        if (a.mode_pattern.includes("-")) continue;
        const aFirst = firstLegShortName(itineraries[a.representative_idx]);
        const bFirst = firstLegShortName(itineraries[b.representative_idx]);
        if (!aFirst || aFirst !== bFirst) continue;
        const aLast = itineraries[a.representative_idx].legs.at(-1)?.to;
        const bLast = itineraries[b.representative_idx].legs.at(-1)?.to;
        if (!aLast || !bLast) continue;
        if (haversineM(aLast, bLast) > ADJACENT_ALIGHTING_RADIUS_M) continue;
        // Eligible — merge.
        const merged = mergeCards(itineraries, destination, a, b);
        working = [
          ...working.slice(0, i),
          merged,
          ...working.slice(i + 1, j),
          ...working.slice(j + 1),
        ];
        mergedTotal++;
        changed = true;
        break outer;
      }
    }
  }
  return { collapsed: working, mergedCount: mergedTotal };
}

// ─── Walk-only card emission ────────────────────────────────────────

// Walk-only itineraries (no transit legs) get emitted as a special
// WALK card per itinerary. They have no boarding-strategy identity
// (no transit board → alight semantics) so they don't aggregate with
// each other; each one is its own card. Common when MOTIS returns
// "just walk" as the optimal path for close ODs.
//
// Distinct mode_pattern "WALK" + empty boarding/alighting parents
// guarantees they don't accidentally collapse with transit cards
// in collapseAdjacentAlightings (which gates on boarding_parent
// equality — empty matches only empty).
function buildWalkOnlyCard(
  it: EnrichedItinerary,
  idx: number,
): AggregatedCard {
  return {
    group_key: `WALK|${idx}`,
    boarding_parent: "",
    alighting_parent: "",
    mode_pattern: "WALK",
    representative_idx: idx,
    transit_slots: [],
    effective_headway_seconds: null,
    displayed_time: it.start_time,
    variants: [{ itinerary_idx: idx, transit_lines: [] }],
  };
}

// ─── Public entry ───────────────────────────────────────────────────

export function aggregateItineraries(
  itineraries: EnrichedItinerary[],
  options: AggregateOptions,
): AggregateResult {
  const dest = options.destination;

  // Time-window filter setup. Without queryTime, the filter is a
  // no-op (window is [-Infinity, +Infinity] effectively).
  const windowMs = (options.windowMinutes ?? 60) * 60 * 1000;
  const windowStartMs = options.queryTime
    ? options.queryTime.getTime()
    : -Infinity;
  const windowEndMs = options.queryTime
    ? options.queryTime.getTime() + windowMs
    : Infinity;

  // An itinerary is in-window iff its FIRST TRANSIT LEG's start_time
  // falls in [queryTime, queryTime + windowMinutes]. Walk-only
  // itineraries have no transit legs → they're always kept (no
  // boarding to be temporally relevant about).
  const inWindow = (it: EnrichedItinerary): boolean => {
    if (!options.queryTime) return true;
    const ts = transitLegsOf(it);
    if (ts.length === 0) return true; // walk-only: always kept
    const firstTransitStart = new Date(ts[0].start_time).getTime();
    return firstTransitStart >= windowStartMs && firstTransitStart <= windowEndMs;
  };

  let variantsExcluded = 0;
  let cardsDroppedNoInWindow = 0;

  // Group by composite key — transit itineraries flow through
  // groupKeyParts; walk-only ones return null and are emitted as
  // standalone WALK cards.
  //
  // Note: out-of-window variants STILL get added to groups here, so
  // the group bookkeeping reflects "every itinerary MOTIS returned for
  // this shape." The in-window filter is applied per-group below
  // when constructing cards. This separation lets us count
  // cards_dropped_no_in_window_variants accurately.
  const groups = new Map<string, { parts: GroupKeyParts; indexes: number[] }>();
  const walkCards: AggregatedCard[] = [];
  itineraries.forEach((it, idx) => {
    const parts = groupKeyParts(it);
    if (!parts) {
      walkCards.push(buildWalkOnlyCard(it, idx));
      return;
    }
    const k = partsToKey(parts);
    const entry = groups.get(k) ?? { parts, indexes: [] };
    entry.indexes.push(idx);
    groups.set(k, entry);
  });

  const transitCards: AggregatedCard[] = [];
  const slotCapsHit: AggregateDiagnostics["slot_caps_hit"] = [];
  for (const { parts, indexes } of groups.values()) {
    const inWindowIndexes = indexes.filter((i) => inWindow(itineraries[i]));
    if (inWindowIndexes.length === 0) {
      // Every variant of this group was out of window. Don't surface
      // a card whose representative trip the rider can't actually
      // catch within the window.
      cardsDroppedNoInWindow += 1;
      variantsExcluded += indexes.length;
      continue;
    }
    variantsExcluded += indexes.length - inWindowIndexes.length;
    const { card, capsHit } = buildCard(itineraries, inWindowIndexes, parts);
    transitCards.push(card);
    slotCapsHit.push(...capsHit);
  }

  const transitGroupsCount = transitCards.length;
  const cardsAfterGrouping = walkCards.length + transitGroupsCount;

  // Same-line + adjacent-alighting collapse — applies to transit
  // cards only. Walk cards have empty boarding_parent so the gate
  // would skip them anyway, but passing only transitCards makes the
  // intent explicit.
  const { collapsed: collapsedTransit, mergedCount } =
    collapseAdjacentAlightings(itineraries, dest, transitCards);
  const allCards = [...walkCards, ...collapsedTransit];

  // Destination-proximity assertion. Phase 5 Tier 3 will dismiss
  // violators; for Phase 3 we record and let the caller log.
  const proximityViolations: AggregateDiagnostics["proximity_violations"] = [];
  allCards.forEach((card, cardIdx) => {
    const repItin = itineraries[card.representative_idx];
    const last = repItin.legs[repItin.legs.length - 1];
    if (!last) return;
    const d = haversineM(last.to, dest);
    if (d > DEST_PROXIMITY_RADIUS_M) {
      proximityViolations.push({
        card_idx: cardIdx,
        group_key: card.group_key,
        last_leg_to_lat: last.to.lat,
        last_leg_to_lon: last.to.lon,
        distance_m: Math.round(d),
      });
    }
  });

  return {
    cards: allCards,
    diagnostics: {
      input_itineraries_count: itineraries.length,
      walk_only_card_count: walkCards.length,
      transit_groups_count: transitGroupsCount,
      cards_after_grouping: cardsAfterGrouping,
      cards_after_collapse: allCards.length,
      cards_emitted: allCards.length,
      merged_in_collapse: mergedCount,
      slot_caps_hit: slotCapsHit,
      proximity_violations: proximityViolations,
      variants_excluded_by_time_window: variantsExcluded,
      cards_dropped_no_in_window_variants: cardsDroppedNoInWindow,
    },
  };
}
