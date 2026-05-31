import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import Svg, { Path } from 'react-native-svg';
import { colors, radii, spacing, typography } from '@/lib/design';
import {
  plan,
  planV2,
  scoreItinerary,
  type Itinerary,
  type PlanCard,
  type PlanCardLineInfo,
  type PlanLeg,
  type PlanV2Response,
} from '@/lib/api';
import {
  delayMinutes,
  formatDelay,
  formatDuration,
  formatTimeRange,
} from '@/lib/format';
import { LiveDot } from '@/components/LiveDot';
import { Chevron } from '@/components/Chevron';
import { LineBadge, shapeForRouteType } from '@/components/LineBadge';
import { ModeIcon } from '@/components/ModeIcon';
import { IsraelRailLogo } from '@/components/icons/IsraelRailLogo';
import { getOperatorBrand } from '@/lib/design/operators';

// Pipeline selection. v2 = boarding-strategy aggregation (server-side
// rebuild Phases 3-7); v1 = legacy filter chain. Default v2.
//
// Emergency rollback: flip USE_V1 to true. The server still answers
// v1 by default (?pipeline=v2 is opt-in), so this single change in
// the mobile bundle restores the old user-facing path with no server
// changes. The v1 helper functions below (aggregate, mergeAdjacent
// StopDuplicates, diversityFilter, ensureRailInVisible) stay alive
// for the v1 branch — unused under v2 but ready to swap.
const USE_V1 = false;

// Cap on visible distinct shapes. Seven is the Moovit-style sweet
// spot — with the production-calibrated score weights below, the
// natural sort surfaces both fastest-bus and bus→train options
// without the long tail of near-duplicate variants.
const MAX_VISIBLE_CARDS = 7;

// Drop any itinerary that departs more than this far past the requested
// time (or "now" if no time was set). 60 min covers ~one full headway
// for inter-city corridors (TLV-Jerusalem trains run every ~30 min);
// 30 was too tight and clipped the next-train option whenever the
// fastest was a direct bus.
const MAX_DEPART_DELAY_MS = 60 * 60 * 1000;

// Hard drop itineraries longer than this. Most Tel Aviv-area transit
// trips are <60 min; anything beyond 90 min for an urban OD is almost
// certainly a synthesizer/Pareto edge case (e.g., the "Line 62 4-hour"
// card). Per OTP2's transitGeneralizedCostLimit semantics + R5's
// max_trip_duration default of 2h.
const MAX_TOTAL_DURATION_SEC = 90 * 60;

// Jaccard threshold for grouping near-identical itinerary shapes
// (OTP2 groupSimilarityKeepThree default). Within a group, keep only
// the lowest-scoring one.
const DIVERSITY_JACCARD_THRESHOLD = 0.68;

// Threshold for the post-aggregate distance-merge pass. Two
// itineraries that share leg structure + line set but differ in
// alight/board stops collapse to one card if every transit leg's
// from-stop AND to-stop pair is within this radius. 500m catches
// the "same line, adjacent stops on a multi-stop cluster" case
// (e.g. שד' רוקח 13219 / 13258 / 13348 within 178-475m of each
// other) without folding stops on different streets.
const ADJACENT_STOP_MERGE_RADIUS_M = 500;

// Two itineraries with the same sequence of (mode, from-stop, to-stop)
// tuples are the "same route" — we merge them into one card, collecting
// the distinct route_short_names per leg position. The earliest
// occurrence becomes the representative (so its start/end times are the
// next departure of this route).
//
// v2 cards arrive pre-aggregated from the server; the bridge function
// `cardToAggregated` adapts a PlanCard into this shape so the rendering
// code stays uniform across pipelines. The optional `score` field is
// populated from the v2 card's server-computed score (Phase 4) so the
// 'best' sort tab uses the canonical scoring instead of mobile's old
// SCORE_WEIGHTS.
type AggregatedItinerary = {
  representative: Itinerary;
  // Same length as representative.legs; transit legs hold the unique
  // line numbers seen across all merged itineraries, walk legs are [].
  // For v2 cards this is the *display-capped* line set (top-3 by
  // frequency from card.transit_slots[i].lines). The full uncapped
  // union is in fullLinesByLeg (used by trip detail's ALSO picker).
  linesByLeg: string[][];
  // Parallel per-leg PlanCardLineInfo arrays — same indexing as
  // linesByLeg. Drives operator-color rendering on the card glyph
  // (Phase 4 of the operator-color system). Walk legs are [].
  // Transit legs carry the same LineInfos the server's slot.lines
  // emitted, with agency_id + route_type populated.
  lineInfosByLeg: PlanCardLineInfo[][];
  // Per-leg full line union, taken from card.transit_slots[i].lines
  // (v2). Equal to linesByLeg on v1. Trip detail uses this for the
  // ALSO picker so the rider can switch to any line in the group,
  // including server-side enrichment additions that the glyph capped
  // out OR added beyond the cap.
  fullLinesByLeg?: string[][];
  // Per-leg subset of fullLinesByLeg that came from server-side
  // enrichment (slot.lines[i].source === 'enriched'). Trip detail
  // disables tap on these — they indicate "this line also operates
  // here" but have no specific upcoming variant to navigate to.
  enrichedLinesByLeg?: string[][];
  // Per-leg map from route_short_name → agency_id, sourced from
  // slot.lines[i].lines[].agency_id. Lets trip-detail's ALSO row
  // render each chip with its OWN operator color instead of all
  // chips inheriting the primary leg's agency. Empty record on walk
  // legs and on legs whose slot data is unavailable. Phase 4 ALSO
  // initially used `row.agency_id` for every chip — that miscolored
  // Dan lines (25, 125) on Metropoline-primary cards (24, 126) and
  // vice versa.
  lineAgencyByLeg?: Record<string, string>[];
  // Parallel to lineAgencyByLeg — drives shape (rail-pill vs
  // bus-rect) per chip via shapeForRouteType. Almost always
  // homogeneous within a slot (riders board one mode at a time)
  // but the rare mixed-mode-slot edge keeps the field per-line for
  // correctness.
  lineRouteTypeByLeg?: Record<string, number>[];
  // Per-leg map from route_short_name → server-side trip_headsign
  // (Phase A of headsign system). Drives trip-detail's destination
  // text per-line so tapping an ALSO chip switches the destination
  // alongside the operator color. null when neither MOTIS nor
  // enrichment surfaced a headsign for the line. Walk legs get {}.
  lineHeadsignByLeg?: Record<string, string | null>[];
  // Per-leg display truncation count from the server's slot cap. >0
  // means the glyph should render "+N" alongside the visible lines.
  // 0 or undefined → no indicator.
  truncatedByLeg?: number[];
  // Server-computed score (v2 only). When present, sortByMode 'best'
  // uses this; when absent (v1 path), falls back to scoreItinerary().
  score?: number;
};

