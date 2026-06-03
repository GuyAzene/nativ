// HTTP client for the Nativ Hono API.
// Shapes mirror what the API actually returns today (snake_case, wrapped).
// `lines` on NearbyStop and `minutes_until` on Departure aren't returned by
// the API yet — the Home screen derives both client-side.

const BASE_URL = process.env.EXPO_PUBLIC_API_URL;
if (!BASE_URL) {
  throw new Error('EXPO_PUBLIC_API_URL is not set');
}
// Temporary: surface which API base the bundle actually compiled with, so a
// stale EXPO_PUBLIC_API_URL (cached bundle) is obvious in the logs.
console.log('[api] BASE_URL =', BASE_URL);

const DEFAULT_TIMEOUT_MS = 10_000;

export type NearbyStop = {
  stop_id: string;
  stop_code: string | null;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
  // COALESCE(parent_station, stop_id) — every stop is its own parent
  // when no SYN_ or native parent exists. Always present. Phase 2
  // plumbing; aggregation consumers land in Phase 3+.
  parent_station: string;
  // Postgres returns the rounded numeric as a string; parse before use.
  distance_m: string;
};

type NearbyStopsResponse = {
  realtime: boolean;
  count: number;
  stops: NearbyStop[];
};

export type UpcomingDeparture = {
  trip_id: string;
  // "HH:MM:SS" in Asia/Jerusalem; may exceed 24h for the GTFS service day.
  departure_time: string;
  route_short_name: string | null;
  route_long_name: string | null;
  route_type: number | null;
  // GTFS agency_id of the operating agency. Drives operator-color
  // rendering on home screen badges (Phase 4 of operator-color system).
  // Nullable for parity with route_short_name — both come from the
  // same routes-table join and the API may surface nulls in edge cases.
  agency_id: string | null;
  trip_headsign: string | null;
  direction_id: number | null;
  // Realtime (from the SIRI bridge, merged by trip_id). When realtime is
  // true, predicted_arrival_time (ISO 8601) is the live predicted time at
  // this stop; otherwise the static departure_time stands.
  realtime?: boolean;
  predicted_arrival_time?: string;
};

type UpcomingResponse = {
  realtime: boolean;
  stop_id: string;
  window_minutes: number;
  count: number;
  departures: UpcomingDeparture[];
};

