// HTTP client for the Nativ Hono API.
// Shapes mirror what the API actually returns today (snake_case, wrapped).
// `lines` on NearbyStop and `minutes_until` on Departure aren't returned by
// the API yet — the Home screen derives both client-side.

const BASE_URL = process.env.EXPO_PUBLIC_API_URL;
if (!BASE_URL) {
  throw new Error('EXPO_PUBLIC_API_URL is not set');
}

const DEFAULT_TIMEOUT_MS = 10_000;

export type NearbyStop = {
  stop_id: string;
  stop_code: string | null;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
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
  trip_headsign: string | null;
  direction_id: number | null;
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

export type PlanLeg = {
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
  // Every line that physically serves the same (from_stop → to_stop) hop
  // on the trip's date — server-enriched. MOTIS picked one, but the
  // others are interchangeable alternatives the user could take.
  alternate_lines?: string[];
  // Stops the trip serves between board and alight (exclusive).
  // Server-enriched from stop_times.
  intermediate_stops?: IntermediateStop[];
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

// ─── Generalized-cost itinerary scoring ──────────────────────────────
//
// Sort-order quality model based on transit-economics literature:
//   - Wardman (2004), "Public transport values of time"
//   - TCRP Report 165 ch. 4 (Transit Capacity and QoS Manual)
//   - Iseki & Taylor (2009), "Not all transfers are created equal"
//   - OpenTripPlanner 2 RouteRequest defaults
//
// All weights are multipliers on seconds of in-vehicle time (the
// baseline). Out-of-vehicle time consistently values at ~2× IVT in the
// meta-analyses; transfer wait is penalized harder than initial wait
// because it introduces uncertainty mid-trip. The flat per-transfer
// penalty (5 min equivalent) on top of the wait multiplier captures the
// real-world reluctance to change vehicles even when the schedule looks
// tight on paper — the user's stated requirement.

const SCORE_WEIGHTS = {
  IN_VEHICLE: 1.0,
  WALK: 2.0, // Wardman 2004 / OTP default walkReluctance=2.0
  INITIAL_WAIT: 1.8, // Elgar & Bekhor 2004 — Israeli riders penalize wait above UK norm
  TRANSFER_WAIT: 2.5, // Wardman 2004
  TRANSFER_PENALTY: 360, // 6 min flat per transfer (Israeli context, TCRP-derived)
  // Anti-long-wait kink: itineraries with absurd initial waits (e.g.,
  // synth bug or MOTIS Pareto edge case producing a 4h card) get
  // demoted hard. Linear past 20 min, compounding past 60 min. This is
  // what kills the "Line 62 4-hour" symptom in ranking.
  LONG_WAIT_KINK_AFTER_SEC: 1200, // 20 min
  LONG_WAIT_COMPOUND_AFTER_SEC: 3600, // 60 min
} as const;

// Mode factor on IVT — Israeli evidence (Elgar & Bekhor 2004 Tel Aviv;
// rail ridership growth 1990s–2010s) shows stronger rail preference
// than UK norms.
const MODE_FACTOR: Record<string, number> = {
  RAIL: 0.75,
  // MOTIS uses REGIONAL_RAIL for the Israeli heavy-rail lines —
  // without this entry the score function would treat trains as
  // buses (factor 1.0) and they'd be ranked below faster bus combos
  // even when a direct train is available.
  REGIONAL_RAIL: 0.75,
  TRAIN: 0.75,
  SUBWAY: 0.75,
  TRAM: 0.85,
  LIGHT_RAIL: 0.85,
  BUS: 1.0,
};

// Returns a generalized-cost score in seconds-equivalent. Lower is
// better. Reads Date.now() so initial-wait penalty reflects "minutes
// from now until the route departs".
export function scoreItinerary(it: Itinerary): number {
  let score = 0;

  // Initial wait — the time the user has to kill before this route's
  // first leg leaves. Sooner-leaving routes win, all else equal.
  const initialWaitSec = Math.max(
    0,
    (new Date(it.start_time).getTime() - Date.now()) / 1000,
  );
  score += initialWaitSec * SCORE_WEIGHTS.INITIAL_WAIT;
  // Long-wait kink: linear penalty past 20 min, doubled past 60 min.
  // This pushes synthesizer/MOTIS edge cases that produce 2+ hour
  // initial waits below all reasonable alternatives.
  score +=
    Math.max(0, initialWaitSec - SCORE_WEIGHTS.LONG_WAIT_KINK_AFTER_SEC) * 1.0;
  score +=
    Math.max(0, initialWaitSec - SCORE_WEIGHTS.LONG_WAIT_COMPOUND_AFTER_SEC) *
    1.0;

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