// Bridge: v2 PlanCard → AggregatedItinerary (the existing render-side
// shape). Lets the card-rendering code stay identical across v1/v2
// pipelines. Maps each transit slot's line union back onto the
// representative's per-leg index (walks contribute empty arrays).
//
// In addition to the linesByLeg the card glyph reads, this also
// produces an augmented representative whose transit legs carry the
// card's slot lines as `alternate_lines`. Trip detail's ALSO picker
// reads `leg.alternate_lines` directly; without this injection it
// would either be empty (server now strips its v1 fetchAlternateLines
// output on the v2 path) or, prior to the strip, would surface lines
// keyed on (from_stop, to_stop) that can route through different
// intermediate parents than the rep's actual path — leading to the
// "list says 25/125 but trip detail says 24/25/125/126" inconsistency.
// Card transit_slots are the source of truth in v2; aligning trip
// detail to them keeps the two views in agreement.
//
// Truncation count (PlanCardSlot.truncated_count > 0 means the server
// dropped lower-priority lines beyond FIRST_LEG_UNION_CAP=3) is not
// surfaced on the card glyph in this minimum-viable cutover — kept
// available on the source PlanCard for trip detail to render "+N more"
// later if useful.
function cardToAggregated(
  card: PlanCard,
  itineraries: Itinerary[],
): AggregatedItinerary {
  const rep = itineraries[card.representative_idx];
  if (!rep) {
    // Defensive — shouldn't happen given server invariants, but better
    // than crashing on an out-of-bounds index.
    return {
      representative: {
        duration_seconds: 0,
        start_time: '',
        end_time: '',
        transfers: 0,
        legs: [],
      },
      linesByLeg: [],
      lineInfosByLeg: [],
      score: card.score,
    };
  }
  // Per-transit-slot full line union from slot.lines DIRECTLY — the
  // server's transit_slots[i].lines is the source of truth for what
  // to display. Previously this was built from card.variants[].
  // transit_lines, which only covers MOTIS-original lines. Enrichment-
  // added lines (source: 'enriched', injected from Postgres in the
  // server's enrich.ts) don't appear in any variant — they're added
  // to slot.lines AFTER variants are determined. So the variant-walk
  // path silently dropped enriched lines from trip-detail's ALSO
  // picker, even though the routes-page glyph (which reads slot.lines
  // directly) showed them. Reading slot.lines directly aligns the
  // two surfaces.
  //
  // enrichedByTransitSlot is parallel: a Set of route_short_names per
  // slot that originated from enrichment. Trip detail uses this to
  // disable tap on those entries — they're informational ("this line
  // also operates this corridor") but lack a specific upcoming-
  // departure variant to navigate the user to.
  const transitSlotCount = card.transit_slots.length;
  const fullByTransitSlot: string[][] = card.transit_slots.map((slot) =>
    slot.lines.map((l) => l.route_short_name),
  );
  const enrichedByTransitSlot: Set<string>[] = card.transit_slots.map(
    (slot) =>
      new Set(
        slot.lines
          .filter((l) => l.source === 'enriched')
          .map((l) => l.route_short_name),
      ),
  );

  // Single pass: walk rep.legs, populate linesByLeg (capped, for the
  // list-view glyph), fullLinesByLeg (uncapped, for trip detail), and
  // truncatedByLeg (server's per-slot truncated_count → glyph "+N").
  // Inject fullLines as the leg's alternate_lines so trip detail's
  // legacy fallback path (raw-itinerary navigation shape) still gets
  // the full union.
  let slotIdx = 0;
  const linesByLeg: string[][] = [];
  const lineInfosByLeg: PlanCardLineInfo[][] = [];
  const fullLinesByLeg: string[][] = [];
  const enrichedLinesByLeg: string[][] = [];
  const lineAgencyByLeg: Record<string, string>[] = [];
  const lineRouteTypeByLeg: Record<string, number>[] = [];
  const lineHeadsignByLeg: Record<string, string | null>[] = [];
  const truncatedByLeg: number[] = [];
  const augmentedLegs = rep.legs.map((leg) => {
    if (leg.mode.toUpperCase() === 'WALK') {
      linesByLeg.push([]);
      lineInfosByLeg.push([]);
      fullLinesByLeg.push([]);
      enrichedLinesByLeg.push([]);
      lineAgencyByLeg.push({});
      lineRouteTypeByLeg.push({});
      lineHeadsignByLeg.push({});
      truncatedByLeg.push(0);
      return leg;
    }
    const slot = card.transit_slots[slotIdx];
    const fullLines = fullByTransitSlot[slotIdx] ?? [];
    const enrichedSet = enrichedByTransitSlot[slotIdx] ?? new Set<string>();
    slotIdx++;
    if (!slot) {
      linesByLeg.push([]);
      lineInfosByLeg.push([]);
      fullLinesByLeg.push(fullLines);
      enrichedLinesByLeg.push([...enrichedSet]);
      lineAgencyByLeg.push({});
      lineRouteTypeByLeg.push({});
      lineHeadsignByLeg.push({});
      truncatedByLeg.push(0);
      return leg;
    }
    const slotLines = slot.lines.map((l) => l.route_short_name);
    linesByLeg.push(slotLines);
    lineInfosByLeg.push(slot.lines);
    fullLinesByLeg.push(fullLines);
    enrichedLinesByLeg.push([...enrichedSet]);
    // Per-line agency / route_type / headsign maps for trip-detail.
    // Server emits agency_id non-empty per line (Phase 2);
    // route_type per line (Phase 2); headsign per line (Phase A,
    // commit 3fe8d70). All three drive trip-detail rendering that
    // follows the rider's selected line — color, shape, destination.
    const agencyMap: Record<string, string> = {};
    const routeTypeMap: Record<string, number> = {};
    const headsignMap: Record<string, string | null> = {};
    for (const li of slot.lines) {
      if (li.agency_id) agencyMap[li.route_short_name] = li.agency_id;
      if (typeof li.route_type === 'number') {
        routeTypeMap[li.route_short_name] = li.route_type;
      }
      // Headsign: include even when null so callers can distinguish
      // "missing entry" from "explicitly null". Mobile fallback
      // chain handles both: per-line null → leg primary headsign
      // → blank.
      if ('headsign' in li) headsignMap[li.route_short_name] = li.headsign;
    }
    lineAgencyByLeg.push(agencyMap);
    lineRouteTypeByLeg.push(routeTypeMap);
    lineHeadsignByLeg.push(headsignMap);
    truncatedByLeg.push(slot.truncated_count);
    return { ...leg, alternate_lines: fullLines };
  });
  return {
    representative: { ...rep, legs: augmentedLegs },
    linesByLeg,
    lineInfosByLeg,
    fullLinesByLeg,
    enrichedLinesByLeg,
    lineAgencyByLeg,
    lineRouteTypeByLeg,
    lineHeadsignByLeg,
    truncatedByLeg,
    score: card.score,
  };
}

