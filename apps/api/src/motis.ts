const motisUrl = process.env.MOTIS_URL ?? "http://localhost:8080";

type PlanRequest = {
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  time: string; // ISO 8601 UTC
  arriveBy?: boolean;
};

// MOTIS defaults to ~3-5 itineraries within a narrow search window and a
// short first-mile walking radius. Both undercount realistic alternatives
// — reference apps allow ~10min walks to reach a wider set of starting
// stops, which materially changes the line set MOTIS can choose from.
const PLAN_NUM_ITINERARIES = 20;
const PLAN_SEARCH_WINDOW_SECONDS = 3600;
const PLAN_MAX_PRE_TRANSIT_TIME = 900; // 15 min walk to first stop
const PLAN_MAX_POST_TRANSIT_TIME = 900; // 15 min walk from last stop

export async function motisPlan(req: PlanRequest): Promise<unknown> {
  const params = new URLSearchParams({
    fromPlace: `${req.fromLat},${req.fromLon}`,
    toPlace: `${req.toLat},${req.toLon}`,
    time: req.time,
    numItineraries: String(PLAN_NUM_ITINERARIES),
    searchWindow: String(PLAN_SEARCH_WINDOW_SECONDS),
    maxPreTransitTime: String(PLAN_MAX_PRE_TRANSIT_TIME),
    maxPostTransitTime: String(PLAN_MAX_POST_TRANSIT_TIME),
    ...(req.arriveBy ? { arriveBy: "true" } : {}),
  });

  const url = `${motisUrl}/api/v1/plan?${params}`;
  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`MOTIS plan failed: ${res.status} ${res.statusText}`);
  }

  return res.json();
}

type GeocodeRequest = {
  text: string;
  lat?: number;
  lon?: number;
};

const GEOCODE_TIMEOUT_MS = 5_000;

export async function motisGeocode(req: GeocodeRequest): Promise<unknown> {
  const params = new URLSearchParams({ text: req.text, language: "he" });
  if (req.lat != null && req.lon != null) {
    params.set("place_bias", `${req.lat},${req.lon}`);
  }

  const url = `${motisUrl}/api/v1/geocode?${params}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEOCODE_TIMEOUT_MS);

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`MOTIS geocode failed: ${res.status} ${res.statusText}`);
    }
    return await res.json();
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`MOTIS geocode timed out after ${GEOCODE_TIMEOUT_MS}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