async function request<T>(path: string, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

  // If the caller passed their own signal, abort the inner controller too.
  const onCallerAbort = () => controller.abort();
  signal?.addEventListener('abort', onCallerAbort);

  try {
    const res = await fetch(`${BASE_URL}${path}`, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`${res.status} ${res.statusText} for ${path}`);
    }
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Request timed out: ${path}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

export async function fetchNearbyStops(
  lat: number,
  lon: number,
  radius: number,
  signal?: AbortSignal,
): Promise<NearbyStop[]> {
  const params = new URLSearchParams({
    lat: String(lat),
    lon: String(lon),
    radius: String(radius),
  });
  const data = await request<NearbyStopsResponse>(`/stops?${params}`, signal);
  return data.stops;
}

type UpcomingOpts = {
  minutes?: number;
  limit?: number;
};

export async function fetchUpcoming(
  stopId: string,
  opts: UpcomingOpts = {},
  signal?: AbortSignal,
): Promise<UpcomingDeparture[]> {
  const params = new URLSearchParams({
    minutes: String(opts.minutes ?? 60),
    // Pull a wide slice so rare lines aren't crowded out by frequent ones
    // (e.g. line 5 alone runs 8x in 60 min at central Tel Aviv stops).
    // The Home screen groups these client-side, keeping at most 3 per line.
    limit: String(opts.limit ?? 50),
  });
  const data = await request<UpcomingResponse>(
    `/stops/${encodeURIComponent(stopId)}/upcoming?${params}`,
    signal,
  );
  return data.departures;
}

// ─── /geocode ────────────────────────────────────────────────────────

export type GeocodeResultType =
  | 'stop'
  | 'address'
  | 'place'
  | 'region'
  | 'unknown';

export type GeocodeResult = {
  id: string;
  type: GeocodeResultType;
  name: string;
  description?: string;
  lat: number;
  lon: number;
};

type GeocodeResponse = {
  count: number;
  results: GeocodeResult[];
};

export async function geocode(
  text: string,
  bias?: { lat: number; lon: number },
  signal?: AbortSignal,
): Promise<GeocodeResult[]> {
  const params = new URLSearchParams({ text });
  if (bias) {
    params.set('lat', String(bias.lat));
    params.set('lon', String(bias.lon));
  }
  const data = await request<GeocodeResponse>(`/geocode?${params}`, signal);
  return data.results;
}

// ─── /plan ───────────────────────────────────────────────────────────

export type PlanRequest = {
  from: { lat: number; lon: number };
  to: { lat: number; lon: number };
  time?: string;
  arriveBy?: boolean;
};

export type IntermediateStop = {
  stop_id: string;
  stop_name: string;
  // GTFS "HH:MM:SS" in Asia/Jerusalem; HH may exceed 24 for the rolling
  // service day.
  arrival_time: string;
  departure_time: string;
};

// Endpoint of a leg. parent_station is COALESCE(parent_station, stop_id)
// when the endpoint resolves to a known stop. stop_code is the
// rider-visible "station number" printed on the physical bus-stop sign
// (MoT GTFS populates it separately from stop_id). Endpoints without
// stop_id (raw start/end coords on terminal walk legs) carry no
// parent_station or stop_code.
export type PlanLegEndpoint = {
  name: string;
  lat: number;
  lon: number;
  stop_id?: string;
  parent_station?: string;
  stop_code?: string;
};

export type PlanLeg = {
  mode: string;
  from: PlanLegEndpoint;
  to: PlanLegEndpoint;
  start_time: string;
  end_time: string;
  duration_seconds: number;
  distance_m?: number;
  route_short_name?: string;
  route_long_name?: string;
  headsign?: string;
  // GTFS agency_id and route_type, server-enriched alongside route_id.
  // Drive operator-color rendering on trip detail badges + timeline
  // accent. Optional for parity with route_short_name — both come from
  // the same routes-table join and the API surfaces nulls in edge
  // cases (synth legs, deferred trip resolution).
  agency_id?: string;
  route_type?: number;
  // Every line that physically serves the same (from_stop → to_stop) hop
  // on the trip's date — server-enriched. MOTIS picked one, but the
  // others are interchangeable alternatives the user could take.
  alternate_lines?: string[];
  // Stops the trip serves between board and alight (exclusive).
  // Server-enriched from stop_times.
  intermediate_stops?: IntermediateStop[];
  // Realtime (from MOTIS GTFS-RT). When realtime is true, start_time /
  // end_time are live predictions and scheduled_start_time /
  // scheduled_end_time are the static-schedule times, so the UI can show
  // the delay. Unset on synthesizer legs (schedule-based).
  realtime?: boolean;
  scheduled_start_time?: string;
  scheduled_end_time?: string;
};

export type Itinerary = {
  duration_seconds: number;
  start_time: string;
  end_time: string;
  transfers: number;
  legs: PlanLeg[];
};

type PlanResponse = {
  realtime: boolean;
  count: number;
  itineraries: Itinerary[];
};

// ─── /plan v2 (boarding-strategy aggregation) ────────────────────────
//
// Server-side rebuild Phases 3-7. Cards are pre-aggregated, scored,
// tier-classified, and buffer-ranked. Mobile just consumes — no
// client-side aggregation, distance-merge, diversity, or rail-ensure
// needed (server's parent_station-keyed groups + tier system handle
// all of those concerns deterministically).
//
// The v1 PlanResponse (above) stays alive for emergency rollback —
// the server still answers v1 by default, so flipping
// `EXPO_PUBLIC_USE_PIPELINE_V1=true` (or the const flag in
// results.tsx) restores the old path immediately, no server change.

export type PlanCardLineInfo = {
  route_short_name: string;
  // Multiple route_ids may co-aggregate under one short_name when the
  // feed has unrelated routes sharing names (the documented "32"/"47"
  // pattern). Display is by short_name; identity is by route_id.
  route_ids: string[];
  // Combined headway across this line's route_ids via 1/sum(1/h_i).
  // null when no route_id has data.
  headway_seconds: number | null;
  // GTFS operator + route_type. Phase 2 of operator-color system.
  // Drive operator-color rendering on routes-page card slot badges.
  agency_id: string;
  route_type: number;
  // Representative trip_headsign for this line ("city_terminal"
  // format from the MoT feed). Drives destination text on trip-
  // detail's leg header so it follows the rider's selected line.
  // null when neither MOTIS nor enrichment surfaced one.
  headsign: string | null;
  // Diagnostic-only marker: "enriched" when the line was added by the
  // post-aggregate Postgres enrichment pass (server-side enrich.ts).
  source?: 'enriched';
};

export type PlanCardSlot = {
  // Mode of this transit slot — BUS/RAIL/REGIONAL_RAIL/etc.
  mode: string;
  // Up to FIRST_LEG_UNION_CAP=3 (first slot) or CONNECTOR_UNION_CAP=3
  // (subsequent slots) lines. Sorted numeric-first then lexical.
  lines: PlanCardLineInfo[];
  // Lines beyond the cap surface as "+N more" in trip detail.
  truncated_count: number;
};

export type PlanCardVariant = {
  // Index into PlanV2Response.itineraries — points to the underlying
  // Itinerary for this specific departure. Lets trip detail show the
  // rider "next departure 14:02, then 14:14, then 14:26" and pick.
  itinerary_idx: number;
  // Ordered route_short_names per transit slot for this variant.
  transit_lines: string[];
};

export type PlanCardScoreBreakdown = {
  initial_wait: number;
  walk: number;
  in_vehicle: number;
  wait_at_stop: number;
  transfer_wait: number;
  transfer_penalty: number;
  transit_leg_count: number;
  transfer_count: number;
};

export type PlanCardTier = 1 | 2 | 3;

export type PlanCardTierReason =
  | "proximity_violation"
  | "depart_cutoff_exceeded"
  | "transfer_ceiling_exceeded"
  | "default";

export type PlanCard = {
  // Composite group identity. Format:
  // "<from1>|<to1>|<from2>|<to2>|...#<mode_pattern>". Two cards
  // share a group_key iff they traverse the same physical sequence
  // of (parent_station, mode) pairs.
  group_key: string;
  // First and last endpoints of the transit-endpoint sequence.
  boarding_parent: string;
  alighting_parent: string;
  mode_pattern: string;
  // Index into PlanV2Response.itineraries — the "shown" representative.
  representative_idx: number;
  // One slot per transit leg in mode_pattern. transit_slots[0] is the
  // first-leg slot (where pre-trip wait cost lives).
  transit_slots: PlanCardSlot[];
  // Combined effective headway for the FIRST-leg slot.
  effective_headway_seconds: number | null;
  displayed_time: string;
  variants: PlanCardVariant[];
  // Phase 4 score (lower = better; cards arrive sorted ascending).
  score: number;
  score_breakdown: PlanCardScoreBreakdown;
  // Phase 5 tier classification + Phase 6 buffer adjustment.
  tier: PlanCardTier;
  tier_reason: PlanCardTierReason;
  buffer_adjustment: number;
  buffer_seconds: number | null;
  effective_savings_seconds: number | null;
  best_simpler_alt_group_key: string | null;
};

export type PlanV2Diagnostics = {
  input_itineraries_count: number;
  walk_only_card_count: number;
  transit_groups_count: number;
  cards_after_grouping: number;
  cards_after_collapse: number;
  cards_emitted: number;
  merged_in_collapse: number;
  tier_counts: { tier_1: number; tier_2: number; tier_3: number };
  fallback_active: boolean;
  buffer_adjusted_count: number;
  proximity_violations: Array<{
    card_idx: number;
    group_key: string;
    distance_m: number;
  }>;
};

export type PlanV2Response = {
  realtime: boolean;
  pipeline: "v2";
  count: number;
  cards: PlanCard[];
  // Source itineraries — variants[].itinerary_idx and
  // representative_idx index into this array.
  itineraries: Itinerary[];
  diagnostics: PlanV2Diagnostics;
};

// ─── Generalized-cost itinerary scoring ──────────────────────────────
//
// Calibrated to production OTP2 deployments (HSL Helsinki, Entur
// Norway, Trimet Portland, Conveyal R5) — not the academic Wardman
// 2.0× walking penalty, which causes the planner to hide obvious
// bus→walk→train interchanges. Real apps under-penalise walking and
// drop the per-transfer flat penalty entirely.
//
// Sources:
//   - HSL router-config (OTP2):  walkReluctance=1.75, transferPenalty=0,
//     transferSlack=120s, waitReluctance=0.95
//   - Entur router-config:       walkReluctance=4.0 (regional bias),
//     transferPenalty=0, transferSlack=120s
//   - Trimet (OpenTransitTools): walkReluctance=1.75, transferPenalty=0,
//     transferSlack=180s, waitReluctance=0.9
//   - OTP2 defaults:             walkReluctance=2.0 (legacy) / 4.0 (current),
//     transferPenalty=0, boardSlack=0, alightSlack=0
//
// We pick the urban-cluster end of the spectrum (Helsinki/Trimet/Tel
// Aviv-like cities), not Entur's regional setting, since most queries
// are inner-metro.

const SCORE_WEIGHTS = {
  IN_VEHICLE: 1.0,
  // 1.75 matches HSL + Trimet production. The previous 2.0 made a
  // 200m walk into a 6-min IVT-equivalent on top of the actual walk
  // time, which was the root cause of "bus→train hidden by direct
  // bus" — even when the bus→train arrives at almost the same time.
  WALK: 1.75,
  // INITIAL_WAIT > TRANSFER_WAIT inverts the classic Wardman ordering
  // (anxious-mid-trip-wait dominates) for a context-specific reason:
  // Israeli rail is scheduled, predictable, and the platform shows the
  // next departure — once a rider has committed, sitting on a platform
  // is less anxious than sitting at home before leaving. Pre-trip wait
  // is what carries the cost.
  //
  // No production OTP2 deployment uses split scalar INITIAL/TRANSFER
  // weights (waitAtBeginningFactor was deprecated in OTP2: "Removed in
  // OTP 2, the timetable-view replaces this functionality"). Surveyed
  // single-scalar `waitReluctance` values: Skånetrafiken 0.175,
  // Baden-Württemberg 0.4, Camsys 0.7, Trimet 0.9, stadtnavi 0.95,
  // HSL kela 0.99, Entur 1.0. HSL's production digitransit setup
  // additionally adds `walkBoardCost = 540s` flat — a 9-min IVT-
  // equivalent penalty per boarding event. That flat top-up is the
  // production analogue for the spirit of "initial board is meaningfully
  // more expensive than transfer dwell"; we encode the same idea more
  // simply via the 1.0 / 0.7 split here. If/when this needs more nuance,
  // port HSL's flat boardCost.
  INITIAL_WAIT: 1.0,
  TRANSFER_WAIT: 0.7,
  // 0 matches every operational OTP2 deployment in the research
  // (HSL, Entur, Trimet all run transferPenalty=0). The previous 360s
  // (6 min flat) was a self-inflicted bias that pushed every
  // transfer-using route below every direct route, regardless of how
  // smooth the actual transfer was.
  TRANSFER_PENALTY: 0,
} as const;

// Mode factor on IVT — slight rail bias in line with HSL (rail=0.95)
// and Entur (transitReluctanceForMode RAIL=0.85). 0.85 is the median
// of those production values; lower values would over-prefer rail.
const MODE_FACTOR: Record<string, number> = {
  RAIL: 0.85,
  REGIONAL_RAIL: 0.85,
  TRAIN: 0.85,
  SUBWAY: 0.85,
  TRAM: 0.95,
  LIGHT_RAIL: 0.95,
  BUS: 1.0,
};

// Returns a generalized-cost score in seconds-equivalent. Lower is
// better. Reads Date.now() so initial-wait penalty reflects "minutes
// from now until the route departs".
export function scoreItinerary(it: Itinerary): number {
  let score = 0;

  // Initial wait — the time the user has to kill before this route's
  // first leg leaves. Sooner-leaving routes win, all else equal. The
  // long-wait kink that used to live here is gone — production
  // deployments don't ship anything like it, and the depart-delay
  // window in results.tsx (60 min) already prevents the absurd-wait
  // synth bug case from making it onto the screen.
  const initialWaitSec = Math.max(
    0,
    (new Date(it.start_time).getTime() - Date.now()) / 1000,
  );
  score += initialWaitSec * SCORE_WEIGHTS.INITIAL_WAIT;

  for (let i = 0; i < it.legs.length; i++) {
    const leg = it.legs[i];
    const mode = leg.mode.toUpperCase();

    if (mode === 'WALK') {
      score += leg.duration_seconds * SCORE_WEIGHTS.WALK;
    } else {
      const factor = MODE_FACTOR[mode] ?? 1.0;
      score += leg.duration_seconds * SCORE_WEIGHTS.IN_VEHICLE * factor;
    }

    // Mid-trip transfer wait: the dwell at a transfer stop between
    // this leg's arrival and the next leg's departure.
    const next = it.legs[i + 1];
    if (next) {
      const gapSec =
        (new Date(next.start_time).getTime() -
          new Date(leg.end_time).getTime()) /
        1000;
      if (gapSec > 0) {
        score += gapSec * SCORE_WEIGHTS.TRANSFER_WAIT;
      }
    }
  }

  // Flat per-transfer penalty — the perceived overhead of changing
  // vehicles (boarding, finding the next platform/stop) on top of the
  // raw wait time. Pushes a 2-transfer route below a slightly-slower
  // 1-transfer route, which is the requested behavior.
  score += it.transfers * SCORE_WEIGHTS.TRANSFER_PENALTY;

  return score;
}

// /plan is POST so it can't share the GET-only `request()` helper. Same
// timeout + caller-signal plumbing pattern as `request`.
export async function plan(
  req: PlanRequest,
  signal?: AbortSignal,
): Promise<Itinerary[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  signal?.addEventListener('abort', onCallerAbort);

  try {
    const res = await fetch(`${BASE_URL}/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`${res.status} ${res.statusText} for /plan`);
    }
    const data = (await res.json()) as PlanResponse;
    return data.itineraries;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Request timed out: /plan');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

// v2 client. Calls /plan?pipeline=v2 and returns the full envelope —
// cards + source itineraries (for trip-detail variant lookup) +
// diagnostics. Mobile's results screen consumes cards directly; the
// server has already done aggregation, scoring, tier classification,
// and buffer ranking.
export async function planV2(
  req: PlanRequest,
  signal?: AbortSignal,
): Promise<PlanV2Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  signal?.addEventListener('abort', onCallerAbort);

  // OTP2 is the primary router (POST /plan/otp2 — Spiess-Florian bundle layer,
  // emits the same PlanV2 shape via the server-side adapter). MOTIS
  // (/plan?pipeline=v2) is the secondary fallback if OTP errors out.
  const post = async (path: string): Promise<PlanV2Response> => {
    const res = await fetch(`${BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`${res.status} ${res.statusText} for ${path}`);
    }
    return (await res.json()) as PlanV2Response;
  };

  try {
    try {
      return await post('/plan/otp2');
    } catch (otpErr) {
      // Don't fall back on a caller/timeout abort — only on a real OTP failure.
      if (controller.signal.aborted) throw otpErr;
      console.warn('[api] /plan/otp2 failed, falling back to MOTIS v2:', otpErr);
      return await post('/plan?pipeline=v2');
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Request timed out: /plan');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

// ─── Time helpers (Asia/Jerusalem) ────────────────────────────────────

function parseHmsSeconds(t: string): number {
  const [h, m, s] = t.split(':').map(Number);
  return h * 3600 + m * 60 + (s ?? 0);
}

function nowSecondsInJerusalem(): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get('hour') * 3600 + get('minute') * 60 + get('second');
}

// Computes whole minutes until a "HH:MM:SS" departure_time, in
// Asia/Jerusalem. Clamps negatives to 0 so a slightly-stale "after now"
// row from the API still renders sensibly.
export function minutesUntil(departureTime: string): number {
  const dep = parseHmsSeconds(departureTime);
  const now = nowSecondsInJerusalem();
  return Math.max(0, Math.round((dep - now) / 60));
}
