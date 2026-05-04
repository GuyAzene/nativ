const motisUrl = process.env.MOTIS_URL ?? "http://localhost:8080";

type PlanRequest = {
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  time: string; // ISO 8601 UTC
  arriveBy?: boolean;
};

// MOTIS V1 has no McRAPTOR / generalized-cost relaxation knobs (issue
// #635 in motis-project/motis), so we widen the Pareto front the only
// way we can: bigger window, more itineraries, longer first/last-mile
// budget. Values from the second research synthesis (TLR;DR: stay on
// MOTIS, tune aggressively, fix data, build a sidecar enumerator).
//
//   timetableView=true       → range-RAPTOR sweep, keeps depart/arrive trade-off
//   numItineraries=60        → larger keep set
//   searchWindow=7200 (2h)   → enough room for time-distinct alternatives
//   maxPreTransitTime=1200   → 1.2 km walks → wider boarding-stop catchment
//   maxPostTransitTime=1200  → same on the dest side
//   maxTransfers=2           → cap; with our parent_station fix collapsing
//                              spurious intra-station hops, anything beyond
//                              2 is junk
const PLAN_NUM_ITINERARIES = 60;
const PLAN_SEARCH_WINDOW_SECONDS = 7200;
const PLAN_MAX_PRE_TRANSIT_TIME = 1200;
const PLAN_MAX_POST_TRANSIT_TIME = 1200;
const PLAN_MAX_TRANSFERS = 2;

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
    maxTransfers: String(PLAN_MAX_TRANSFERS),
    // Keep useRoutedTransfers=false so MOTIS honours our synthesized
    // transfers.txt (500m bus↔rail with 1.4x circuity multiplier)
    // instead of OSR-routing every walk via streets. With OSR on,
    // a 12890→37358 bus↔rail interchange routed as 547m / 9 min
    // through the street grid even though our transfers.txt has
    // the realistic 372s / 6 min entry — MOTIS preferred OSR.
    useRoutedTransfers: "false",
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