function legSignature(l: PlanLeg): string {
  const fromKey = l.from.stop_id ?? `${l.from.lat.toFixed(4)},${l.from.lon.toFixed(4)}`;
  const toKey = l.to.stop_id ?? `${l.to.lat.toFixed(4)},${l.to.lon.toFixed(4)}`;
  return `${l.mode.toUpperCase()}|${fromKey}|${toKey}`;
}

function itinerarySignature(it: Itinerary): string {
  // Only transit legs contribute to the signature. WALK leg
  // coordinates/durations differ slightly between MOTIS-routed and
  // synth-built itineraries even when they describe the same physical
  // hop (snap-to-OSM, straight-line vs OSR), and that was leaving us
  // with "55→train" + "61→train" as two separate cards when they
  // should have merged into one "55/61→train".
  return it.legs
    .filter((l) => l.mode.toUpperCase() !== 'WALK')
    .map(legSignature)
    .join('::');
}

// Sort line numbers naturally — pure-numeric ascending, then anything
// non-numeric (e.g. "LR1") lexically. So "24, 25, 125, 126" not
// "125, 126, 24, 25".
function sortLines(lines: string[]): string[] {
  return [...lines].sort((a, b) => {
    const na = Number(a);
    const nb = Number(b);
    const aIsNum = !Number.isNaN(na);
    const bIsNum = !Number.isNaN(nb);
    if (aIsNum && bIsNum) return na - nb;
    if (aIsNum) return -1;
    if (bIsNum) return 1;
    return a.localeCompare(b);
  });
}

// Pull every line associated with a transit leg: the one MOTIS picked
// for this specific itinerary, plus the server-attached alternates that
// also serve the same stop pair.
function legAllLines(l: PlanLeg): string[] {
  const set = new Set<string>();
  if (l.route_short_name) set.add(l.route_short_name);
  for (const alt of l.alternate_lines ?? []) set.add(alt);
  return Array.from(set);
}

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

// Two grouped itineraries collapse to one card if they share leg
// structure (same modes per slot), every transit leg has at least
// one common line, and every transit leg's from-stop AND to-stop
// pair is within ADJACENT_STOP_MERGE_RADIUS_M of each other.
//
// This is the post-aggregate pass for Bug 1 (rank 1+2 alight-cluster
// duplicates). The signature-only merge in `aggregate` keys on
// stop_id; itineraries that differ only by which member of a tight
// stop cluster each leg uses end up in different signature buckets
// and don't merge there. The grid-based signature alternative
// (snap to 0.003° / 0.005°) didn't reliably catch the שד' רוקח case
// because cluster members straddle grid lines (13219 lat 32.1075 is
// exactly on a 0.003° boundary). Distance-based pairwise merge is
// robust and stays cheap at our cardinality (≤15 groups).
function aggregatedItinerariesMergeable(
  a: AggregatedItinerary,
  b: AggregatedItinerary,
): boolean {
  const la = a.representative.legs;
  const lb = b.representative.legs;
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i++) {
    const ma = la[i].mode.toUpperCase();
    const mb = lb[i].mode.toUpperCase();
    if (ma !== mb) return false;
    if (ma === 'WALK') continue;
    const linesA = new Set(a.linesByLeg[i] ?? []);
    const linesB = b.linesByLeg[i] ?? [];
    if (linesB.length === 0 || !linesB.some((l) => linesA.has(l))) {
      return false;
    }
    if (
      haversineM(la[i].from, lb[i].from) > ADJACENT_STOP_MERGE_RADIUS_M ||
      haversineM(la[i].to, lb[i].to) > ADJACENT_STOP_MERGE_RADIUS_M
    ) {
      return false;
    }
  }
  return true;
}

function mergeAggregatedPair(
  a: AggregatedItinerary,
  b: AggregatedItinerary,
): AggregatedItinerary {
  // Pick the representative with shorter total walking — that's the
  // one the rider would naturally prefer, and its leg shape will
  // drive the displayed distances/times. Lines from the absorbed
  // group fold into linesByLeg per slot.
  const aWalk = totalWalkSec(a.representative);
  const bWalk = totalWalkSec(b.representative);
  const winner = bWalk < aWalk ? b : a;
  const loser = winner === a ? b : a;
  const newLBL = winner.linesByLeg.map((lines, i) => {
    const set = new Set(lines);
    for (const l of loser.linesByLeg[i] ?? []) set.add(l);
    return Array.from(set);
  });
  // v1 path: lineInfosByLeg isn't available (v1 uses raw legs without
  // slot.lines metadata). Pass empty arrays so the glyph falls back to
  // grey — mirrors the v1 behaviour of "first-known-color or grey"
  // for the emergency-rollback path.
  return {
    representative: winner.representative,
    linesByLeg: newLBL,
    lineInfosByLeg: newLBL.map(() => []),
  };
}

function mergeAdjacentStopDuplicates(
  groups: AggregatedItinerary[],
): AggregatedItinerary[] {
  const result = [...groups];
  // Iterate-until-stable for transitive merges (A↔B and B↔C → A+B+C).
  // O(N² * iter) over typically ≤15 groups; the cost is negligible.
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        if (aggregatedItinerariesMergeable(result[i], result[j])) {
          result[i] = mergeAggregatedPair(result[i], result[j]);
          result.splice(j, 1);
          changed = true;
          break outer;
        }
      }
    }
  }
  return result;
}

