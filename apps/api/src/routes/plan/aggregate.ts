// Shared routing-pipeline types (EnrichedItinerary/Leg, AggregatedCard,
// LineInfo) + boarding-strategy aggregation helpers. The OTP /plan path imports
// the TYPES here; it aggregates via ./otp-aggregate. (The legacy
// aggregateItineraries() entry point below is retained for its helpers/types
// and is no longer wired to a live route.)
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
// shape, in engine order." Downstream scoring and buffer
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
  // Realtime overlay. realtime=true => start_time/end_time
  // are live predictions; scheduled_* are the static times. Set only on
  // engine-original transit legs; synthesizer legs leave them unset.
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
  // contributing variants for engine-original lines, or the highest-
  // trip-count candidate for enriched lines).
  agency_id: string;
  // GTFS route_type (0 = light rail/tram, 2 = rail, 3 = bus,
  // 5 = cable car). Same dominant-route_id rule as agency_id.
  route_type: number;
  // Representative trip_headsign for this line ("city_terminal"
  // format from the MoT feed, e.g. "תל אביב יפו_אזורי חן" or
  // "רמת השרון_מסוף קדמה"). Drives the destination text in trip-
  // detail's leg header so it follows the rider's selected line —
  // line 24 → "Ramat Hasharon", line 126 → "Tel Aviv". For engine-
  // original lines, sourced from the dominant contributing leg's
  // headsign; for enriched lines, sourced from the route's
  // representative trip_headsign at SQL time. null when neither
  // path produced a value (defensive — line_info_missing_headsign_
  // count surfaces the rate as a sentinel).
  headsign: string | null;
  // Diagnostic-only: "enriched" when the line was added by the
  // post-aggregate Postgres enrichment pass (plan/enrich.ts), absent
  // otherwise. Lets debugging tools distinguish engine-returned lines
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
  // grouping. Without this, engine itineraries spanning multiple
  // service days (e.g. a Friday-afternoon query returning Saturday-
  // evening trips because numDays=365) get co-aggregated into one
  // card with date-irrelevant lines in slot.lines.
  //
  // Walk-only itineraries (no transit legs) are always kept — the
  // window applies only to transit-bearing itineraries.
  queryTime?: Date;
  windowMinutes?: number;
};

// (The legacy aggregateItineraries() pipeline + helpers were removed; the OTP
// /plan path aggregates via ./otp-aggregate. Only the shared types above remain.)
