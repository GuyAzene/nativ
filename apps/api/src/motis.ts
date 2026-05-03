const motisUrl = process.env.MOTIS_URL ?? "http://localhost:8080";

type PlanRequest = {
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  time: string; // ISO 8601 UTC
  arriveBy?: boolean;
};

// MOTIS defaults to a single best journey (timetableView=false) over a
// narrow window. That collapses the Pareto front to one point per
// transfer count, dropping near-Pareto alternatives that share the same
// shape but use different lines (e.g., 25→347 gets dropped when 90→347
// is 7 min faster from a closer stop, even though 25 leaves 7 min
// sooner). Switching to timetableView=true runs the full range-RAPTOR
// sweep which keeps the depart-vs-arrive trade-off front intact, and a
// 90 min window with 40 itineraries gives the sweep enough room to
// surface line-distinct alternatives. (Per MOTIS openapi.yaml +
// research synthesis: this is the closest server-side knob to OTP2's
// relaxGeneralizedCostAtDestination, which MOTIS V1 doesn't expose.)
const PLAN_NUM_ITINERARIES = 40;
const PLAN_SEARCH_WINDOW_SECONDS = 5400; // 90 min
const PLAN_MAX_PRE_TRANSIT_TIME = 900; // 15 min walk to first stop
const PLAN_MAX_POST_TRANSIT_TIME = 900; // 15 min walk from last stop

export async function motisPlan(req: PlanRequest): Promise<unknown> {
  const params = new URLSearchParams({
    fromPlace: `${req.fromLat},${req.fromLon}`,
    toPlace: `${req.toLat},${req.toLon}`,
    time: req.time,
    timetableView: "true",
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