function aggregate(
  itineraries: Itinerary[],
  requestedTimeIso: string | undefined,
): AggregatedItinerary[] {
  // Filter out itineraries that depart absurdly late relative to what
  // the user asked for. MOTIS returns a wide search window; we only
  // surface options near the requested departure. Also drop anything
  // whose total duration is implausible — kills the "Line 62 4h" bug
  // and similar synthesizer/Pareto edge cases.
  const requestedMs = requestedTimeIso
    ? new Date(requestedTimeIso).getTime()
    : Date.now();
  const cutoffMs = requestedMs + MAX_DEPART_DELAY_MS;
  const inWindow = itineraries.filter(
    (it) =>
      new Date(it.start_time).getTime() <= cutoffMs &&
      it.duration_seconds <= MAX_TOTAL_DURATION_SEC,
  );

  // Sort raw itineraries by start_time first so the earliest occurrence
  // of each shape becomes the representative — the user wants "next
  // departure of this route", not whichever MOTIS happened to return
  // first.
  const sorted = [...inWindow].sort(
    (a, b) =>
      new Date(a.start_time).getTime() - new Date(b.start_time).getTime(),
  );
  const groups = new Map<string, AggregatedItinerary>();
  for (const it of sorted) {
    const sig = itinerarySignature(it);
    const existing = groups.get(sig);
    if (!existing) {
      groups.set(sig, {
        representative: it,
        linesByLeg: it.legs.map(legAllLines),
        // v1 path: no slot.lines available. lineInfosByLeg stays empty;
        // LegGlyph falls back to grey (matches v1's prior behavior).
        lineInfosByLeg: it.legs.map(() => []),
      });
      continue;
    }
    it.legs.forEach((l, i) => {
      const slot = existing.linesByLeg[i];
      for (const line of legAllLines(l)) {
        if (!slot.includes(line)) slot.push(line);
      }
    });
  }
  // Strip cross-leg alternate-line collisions. Two cases:
  //   a) line X is primary of one leg + appears as alternate in another:
  //      drop from the alternate slots — picking X for the primary
  //      slot means staying on the same line, not transferring.
  //   b) line X is an alternate (not primary) of multiple legs:
  //      keep only in the FIRST occurrence — same logic, the user
  //      isn't going to transfer X→X mid-trip.
  // Display goes from "24/25/125/126 → 24/47" to "24/25/125/126 → 47".
  const cleanedGroups = Array.from(groups.values()).map((g) => {
    const primaries: string[] = [];
    g.representative.legs.forEach((l) => {
      if (l.mode.toUpperCase() === 'WALK') return;
      if (l.route_short_name) primaries.push(l.route_short_name);
    });
    const seenAlt = new Set<string>();
    const cleaned = g.linesByLeg.map((lines, i) => {
      const thisPrimary = g.representative.legs[i]?.route_short_name;
      return lines.filter((line) => {
        if (line === thisPrimary) return true;
        if (primaries.includes(line)) return false; // case (a)
        if (seenAlt.has(line)) return false;        // case (b)
        seenAlt.add(line);
        return true;
      });
    });
    return { ...g, linesByLeg: cleaned.map(sortLines) };
  });
  // Post-pass: collapse adjacent-stop duplicates that the exact-stop
  // signature missed (Bug 1). Same line(s), same arrival, alight stops
  // 100-500m apart on the same physical cluster — single card from
  // the rider's perspective.
  return mergeAdjacentStopDuplicates(cleanedGroups);
}

// ─── Sort modes + diversity ──────────────────────────────────────────

export type SortMode = 'best' | 'fastest' | 'fewest_transfers' | 'least_walking';

function totalWalkSec(it: Itinerary): number {
  let s = 0;
  for (const l of it.legs) {
    if (l.mode.toUpperCase() === 'WALK') s += l.duration_seconds;
  }
  return s;
}

// Use the v2 server-computed score when present (Phase 4 weights are
// the canonical ranking); fall back to mobile's scoreItinerary on the
// v1 path. Wrapped in this helper so 'best' sort + computeLabels stay
// in agreement.
function bestScore(it: AggregatedItinerary): number {
  return it.score ?? scoreItinerary(it.representative);
}

function sortByMode(
  items: AggregatedItinerary[],
  mode: SortMode,
): AggregatedItinerary[] {
  const cloned = [...items];
  switch (mode) {
    case 'best':
      cloned.sort((a, b) => bestScore(a) - bestScore(b));
      break;
    case 'fastest':
      cloned.sort(
        (a, b) =>
          a.representative.duration_seconds - b.representative.duration_seconds,
      );
      break;
    case 'fewest_transfers':
      cloned.sort((a, b) => {
        const xferDiff = a.representative.transfers - b.representative.transfers;
        if (xferDiff !== 0) return xferDiff;
        return (
          a.representative.duration_seconds - b.representative.duration_seconds
        );
      });
      break;
    case 'least_walking':
      cloned.sort(
        (a, b) => totalWalkSec(a.representative) - totalWalkSec(b.representative),
      );
      break;
  }
  return cloned;
}

// Set of leg-shape tokens for Jaccard similarity. We compare against
// transit legs only — walks aren't structurally distinguishing.
function legShapeTokens(it: Itinerary): Set<string> {
  const tokens = new Set<string>();
  for (const leg of it.legs) {
    if (leg.mode.toUpperCase() === 'WALK') continue;
    tokens.add(legSignature(leg));
  }
  return tokens;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let intersect = 0;
  for (const x of a) if (b.has(x)) intersect++;
  const union = a.size + b.size - intersect;
  return union === 0 ? 0 : intersect / union;
}

// ─── Per-card labels ─────────────────────────────────────────────────
//
// Priority order (per research synthesis): RECOMMENDED, FASTEST,
// FEWEST_XFERS, LEAST_WALK, EARLIEST. One label per card max. Each
// label has a uniqueness gate so we don't show "Fastest" on the
// Recommended card (redundant); thresholds prevent micro-differences
// from triggering boasty labels.

export type CardLabel =
  | 'RECOMMENDED'
  | 'FASTEST'
  | 'FEWEST_XFERS'
  | 'LEAST_WALK'
  | 'EARLIEST';

function idOf(it: AggregatedItinerary): string {
  return itinerarySignature(it.representative);
}

export function computeLabels(
  visibleSet: AggregatedItinerary[],
): Map<string, CardLabel> {
  const labels = new Map<string, CardLabel>();
  if (visibleSet.length === 0) return labels;

  // Recommended = lowest score in visible set. Uses v2's score when
  // present (canonical ranking from the server); falls back to
  // mobile-side scoreItinerary on the v1 path.
  const byScore = [...visibleSet].sort((a, b) => bestScore(a) - bestScore(b));
  const rec = byScore[0];
  labels.set(idOf(rec), 'RECOMMENDED');

  // Fastest: must be ≥ 8% faster than Recommended.
  const fastest = [...visibleSet].sort(
    (a, b) =>
      a.representative.duration_seconds - b.representative.duration_seconds,
  )[0];
  if (fastest !== rec) {
    const speedup =
      (rec.representative.duration_seconds -
        fastest.representative.duration_seconds) /
      rec.representative.duration_seconds;
    if (speedup >= 0.08 && !labels.has(idOf(fastest))) {
      labels.set(idOf(fastest), 'FASTEST');
    }
  }

  // Fewest transfers: uniquely fewest AND fewer than Recommended.
  const minXfers = Math.min(
    ...visibleSet.map((it) => it.representative.transfers),
  );
  const fewestCandidates = visibleSet.filter(
    (it) => it.representative.transfers === minXfers,
  );
  if (
    fewestCandidates.length === 1 &&
    minXfers < rec.representative.transfers &&
    !labels.has(idOf(fewestCandidates[0]))
  ) {
    labels.set(idOf(fewestCandidates[0]), 'FEWEST_XFERS');
  }

  // Least walking: ≤ 70% of Recommended's walk and uniquely so.
  const recWalk = totalWalkSec(rec.representative);
  if (recWalk > 0) {
    const byWalk = [...visibleSet].sort(
      (a, b) =>
        totalWalkSec(a.representative) - totalWalkSec(b.representative),
    );
    const leastWalk = byWalk[0];
    const leastWalkSec = totalWalkSec(leastWalk.representative);
    const tied = visibleSet.filter(
      (it) => totalWalkSec(it.representative) === leastWalkSec,
    );
    if (
      leastWalk !== rec &&
      tied.length === 1 &&
      leastWalkSec <= 0.7 * recWalk &&
      !labels.has(idOf(leastWalk))
    ) {
      labels.set(idOf(leastWalk), 'LEAST_WALK');
    }
  }

  // Earliest arrival: ≥ 5 min earlier than Recommended.
  const byArr = [...visibleSet].sort(
    (a, b) =>
      new Date(a.representative.end_time).getTime() -
      new Date(b.representative.end_time).getTime(),
  );
  const earliest = byArr[0];
  const recArr = new Date(rec.representative.end_time).getTime();
  const earlArr = new Date(earliest.representative.end_time).getTime();
  if (
    earliest !== rec &&
    recArr - earlArr >= 5 * 60 * 1000 &&
    !labels.has(idOf(earliest))
  ) {
    labels.set(idOf(earliest), 'EARLIEST');
  }

  return labels;
}

