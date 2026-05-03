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
