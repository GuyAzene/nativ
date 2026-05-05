const motisUrl = process.env.MOTIS_URL ?? "http://localhost:8080";

type PlanRequest = {
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  time: string; // ISO 8601 UTC
  arriveBy?: boolean;
  // Per-call override of the transfer cap. The default fan-out is
  // [maxTransfers=2] for the main query plus [maxTransfers=0] in
  // parallel — RAPTOR's Pareto-by-arrival-only otherwise discards
  // direct itineraries when a faster transfer combo exists, and
  // production OTP2 deployments fix this at the filter-chain stage
  // (Entur PR #3638) which MOTIS V1 doesn't have.
  maxTransfers?: number;
  // v2-pipeline-only: if the call returns 0 itineraries at the
  // requested maxTransfers, retry with PLAN_MAX_TRANSFERS_DEEP=5.
  // Eilat-class ODs (~280km, no rail) genuinely require 3+ transfers
  // (e.g. bus → train → train → bus). Default fan-out at
  // maxTransfers=2 returns 0 for such ODs, and even maxTransfers=3
  // can fall short on the deepest paths.
  //
  // CRITICAL: only the v2 pipeline sets this. v1 must keep
  // maxTransfers=2 because v1's synthesizers (synthesizeAlternateBus
  // ToTrain, synthesizeCommonTransferPoint) had latent construction
  // bugs that surfaced when MOTIS started returning 3-transfer
  // itineraries (yesterday's reverted ship: truncated TAU cards). v2
  // has the defenses (parent_station aggregation, proximity assertion,
  // tier-3 dismissal); v1 doesn't.
  retryOnEmpty?: boolean;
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
//   maxTransfers=2           → v1 default; with our parent_station fix
//                              collapsing spurious intra-station hops,
//                              anything beyond 2 was historically junk
//                              (and still is for v1, where the synth
//                              construction bugs lurk)
//   maxTransfers=5           → v2 retry depth, only when initial returned 0
const PLAN_NUM_ITINERARIES = 60;
const PLAN_SEARCH_WINDOW_SECONDS = 7200;
const PLAN_MAX_PRE_TRANSIT_TIME = 1200;
const PLAN_MAX_POST_TRANSIT_TIME = 1200;
const PLAN_MAX_TRANSFERS = 2;
const PLAN_MAX_TRANSFERS_DEEP = 5;

async function motisPlanOnce(req: PlanRequest): Promise<unknown> {
  const params = new URLSearchParams({
    fromPlace: `${req.fromLat},${req.fromLon}`,
    toPlace: `${req.toLat},${req.toLon}`,
    time: req.time,
    timetableView: "true",
    numItineraries: String(PLAN_NUM_ITINERARIES),
    searchWindow: String(PLAN_SEARCH_WINDOW_SECONDS),
    maxPreTransitTime: String(PLAN_MAX_PRE_TRANSIT_TIME),
    maxPostTransitTime: String(PLAN_MAX_POST_TRANSIT_TIME),
    maxTransfers: String(req.maxTransfers ?? PLAN_MAX_TRANSFERS),
    // useRoutedTransfers=true: MOTIS uses on-the-fly OSR walking for
    // transfers in addition to the pre-computed transfers.txt. We
    // tried disabling this hoping MOTIS would prefer our shorter
    // transfers.txt entries (1.4x circuity) — but with it off, MOTIS
    // routes around through stops we didn't synthesize transfers for
    // (e.g. 61 → train re-routes via Bursa instead of going through
    // Savidor). Keep on. Concourse-walk inflation (e.g. Savidor's
    // 547m OSR vs ~320m via the underground passage) needs pathways.txt
    // — a future fix.
    useRoutedTransfers: "true",
    ...(req.arriveBy ? { arriveBy: "true" } : {}),
  });

  const url = `${motisUrl}/api/v1/plan?${params}`;
  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`MOTIS plan failed: ${res.status} ${res.statusText}`);
  }

  return res.json();
}

export async function motisPlan(req: PlanRequest): Promise<unknown> {
  const initial = await motisPlanOnce(req);
  if (!req.retryOnEmpty) return initial;
  const itineraries =
    (initial as { itineraries?: unknown[] }).itineraries ?? [];
  if (itineraries.length > 0) return initial;
  const requested = req.maxTransfers ?? PLAN_MAX_TRANSFERS;
  console.log(
    `[motis] retry: maxTransfers=${requested} returned 0, retrying with maxTransfers=${PLAN_MAX_TRANSFERS_DEEP}`,
  );
  return motisPlanOnce({ ...req, maxTransfers: PLAN_MAX_TRANSFERS_DEEP });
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