function diversityFilter(
  sorted: AggregatedItinerary[],
  target: number,
): AggregatedItinerary[] {
  const kept: AggregatedItinerary[] = [];
  const keptTokens: Set<string>[] = [];
  for (const cand of sorted) {
    const tokens = legShapeTokens(cand.representative);
    let dominated = false;
    for (const seen of keptTokens) {
      if (jaccard(tokens, seen) >= DIVERSITY_JACCARD_THRESHOLD) {
        dominated = true;
        break;
      }
    }
    if (dominated) continue;
    kept.push(cand);
    keptTokens.push(tokens);
    if (kept.length >= target) break;
  }
  return kept;
}

function itineraryHasRail(it: Itinerary): boolean {
  for (const leg of it.legs) {
    const m = leg.mode.toUpperCase();
    if (
      m === 'RAIL' ||
      m === 'REGIONAL_RAIL' ||
      m === 'TRAIN' ||
      m === 'SUBWAY'
    ) {
      return true;
    }
  }
  return false;
}

// MOTIS V1's Pareto front prunes on (arrival, transfers, dep_time)
// only. With production-calibrated score weights (no transfer
// penalty, walk reluctance 1.75, transfer wait 1.0), bus→train
// options rank fairly against direct buses and usually survive the
// top-N. This guard is a safety net: if for some reason no rail
// option made it into the visible set, surface the best one.
function ensureRailInVisible(
  visible: AggregatedItinerary[],
  sorted: AggregatedItinerary[],
): AggregatedItinerary[] {
  if (visible.some((c) => itineraryHasRail(c.representative))) return visible;
  const railOption = sorted.find((c) => itineraryHasRail(c.representative));
  if (!railOption) return visible;
  return [...visible, railOption];
}

type ParsedParams = {
  from: { lat: number; lon: number; label: string };
  to: { lat: number; lon: number; label: string };
};

export default function ResultsScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const raw = useLocalSearchParams<{
    fromLat: string;
    fromLon: string;
    fromLabel: string;
    toLat: string;
    toLon: string;
    toLabel: string;
    time?: string;
  }>();

  const params = parseParams(raw);

  // State holds either v1 itineraries (legacy aggregation pipeline) or
  // v2 pre-aggregated cards. Discriminated union so the data fetch
  // and the selection memo can match the right branch.
  type FetchState =
    | { kind: 'v1'; itineraries: Itinerary[] }
    | { kind: 'v2'; response: PlanV2Response };
  const [fetchState, setFetchState] = useState<FetchState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [sortMode, setSortMode] = useState<SortMode>('best');
  const abortRef = useRef<AbortController | null>(null);

  // Pipeline split into "selection" (stable across sort tabs) and
  // "ordering" (per tab). v2: server already aggregated, scored,
  // tier-classified, and buffer-ranked. Mobile just slices top-N
  // (server returns the full Tier-1 set; visible cap is mobile's UX
  // call). v1: legacy aggregate → diversity → rail-ensure path.
  // Switching tabs only re-orders the selection set, never resamples.
  const selectedCards = useMemo<AggregatedItinerary[]>(() => {
    if (!fetchState) return [];
    if (fetchState.kind === 'v2') {
      return fetchState.response.cards
        .slice(0, MAX_VISIBLE_CARDS)
        .map((card) => cardToAggregated(card, fetchState.response.itineraries));
    }
    // v1 emergency rollback path.
    const grouped = aggregate(fetchState.itineraries, raw.time);
    const sortedByBest = sortByMode(grouped, 'best');
    const top = diversityFilter(sortedByBest, MAX_VISIBLE_CARDS);
    return ensureRailInVisible(top, sortedByBest);
  }, [fetchState, raw.time]);

  const visibleCards = useMemo(
    () => sortByMode(selectedCards, sortMode),
    [selectedCards, sortMode],
  );

  const cardLabels = useMemo(
    () => computeLabels(visibleCards),
    [visibleCards],
  );

  // Fetch the plan whenever the params or retry counter change. Aborts
  // any in-flight request on unmount or re-trigger. v2 path by
  // default; USE_V1 flips to legacy.
  useEffect(() => {
    if (!params) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setFetchState(null);
    setError(null);

    const req = {
      from: { lat: params.from.lat, lon: params.from.lon },
      to: { lat: params.to.lat, lon: params.to.lon },
      time: raw.time,
    };
    const fetchPromise: Promise<FetchState> = USE_V1
      ? plan(req, controller.signal).then(
          (itineraries) => ({ kind: 'v1', itineraries }) as const,
        )
      : planV2(req, controller.signal).then(
          (response) => ({ kind: 'v2', response }) as const,
        );

    fetchPromise
      .then((result) => {
        if (controller.signal.aborted) return;
        setFetchState(result);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        console.error('[results] plan failed:', err);
        setError(err instanceof Error ? err.message : 'Unknown error');
      })
      .finally(() => {
        if (abortRef.current === controller) abortRef.current = null;
      });

    return () => {
      controller.abort();
    };
    // params is derived from `raw` which is stable for a given URL; the
    // retry counter is the explicit re-fetch trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    raw.fromLat,
    raw.fromLon,
    raw.toLat,
    raw.toLon,
    raw.time,
    retryTick,
  ]);

  const onRetry = useCallback(() => setRetryTick((t) => t + 1), []);

  if (!params) {
    return (
      <View style={[styles.root, { paddingTop: insets.top }]}>
        <Header
          title="Plan a trip"
          onBack={() => router.back()}
        />
        <View style={styles.statusBox}>
          <Text style={styles.statusText}>Missing trip parameters</Text>
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <Header
        title={`${params.from.label} → ${params.to.label}`}
        onBack={() => router.back()}
      />

      {fetchState === null && !error && (
        <View style={styles.statusBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.statusText}>Finding routes…</Text>
        </View>
      )}

      {error && (
        <View style={styles.statusBox}>
          <Text style={styles.statusText}>Couldn&apos;t plan a route</Text>
          <Pressable
            onPress={onRetry}
            style={({ pressed }) => [
              styles.retryButton,
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text style={styles.retryButtonText}>Try again</Text>
          </Pressable>
        </View>
      )}

      {fetchState !== null && selectedCards.length === 0 && !error && (
        <View style={styles.statusBox}>
          <Text style={styles.statusText}>No routes found</Text>
        </View>
      )}

      {fetchState !== null && selectedCards.length > 0 && (
        <>
          <SortBar value={sortMode} onChange={setSortMode} />
          <FlatList
            style={styles.list}
            contentContainerStyle={{
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.sm,
              paddingBottom: insets.bottom + spacing.xl,
              gap: spacing.md,
            }}
            data={visibleCards}
            keyExtractor={(item, index) =>
              `${itinerarySignature(item.representative)}-${index}`
            }
            renderItem={({ item }) => (
              <ItineraryCard
                item={item}
                label={cardLabels.get(idOf(item)) ?? null}
                onPress={() =>
                  router.push({
                    pathname: '/trip',
                    params: {
                      // Pass the rep + per-leg line union to trip
                      // detail. fullLinesByLeg (uncapped, derived
                      // from card.variants) is the picker source so
                      // the rider can switch to any line in the
                      // aggregation group — including ones the list
                      // glyph capped out and showed only as "+N".
                      // Falls back to linesByLeg on the v1 path
                      // where fullLinesByLeg isn't built.
                      data: JSON.stringify({
                        rep: item.representative,
                        linesByLeg:
                          item.fullLinesByLeg ?? item.linesByLeg,
                        // Subset of linesByLeg that came from server
                        // enrichment. Trip detail's ALSO disables tap
                        // on these — they're informational ("line X
                        // also operates this corridor") with no
                        // specific upcoming variant to navigate to.
                        // v1 path: empty arrays, no-op.
                        enrichedLinesByLeg: item.enrichedLinesByLeg,
                        // Per-line agency / route_type lookup so trip-
                        // detail ALSO chips render with their OWN
                        // operator color instead of all chips
                        // inheriting the primary leg's agency. Legacy
                        // bundles without these fall back to leg
                        // agency_id at render time.
                        lineAgencyByLeg: item.lineAgencyByLeg,
                        lineRouteTypeByLeg: item.lineRouteTypeByLeg,
                        // Per-line headsign so trip-detail destination
                        // text follows the selectedLine. Same
                        // fallback pattern as the agency/route_type
                        // maps.
                        lineHeadsignByLeg: item.lineHeadsignByLeg,
                      }),
                      fromLabel: params.from.label,
                      toLabel: params.to.label,
                    },
                  })
                }
              />
            )}
          />
        </>
      )}
    </View>
  );
}

// ─── Sort bar ────────────────────────────────────────────────────────

const SORT_OPTIONS: Array<{ id: SortMode; label: string }> = [
  { id: 'best', label: 'Best' },
  { id: 'fastest', label: 'Fastest' },
  { id: 'fewest_transfers', label: 'Fewest changes' },
  { id: 'least_walking', label: 'Less walking' },
];

function SortBar({
  value,
  onChange,
}: {
  value: SortMode;
  onChange: (v: SortMode) => void;
}) {
  return (
    <View style={styles.sortBar}>
      <FlatList
        horizontal
        showsHorizontalScrollIndicator={false}
        keyExtractor={(item) => item.id}
        data={SORT_OPTIONS}
        contentContainerStyle={styles.sortBarContent}
        renderItem={({ item }) => {
          const active = item.id === value;
          return (
            <Pressable
              onPress={() => onChange(item.id)}
              style={({ pressed }) => [
                styles.sortPill,
                active && styles.sortPillActive,
                pressed && { opacity: 0.7 },
              ]}
            >
              <Text
                style={[
                  styles.sortPillText,
                  active && styles.sortPillTextActive,
                ]}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        }}
      />
    </View>
  );
}

// ─── Itinerary card ──────────────────────────────────────────────────

const LABEL_TEXT: Record<CardLabel, string> = {
  RECOMMENDED: 'Recommended',
  FASTEST: 'Fastest',
  FEWEST_XFERS: 'Fewest changes',
  LEAST_WALK: 'Less walking',
  EARLIEST: 'Earliest arrival',
};

function ItineraryCard({
  item,
  label,
  onPress,
}: {
  item: AggregatedItinerary;
  label: CardLabel | null;
  onPress: () => void;
}) {
  const itinerary = item.representative;
  const transferLabel =
    itinerary.transfers === 0
      ? null
      : itinerary.transfers === 1
      ? '1 transfer'
      : `${itinerary.transfers} transfers`;
  const includesRail = itineraryHasRail(itinerary);
  // Realtime: surface the first live transit leg's status on the card.
  const realtimeLeg = itinerary.legs.find(
    (l) => l.realtime && l.mode.toUpperCase() !== 'WALK',
  );
  const realtimeDelay = realtimeLeg
    ? delayMinutes(realtimeLeg.scheduled_start_time, realtimeLeg.start_time)
    : null;

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.card,
        pressed && { backgroundColor: colors.panelHi },
      ]}
    >
      {(label || includesRail) && (
        <View style={styles.cardBadgeRow}>
          {label && (
            <View
              style={[
                styles.cardBadge,
                label === 'RECOMMENDED' && styles.cardBadgeRecommended,
              ]}
            >
              <Text
                style={[
                  styles.cardBadgeText,
                  label === 'RECOMMENDED' && styles.cardBadgeTextRecommended,
                ]}
              >
                {LABEL_TEXT[label]}
              </Text>
            </View>
          )}
          {includesRail && (
            <View style={styles.cardBadgeTrain}>
              <ModeIcon kind="rail" size={12} color="#0a0a0a" />
              <Text style={styles.cardBadgeTrainText}>Train</Text>
            </View>
          )}
        </View>
      )}
      <View style={styles.cardTop}>
        <View style={styles.cardTopMain}>
          <Text style={styles.duration}>
            {formatDuration(itinerary.duration_seconds)}
          </Text>
          <Text style={styles.timeRange}>
            {formatTimeRange(itinerary.start_time, itinerary.end_time)}
          </Text>
          {realtimeLeg && (
            <View style={styles.liveRow}>
              <LiveDot size={7} />
              <Text
                style={[
                  styles.liveText,
                  realtimeDelay != null &&
                    realtimeDelay > 0 && { color: colors.warn },
                ]}
              >
                {formatDelay(realtimeDelay) ?? 'Live'}
              </Text>
            </View>
          )}
          {transferLabel && (
            <Text style={styles.transfers}>{transferLabel}</Text>
          )}
        </View>
        <Chevron size={16} />
      </View>

      <LegStrip
        legs={itinerary.legs}
        linesByLeg={item.linesByLeg}
        lineInfosByLeg={item.lineInfosByLeg}
        truncatedByLeg={item.truncatedByLeg}
      />
    </Pressable>
  );
}

// ─── Leg stripline ───────────────────────────────────────────────────

function LegStrip({
  legs,
  linesByLeg,
  lineInfosByLeg,
  truncatedByLeg,
}: {
  legs: PlanLeg[];
  linesByLeg: string[][];
  lineInfosByLeg: PlanCardLineInfo[][];
  truncatedByLeg?: number[];
}) {
  return (
    <View style={styles.legStrip}>
      {legs.map((leg, i) => (
        <View key={i} style={styles.legGroup}>
          <LegGlyph
            leg={leg}
            lines={linesByLeg[i] ?? []}
            lineInfos={lineInfosByLeg[i] ?? []}
            truncatedCount={truncatedByLeg?.[i] ?? 0}
          />
          {i < legs.length - 1 && <Text style={styles.legSeparator}>›</Text>}
        </View>
      ))}
    </View>
  );
}

// MoT rail routes have empty route_short_name and a long route_long_name
// like "Herzliya-Herzliya<->Jerusalem/Yitzhak Navon-Jerusalem", which
// MOTIS surfaces as the routeShortName. A line "name" is presentable
// only if it's short enough to fit a pill (route numbers are 1-4
// digits + optional letter).
function isPresentableLine(line: string): boolean {
  return line.length <= 6;
}

// Mode-string → glyph kind. Used as the FALLBACK rendering path for
// transit legs that have no presentable route_short_name (typically
// rail with the long Hebrew descriptive name MOTIS surfaces). Stays
// here as the leg-level mode dispatch; LineInfo-driven shape (per
// route_type) lives in shapeForRouteType inside LineBadge.
function glyphKindForMode(mode: string): 'bus' | 'rail' | 'lightRail' {
  const m = mode.toUpperCase();
  if (m === 'RAIL' || m === 'REGIONAL_RAIL' || m === 'TRAIN' || m === 'SUBWAY') {
    return 'rail';
  }
  if (m === 'TRAM' || m === 'LIGHT_RAIL') return 'lightRail';
  return 'bus';
}

function LegGlyph({
  leg,
  lines,
  lineInfos,
  truncatedCount = 0,
}: {
  leg: PlanLeg;
  lines: string[];
  lineInfos: PlanCardLineInfo[];
  truncatedCount?: number;
}) {
  const mode = leg.mode.toUpperCase();

  if (mode === 'WALK') {
    return (
      <View style={styles.walkGlyph}>
        <ModeIcon kind="walk" size={16} color={colors.textDim} />
      </View>
    );
  }

  // Train (route_type === 2) — render IsraelRailLogo + alighting station
  // name on the routes page, in place of a colored pill. Captures
  // "where this train is going" without forcing the rider to read the
  // long Hebrew route_long_name MOTIS surfaces as route_short_name.
  // route_type comes from either the leg directly (Phase 2 enrichment)
  // or any of the slot's lineInfos (defensive — agency_id/route_type
  // can be missing on the leg if trip→route resolution failed but the
  // slot.lines were enriched). Trip detail keeps RailModeBadge; this
  // change is routes-page-only.
  const isTrain =
    leg.route_type === 2 ||
    lineInfos.some((li) => li.route_type === 2);
  if (isTrain) {
    return <TrainGlyph destination={leg.to.name} />;
  }

  const presentable = lines.filter(isPresentableLine);
  // Build short_name → LineInfo map for the presentable subset, so the
  // single-line badge can pull agency_id + route_type even when the
  // displayed line index doesn't directly match the lineInfos index.
  const presentableInfos = presentable
    .map((sn) => lineInfos.find((li) => li.route_short_name === sn))
    .filter((li): li is PlanCardLineInfo => li != null);

  // Single-line glyph + no truncation: render the operator-colored badge
  // directly. truncatedCount > 0 routes through MultiLineBadge so the
  // "+N" indicator has somewhere to live.
  if (presentable.length === 1 && truncatedCount === 0) {
    const info = presentableInfos[0];
    return (
      <LineBadge
        route_short_name={presentable[0]}
        agency_id={info?.agency_id ?? leg.agency_id}
        route_type={info?.route_type ?? leg.route_type}
        size={22}
      />
    );
  }
  if (presentable.length >= 1) {
    return (
      <MultiLineBadge
        lines={presentable}
        lineInfos={presentableInfos}
        truncatedCount={truncatedCount}
      />
    );
  }

  // No usable line label — render the mode glyph. For heavy rail use
  // the operator's mark on a white chip (matches the Trip Detail
  // RailModeBadge); tram/light-rail and bus keep the generic icon.
  const kind = glyphKindForMode(mode);
  if (kind === 'rail') {
    return (
      <View style={[styles.railGlyph]}>
        <IsraelRailLogo
          width={20}
          height={10}
          color={getOperatorBrand('2')?.color ?? '#21236a'}
        />
      </View>
    );
  }
  const bg = kind === 'lightRail' ? '#ff6a3d' : 'rgba(255,255,255,0.05)';
  return (
    <View style={[styles.walkGlyph, { backgroundColor: bg }]}>
      <ModeIcon kind={kind} size={16} color={kind === 'bus' ? colors.text : '#0a0a0a'} />
    </View>
  );
}

// Train (route_type === 2) glyph for the routes-page card list.
// Renders the operator (Israel Railways) mark on a white chip plus
// the alighting station name — riders parse "where the train ends up"
// faster from the station name than from a pill with the long Hebrew
// route_long_name MOTIS substitutes when the feed has no short_name.
// Trip detail keeps the existing RailModeBadge primitive (icon
// without inline destination — the destination has its own row in
// the leg detail card).
const TRAIN_DEST_MAX_WIDTH = 110;

function TrainGlyph({ destination }: { destination?: string }) {
  const railColor = getOperatorBrand('2')?.color ?? '#21236a';
  return (
    <View style={styles.trainGlyph}>
      <IsraelRailLogo width={20} height={10} color={railColor} />
      {destination ? (
        <Text
          style={styles.trainGlyphDest}
          numberOfLines={1}
          ellipsizeMode="tail"
        >
          {destination}
        </Text>
      ) : null}
    </View>
  );
}

// Multi-line slot rendering — operator-color rules:
//   - All LineInfos share one agency_id → use that operator's color.
//   - LineInfos span multiple agencies → grey (preserves "unclear
//     which operator" semantics).
//   - Any LineInfo missing agency_id → grey (fail-safe).
//   - lineInfos empty (v1 path or shape mismatch) → grey.
// The shape (rail-pill vs bus-rect) follows the dominant route_type
// in the slot via shapeForRouteType. Mixed route_types are rare in
// practice (a slot is one transit-leg position, riders board one mode
// at a time); when they do happen, we use the first LineInfo's
// route_type.
const MULTI_GREY_BG = '#6b7280';
const MULTI_GREY_TEXT = '#0a0a0a';

function MultiLineBadge({
  lines,
  lineInfos,
  truncatedCount = 0,
}: {
  lines: string[];
  lineInfos: PlanCardLineInfo[];
  truncatedCount?: number;
}) {
  // Same-agency check: all LineInfos must have the same non-empty
  // agency_id. If any is missing or differs, fall through to grey.
  const agencyIds = new Set(lineInfos.map((li) => li.agency_id).filter(Boolean));
  const allSameAgency =
    lineInfos.length > 0 &&
    lineInfos.length === lines.length &&
    agencyIds.size === 1;
  const brand = allSameAgency
    ? getOperatorBrand(Array.from(agencyIds)[0])
    : null;
  const bg = brand?.color ?? MULTI_GREY_BG;
  const textColor = brand?.text_color ?? MULTI_GREY_TEXT;

  // truncatedCount > 0 means the server's slot cap dropped this many
  // lower-frequency lines from display. Render "+N" so the rider knows
  // the card aggregates more options than the glyph shows; trip detail
  // surfaces all of them in the ALSO picker.
  const label =
    truncatedCount > 0
      ? `${lines.join('/')}+${truncatedCount}`
      : lines.join('/');
  // Shape from the dominant route_type (first LineInfo with one).
  const dominantRouteType = lineInfos.find((li) => li.route_type != null)
    ?.route_type;
  const isRail = shapeForRouteType(dominantRouteType) === 'rail';
  return (
    <View
      style={[
        styles.multiBadge,
        {
          backgroundColor: bg,
          borderRadius: isRail ? 999 : styles.multiBadge.borderRadius ?? 6,
        },
      ]}
    >
      <Text style={[styles.multiBadgeText, { color: textColor }]}>{label}</Text>
    </View>
  );
}

// ─── Header ──────────────────────────────────────────────────────────

function Header({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <View style={styles.header}>
      <Pressable
        onPress={onBack}
        hitSlop={12}
        style={({ pressed }) => [
          styles.backButton,
          pressed && { opacity: 0.6 },
        ]}
      >
        <Svg width={22} height={22} viewBox="0 0 24 24" fill="none">
          <Path
            d="M15 18 L9 12 L15 6"
            stroke={colors.text}
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </Svg>
      </Pressable>
      <Text style={styles.headerTitle} numberOfLines={1}>
        {title}
      </Text>
      <View style={styles.backButton} />
    </View>
  );
}

// ─── Helpers ─────────────────────────────────────────────────────────

function parseParams(raw: {
  fromLat?: string;
  fromLon?: string;
  fromLabel?: string;
  toLat?: string;
  toLon?: string;
  toLabel?: string;
}): ParsedParams | null {
  const fromLat = parseFloat(raw.fromLat ?? '');
  const fromLon = parseFloat(raw.fromLon ?? '');
  const toLat = parseFloat(raw.toLat ?? '');
  const toLon = parseFloat(raw.toLon ?? '');
  if (
    !Number.isFinite(fromLat) ||
    !Number.isFinite(fromLon) ||
    !Number.isFinite(toLat) ||
    !Number.isFinite(toLon)
  ) {
    return null;
  }
  return {
    from: { lat: fromLat, lon: fromLon, label: raw.fromLabel ?? 'From' },
    to: { lat: toLat, lon: toLon, label: raw.toLabel ?? 'To' },
  };
}

// ─── Styles ──────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  backButton: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    flex: 1,
    textAlign: 'center',
    ...typography.bodyEmphasis,
    color: colors.text,
    paddingHorizontal: spacing.sm,
  },

  // List + states
  list: {
    flex: 1,
  },
  statusBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.xl,
  },
  statusText: {
    ...typography.caption,
    color: colors.textDim,
    textAlign: 'center',
  },
  retryButton: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.lg,
    borderRadius: radii.sm,
    backgroundColor: colors.accentDim,
  },
  retryButtonText: {
    ...typography.bodyEmphasis,
    fontSize: 13,
    color: colors.accent,
  },

  // Sort bar
  sortBar: {
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
  },
  sortBarContent: {
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  sortPill: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
  },
  sortPillActive: {
    backgroundColor: colors.accentDim,
    borderColor: colors.accent,
  },
  sortPillText: {
    ...typography.bodyEmphasis,
    fontSize: 13,
    color: colors.textDim,
  },
  sortPillTextActive: {
    color: colors.accent,
  },

  // Card
  card: {
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    padding: spacing.lg,
    gap: spacing.md,
  },
  cardBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  cardBadge: {
    alignSelf: 'flex-start',
    paddingVertical: 3,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.sm,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.borderHi,
  },
  cardBadgeTrain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 3,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.sm,
    backgroundColor: '#3d8bff',
  },
  cardBadgeTrainText: {
    color: '#0a0a0a',
    fontSize: 10.5,
    fontWeight: '700',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
    includeFontPadding: false,
  },
  cardBadgeRecommended: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  cardBadgeText: {
    ...typography.tiny,
    fontSize: 10.5,
    fontWeight: '600',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
    color: colors.textDim,
  },
  cardBadgeTextRecommended: {
    color: '#0a0a0a',
  },
  cardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  cardTopMain: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  duration: {
    ...typography.monoLarge,
    color: colors.text,
  },
  timeRange: {
    ...typography.caption,
    color: colors.textDim,
  },
  liveRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 3,
  },
  liveText: {
    ...typography.tiny,
    color: colors.ok,
    fontWeight: '600',
  },
  transfers: {
    ...typography.tiny,
    color: colors.textMute,
  },

  // Leg stripline
  legStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  legGroup: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  walkGlyph: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: 'rgba(255,255,255,0.05)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  railGlyph: {
    minWidth: 28,
    height: 22,
    paddingHorizontal: 4,
    borderRadius: 6,
    backgroundColor: '#f5f4f2',
    alignItems: 'center',
    justifyContent: 'center',
  },
  trainGlyph: {
    height: 22,
    paddingHorizontal: 6,
    borderRadius: 6,
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 6,
  },
  trainGlyphDest: {
    color: '#000000',
    fontWeight: '700',
    fontSize: 11,
    letterSpacing: -0.16,
    includeFontPadding: false,
    maxWidth: TRAIN_DEST_MAX_WIDTH,
  },
  legSeparator: {
    ...typography.caption,
    color: colors.textMute,
    marginHorizontal: spacing.xs,
  },
  multiBadge: {
    minWidth: 22,
    height: 22,
    paddingHorizontal: 7,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  multiBadgeText: {
    color: '#0a0a0a',
    fontWeight: '700',
    fontSize: 11,
    letterSpacing: -0.16,
    includeFontPadding: false,
  },
});
