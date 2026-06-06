// POST /plan — THE routing path (OpenTripPlanner 2). OTP2 already ranks + filters
// itineraries internally (generalized cost + itineraryFilters knobs), so this
// route runs a deterministic post-engine curation pass rather than a second
// score/tier/dominance chain. It only:
//   1. asks OTP2 for itineraries (otpPlan),
//   2. maps them into EnrichedItinerary,
//   3. backfills parent_station + route metadata from Postgres (feed-enrichment),
//   4. aggregates into cards (aggregateOtp), recovers the high-frequency
//      parallel-line BUNDLES any Pareto router prunes (recover_corridor_bundles),
//      and ranks OTP cards + bundles together in ONE Spiess-Florian expected-cost
//      space (see ./plan/bundle.ts) so a frequent bundle competes fairly with the
//      single time-fastest line instead of being dominated by it.

import { Hono } from "hono";
import { z } from "zod";
import { coordSchema } from "../schemas";
import { otpPlan, stripFeedId, type OtpItinerary } from "../otp";
import { sql } from "../db";
import type { EnrichedItinerary, EnrichedLeg } from "./plan/aggregate";
import {
  aggregateOtp,
  OTP_MAX_CARDS,
  type OtpCard,
  type OtpLineInfo,
} from "./plan/otp-aggregate";
import {
  attractiveSet,
  combinedWaitSec,
  DEFAULT_CV,
  type SetLine,
} from "./plan/bundle";
import {
  computeServiceDateInIdt,
  queryTimeOffsetSeconds,
  ENRICHMENT_WINDOW_MINUTES_DEFAULT,
  findEnrichmentLines,
} from "./plan/enrich";

const app = new Hono();

const planRequest = z.object({
  from: coordSchema,
  to: coordSchema,
  time: z.string().datetime().optional(),
  arriveBy: z.boolean().optional(),
});

const isWalk = (mode: string) => mode.toUpperCase() === "WALK";
const msToIso = (ms: number) => new Date(ms).toISOString();

// Two consecutive transit legs sharing a route_short_name (e.g. 910 -> 910) is
// almost always the number-collision artifact or a pointless transfer, not a
// real journey. Drop such itineraries (callers keep them only if nothing else
// survives, e.g. dead-of-night service).
function hasRedundantSameLineTransfer(it: EnrichedItinerary): boolean {
  const lines = it.legs.filter((l) => !isWalk(l.mode)).map((l) => l.route_short_name ?? "");
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] !== "" && lines[i] === lines[i - 1]) return true;
  }
  return false;
}
const WALK_SPEED = 1.25; // m/s, matches router-config walk.speed
const WALK_CIRCUITY = 1.4; // Boscoe network-to-Euclidean mean

function haversineM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6371000;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const la1 = (aLat * Math.PI) / 180;
  const la2 = (bLat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const walkSec = (aLat: number, aLon: number, bLat: number, bLon: number) =>
  Math.round((haversineM(aLat, aLon, bLat, bLon) * WALK_CIRCUITY) / WALK_SPEED);

// ── Graph-gap micro-leg correction ──────────────────────────────────────────
// Our OSM extract is missing some pedestrian links (proven case: the Haifa Center
// rail crossing — walking the 454m straight line from the platform to the port
// routes 4694m / 67min in our graph because the track crossing isn't mapped). When
// an egress/access walk exceeds OTP's limit, OTP is FORCED to bolt on a 1-stop bus
// (the "90 -> train -> BUS[1] -> walk" the rider keeps hitting). BOTH busnearby and
// Moovit — the reference apps — just walk those last/first ~450m. So when a SHORT
// transit leg sits at the very head or tail of a trip and the adjacent transit stop
// is within GAP_SL_M straight-line of the trip endpoint (=> a real walk of ~<=12
// min, which the reference apps confirm exists), rewrite that micro-bus + its walks
// as one straight-line walk. This corrects for the graph gap against ground truth;
// it does NOT touch a genuine egress/access bus that covers real distance (the SL
// gate fails) or a longer ride (the duration gate fails). No DB / OTP call — pure
// in-memory leg surgery on the raw itinerary before aggregation.
const GAP_BUS_MAX_SEC = 300; // a head/tail bus ridden <=5 min is a candidate micro-hop
const GAP_SL_M = 750; // adjacent stop within 750m straight-line of the endpoint => walkable (~<=12 min)
function fixGraphGapMicroLegs(it: EnrichedItinerary, queryMs: number): void {
  const recompute = () => {
    it.start_time = it.legs[0].start_time;
    it.end_time = it.legs[it.legs.length - 1].end_time;
    it.duration_seconds = Math.round(
      (new Date(it.end_time).getTime() - new Date(it.start_time).getTime()) / 1000,
    );
    it.transfers = Math.max(0, it.legs.filter((l) => !isWalk(l.mode)).length - 1);
  };
  const tIdx = () =>
    it.legs.map((l, i) => (isWalk(l.mode) ? -1 : i)).filter((i) => i >= 0);

  // EGRESS: last transit leg is a short bus DROPPING OFF a RAIL leg; the rail alight
  // is near dest. Gating on the adjacent leg being RAIL is what makes this a
  // graph-gap correction and NOT a general "collapse short buses" rule: the proven
  // gaps are rail stations cut off from their surroundings by tracks/ports (Haifa
  // Center). A bus->bus transfer (REF3 25->289) is a real routing CHOICE and is left
  // untouched — only a bus bolted onto a rail leg over a walkable gap is rewritten.
  let ti = tIdx();
  if (ti.length >= 2) {
    const L = ti[ti.length - 1];
    const P = ti[ti.length - 2];
    const lastLeg = it.legs[L];
    const A = it.legs[P].to; // where the prior transit (e.g. rail) dropped you
    const dest = it.legs[it.legs.length - 1].to;
    if (
      lastLeg.mode.toUpperCase() === "BUS" &&
      it.legs[P].mode.toUpperCase() === "RAIL" &&
      lastLeg.duration_seconds <= GAP_BUS_MAX_SEC &&
      haversineM(A.lat, A.lon, dest.lat, dest.lon) <= GAP_SL_M
    ) {
      const wsec = walkSec(A.lat, A.lon, dest.lat, dest.lon);
      const startMs = new Date(it.legs[P].end_time).getTime();
      const walk: EnrichedLeg = {
        mode: "WALK",
        from: A,
        to: dest,
        start_time: it.legs[P].end_time,
        end_time: msToIso(startMs + wsec * 1000),
        duration_seconds: wsec,
      };
      it.legs = it.legs.slice(0, P + 1).concat([walk]);
      recompute();
    }
  }

  // ACCESS: first transit leg is a short bus; the next transit board is near origin,
  // AND a walk still makes that connection (doesn't force leaving before "now").
  ti = tIdx();
  if (ti.length >= 2) {
    const F = ti[0];
    const G = ti[1];
    const firstLeg = it.legs[F];
    const origin = it.legs[0].from;
    const B = it.legs[G].from; // where the next transit (e.g. rail) boards
    if (
      firstLeg.mode.toUpperCase() === "BUS" &&
      it.legs[G].mode.toUpperCase() === "RAIL" && // graph-gap access ONTO a rail leg only
      firstLeg.duration_seconds <= GAP_BUS_MAX_SEC &&
      haversineM(origin.lat, origin.lon, B.lat, B.lon) <= GAP_SL_M
    ) {
      const wsec = walkSec(origin.lat, origin.lon, B.lat, B.lon);
      const endMs = new Date(it.legs[G].start_time).getTime();
      const startMs = endMs - wsec * 1000;
      if (startMs >= queryMs) {
        // walking still catches the connection without leaving before the query time
        const walk: EnrichedLeg = {
          mode: "WALK",
          from: origin,
          to: B,
          start_time: msToIso(startMs),
          end_time: it.legs[G].start_time,
          duration_seconds: wsec,
        };
        it.legs = [walk].concat(it.legs.slice(G));
        recompute();
      }
    }
  }
}

// Row returned by build_bundle_trip (real-schedule bundle journey).
type BundleTripRow = {
  board_route: string; board_short: string; board_headsign: string | null;
  board_stop: string; board_stop_name: string; board_lat: number; board_lon: number;
  board_dep_sec: number; transfer_arr_sec: number;
  transfer_name: string; transfer_lat: number; transfer_lon: number;
  dest_headsign: string | null; dest_board_sec: number;
  alight_stop: string; alight_stop_name: string; alight_lat: number; alight_lon: number;
  alight_arr_sec: number;
};

// Map OTP2's GraphQL itineraries into EnrichedItinerary (still missing the
// Postgres-resolved parent_station / route metadata — backfilled below).
function shapeOtp(itineraries: OtpItinerary[]): EnrichedItinerary[] {
  return itineraries.map((it) => ({
    duration_seconds: it.duration,
    start_time: msToIso(it.startTime),
    end_time: msToIso(it.endTime),
    transfers: it.numberOfTransfers,
    legs: it.legs.map((leg): EnrichedLeg => ({
      mode: leg.mode.toUpperCase(),
      from: {
        name: leg.from.name ?? "",
        lat: leg.from.lat,
        lon: leg.from.lon,
        stop_id: stripFeedId(leg.from.stop?.gtfsId),
      },
      to: {
        name: leg.to.name ?? "",
        lat: leg.to.lat,
        lon: leg.to.lon,
        stop_id: stripFeedId(leg.to.stop?.gtfsId),
      },
      start_time: msToIso(leg.startTime),
      end_time: msToIso(leg.endTime),
      duration_seconds: leg.duration,
      distance_m: leg.distance,
      route_short_name: leg.route?.shortName,
      route_long_name: leg.route?.longName ?? undefined,
      headsign: leg.trip?.tripHeadsign ?? undefined,
      trip_id: stripFeedId(leg.trip?.gtfsId),
      route_id: stripFeedId(leg.route?.gtfsId),
      geometry: leg.legGeometry?.points ?? undefined,
      // headway is omitted for the OTP path (the post-engine scoring that
      // consumed it is skipped); enrichCardsFromPostgres still adds headway
      // to lines it appends. null is tolerated by aggregate/LineInfo.
      headway_seconds: null,
    })),
  }));
}

// Resolve parent_station + clean name/code per stop, and agency_id/route_type
// per route — the feed-enrichment aggregateItineraries reads. Two batched
// queries over the distinct ids in this response.
async function backfill(itins: EnrichedItinerary[]): Promise<void> {
  const stopIds = new Set<string>();
  const routeIds = new Set<string>();
  for (const it of itins)
    for (const leg of it.legs) {
      if (leg.from.stop_id) stopIds.add(leg.from.stop_id);
      if (leg.to.stop_id) stopIds.add(leg.to.stop_id);
      if (!isWalk(leg.mode) && leg.route_id) routeIds.add(leg.route_id);
    }

  const stopMap = new Map<
    string,
    { name: string; code?: string; parent: string }
  >();
  if (stopIds.size > 0) {
    const rows = (await sql`
      SELECT stop_id, stop_name, stop_code,
             COALESCE(parent_station, stop_id) AS parent_station
      FROM stops WHERE stop_id IN ${sql([...stopIds])}
    `) as Array<{
      stop_id: string;
      stop_name: string;
      stop_code: string | null;
      parent_station: string;
    }>;
    for (const r of rows)
      stopMap.set(r.stop_id, {
        name: r.stop_name,
        code: r.stop_code ?? undefined,
        parent: r.parent_station,
      });
  }

  const routeMap = new Map<string, { agency_id?: string; route_type?: number }>();
  if (routeIds.size > 0) {
    const rows = (await sql`
      SELECT route_id, agency_id, route_type
      FROM routes WHERE route_id IN ${sql([...routeIds])}
    `) as Array<{
      route_id: string;
      agency_id: string | null;
      route_type: number | null;
    }>;
    for (const r of rows)
      routeMap.set(r.route_id, {
        agency_id: r.agency_id ?? undefined,
        route_type: r.route_type ?? undefined,
      });
  }

  for (const it of itins)
    for (const leg of it.legs) {
      const f = leg.from.stop_id ? stopMap.get(leg.from.stop_id) : undefined;
      if (f) {
        leg.from.name = f.name;
        leg.from.parent_station = f.parent;
        (leg.from as { stop_code?: string }).stop_code = f.code;
      }
      const t = leg.to.stop_id ? stopMap.get(leg.to.stop_id) : undefined;
      if (t) {
        leg.to.name = t.name;
        leg.to.parent_station = t.parent;
        (leg.to as { stop_code?: string }).stop_code = t.code;
      }
      if (!isWalk(leg.mode) && leg.route_id) {
        const rm = routeMap.get(leg.route_id);
        if (rm) {
          leg.agency_id = rm.agency_id;
          leg.route_type = rm.route_type;
        }
        // Israel Railways routes carry only a long "Origin<->Dest" name, no
        // route_short_name — so a rail leg arrives unnamed and the "drop
        // unnamed slots" curation filter killed EVERY train card. Give rail a
        // display label so trains surface (the app renders a train glyph for
        // route_type 2). Without this, TLV->Jerusalem hid the express train and
        // TLV->Haifa (rail-dominated) returned no results at all.
        if ((leg.route_type ?? 0) === 2 && !leg.route_short_name) {
          leg.route_short_name = "רכבת";
        }
      }
    }
}

// Bundle legs are synthesized (build_bundle_trip returns sec-offsets + route_ids,
// no trip_id or shape), so they reach the client without a `trip_id` (no per-leg
// stop list, no live-board match) and without `geometry` (the map draws a straight
// line, not the route's true shape). Attach a representative trip_id + an encoded
// shape per leg. The shape is CLIPPED to the ridden board->alight segment via
// ST_LineSubstring of the route shape between the two stops' projections — drawing
// the whole route end-to-end (the "map shows the entire line" report) is wrong; an
// OTP-native leg's geometry is already just the ridden portion, so a bundle leg
// must match. Batched per-leg (board/alight differ per leg), one query.
async function attachBundleLegMeta(
  itins: EnrichedItinerary[],
): Promise<void> {
  const targets: EnrichedLeg[] = [];
  for (const it of itins)
    for (const leg of it.legs)
      if (!isWalk(leg.mode) && leg.route_id && (!leg.trip_id || !leg.geometry))
        targets.push(leg);
  if (targets.length === 0) return;
  // One scalar-param query per bundle leg (there are only a handful), run in
  // parallel. Deliberately NOT an unnest/array batch: bun:sql does not bind a JS
  // array as a PG array here, so the array form silently returned zero rows.
  await Promise.all(
    targets.map(async (leg) => {
      try {
        const [row] = (await sql`
          WITH rep AS (
            SELECT t.trip_id, t.shape_id
            FROM trips t
            WHERE t.route_id = ${leg.route_id!}
            ORDER BY (t.shape_id IS NULL), t.trip_id
            LIMIT 1
          )
          SELECT rep.trip_id,
            CASE WHEN sg.geom_geom IS NULL THEN NULL ELSE
              ST_AsEncodedPolyline(
                ST_LineSubstring(sg.geom_geom, LEAST(f.b_frac, f.a_frac), GREATEST(f.b_frac, f.a_frac))
              )
            END AS geometry
          FROM rep
          LEFT JOIN shape_geom sg ON sg.shape_id = rep.shape_id
          LEFT JOIN LATERAL (
            SELECT
              ST_LineLocatePoint(sg.geom_geom, ST_SetSRID(ST_MakePoint(${leg.from.lon}, ${leg.from.lat}), 4326)) AS b_frac,
              ST_LineLocatePoint(sg.geom_geom, ST_SetSRID(ST_MakePoint(${leg.to.lon}, ${leg.to.lat}), 4326)) AS a_frac
          ) f ON TRUE
        `) as Array<{ trip_id: string; geometry: string | null }>;
        if (row) {
          if (!leg.trip_id) leg.trip_id = row.trip_id;
          if (!leg.geometry && row.geometry) leg.geometry = row.geometry;
        }
      } catch (err) {
        console.error("[plan/otp2] bundle leg meta (per-leg) failed:", err);
      }
    }),
  );
}

// Raw row shape returned by recover_corridor_bundles (per-line aligned arrays).
type BundleRow = {
  dest_route_id: string;
  dest_short_name: string;
  transfer_stop: string;
  board_parent: string;
  boarding_lines: string[];
  boarding_route_ids: string[];
  boarding_headways_sec: number[];
  boarding_ride_sec: number[];
  transfer_walk_m: number;
};

app.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = planRequest.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
  }
  const { from, to, time, arriveBy } = parsed.data;
  const queryIso = time ?? new Date().toISOString();

  const __t0 = Date.now();
  let __otpMs = 0;
  let itineraries: OtpItinerary[];
  try {
    itineraries = await otpPlan({
      fromLat: from.lat,
      fromLon: from.lon,
      toLat: to.lat,
      toLon: to.lon,
      time: queryIso,
      arriveBy,
    });
    __otpMs = Date.now() - __t0;
  } catch (err) {
    return c.json(
      {
        error: "routing_failed",
        message: err instanceof Error ? err.message : "unknown",
      },
      502,
    );
  }

  const candidates = shapeOtp(itineraries);
  try {
    await backfill(candidates);
  } catch (err) {
    console.error("[plan/otp2] backfill failed:", err);
  }

  const queryDate = new Date(queryIso);
  // Correct OSM-graph-gap micro buses (the Haifa "train -> BUS[1] -> walk" the rider
  // keeps hitting) into the straight-line walk both busnearby and Moovit show, before
  // any aggregation so the cleaned legs flow through scoring/ranking normally.
  for (const it of candidates) fixGraphGapMicroLegs(it, queryDate.getTime());
  // Drop pointless same-line-to-same-line itineraries; keep them only if that
  // would leave nothing (sparse late-night service).
  const sane = candidates.filter((c) => !hasRedundantSameLineTransfer(c));
  const otpCards = aggregateOtp(sane.length > 0 ? sane : candidates);

  // ── Unified cost weights (one space for OTP cards AND recovered bundles) ──
  const W_WALK = 1.75; // walking ~1.75x as onerous as in-vehicle (Wardman)
  const W_WAIT = 1.0; // transfer/other wait at face value
  const DEFAULT_HEADWAY = 900; // fallback when route_headway has no sample

  // Escalating transfer penalty (generalized-cost seconds per boarding-after-first).
  // A transfer is empirically worth ~5-10 in-vehicle minutes (Guo & Wilson MBTA
  // ~9.5; range 2.3-21.4) and the marginal pain RISES with each change
  // (Garcia-Martinez: 2nd transfer +22%). Escalating so the FIRST transfer stays
  // cheap (rail/intercity trips legitimately need one) while the 3rd/4th become
  // brutal. This is the lever that makes a 1-transfer route beat a faster
  // 3-transfer one, matching the corpus: Google/Moovit accept +10-14 min to drop a
  // transfer (docs/corpus-comparison.md #11,#13,#14). Cumulative totals:
  // 1 xfer 350, 2 xfer 900, 3 xfer 1700, 4 xfer 2600. (Engine walk.boardCost=500
  // shapes the candidate set; this is the final-ranking arbiter, since otpGc
  // re-scores from scratch rather than reusing OTP's generalized cost.)
  const TRANSFER_MARGINAL = [350, 550, 800, 900];
  const transferCost = (n: number): number => {
    let c = 0;
    for (let i = 0; i < n; i++)
      c += TRANSFER_MARGINAL[Math.min(i, TRANSFER_MARGINAL.length - 1)];
    return c;
  };
  // Micro-transfer (per-leg): a transit leg ridden <=3 min that a short walk could
  // replace is a boarding that buys nothing (corpus #14: a 4->77 egress split that
  // Google/Moovit do with a single bus). Penalize each such leg ON TOP of its
  // transfer cost so the split-egress card is demoted. Soft and per-second, so a
  // genuinely-needed short hop in sparse service still survives if it is the only
  // structure. ~the disutility of a pointless boarding (~7 min) minus the tiny ride.
  const MICRO_RIDE_SEC = 180;
  const microTransferPenalty = (it: EnrichedItinerary | undefined): number => {
    let p = 0;
    for (const l of it?.legs ?? [])
      if (!isWalk(l.mode) && l.duration_seconds <= MICRO_RIDE_SEC)
        p += 420 - l.duration_seconds; // 1-min ride -> +360, 3-min -> +240
    return p;
  };

  // Convex access-walk penalty (docs/walk-vs-service-ranking.md). A long walk to
  // the FIRST boarding hurts FASTER than linearly, so a far boarding must earn a
  // proportionally larger benefit to outrank a near one. Free up to ACCESS_FREE
  // (~the 4-min/320m catchment); quadratic beyond. This suppresses "walk 600m to
  // merge 2 lines for one earlier bus when a good line is 1 min away" (90 vs 3/90;
  // Moovit suppresses it) WITHOUT a hard cutoff that would break remote riders
  // whose only option is a long walk. Empirically tunable (Wardman walk≈1.45x,
  // Rose et al. ~25 m extra walk per min headway saved).
  const ACCESS_FREE_SEC = 240; // ~4 min / 320 m free
  const ACCESS_CONVEX_K = 0.008; // gc units per (excess-second)^2
  const accessWalkConvex = (it: EnrichedItinerary | undefined): number => {
    let lead = 0;
    for (const l of it?.legs ?? []) {
      if (isWalk(l.mode)) lead += l.duration_seconds;
      else break;
    }
    const excess = Math.max(0, lead - ACCESS_FREE_SEC);
    return ACCESS_CONVEX_K * excess * excess;
  };

  // route_headway day/hour bucket from the query time (Jerusalem local).
  const jeru = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jerusalem",
    weekday: "short",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(queryDate);
  const wd = jeru.find((p) => p.type === "weekday")?.value ?? "Wed";
  const hour = Number(jeru.find((p) => p.type === "hour")?.value ?? "9");
  const dow = wd === "Fri" ? "friday" : wd === "Sat" ? "saturday" : "weekday";

  // Restrict recovery to the destination lines OTP actually used (last transit
  // slot of each card) — recover frequent boardings that FEED those lines, not
  // bundles to every marginal nearby route. (Capping this set was tried for the
  // xfer-join cost but it drops bundles that rank into the display after the full
  // curation pass — a quality regression — so we pass them all; the route_rep_trip
  // matview in recover_corridor_bundles carries the perf win instead, output-neutral.)
  // RAIL route_ids in the pool. build_bundle_trip's dest leg scans the dest route's
  // trips, and a rail line spans the whole country (huge stop_times) — a SINGLE rail
  // build can take ~23s. The bundle recovery's value is parallel BUS feeders; for a
  // rail destination OTP already returns the feeder->train one-seat-per-leg and the
  // recovery yields 0 cards anyway. So exclude rail routes from the recovery's dest
  // set — they're the pathological slow path with no payoff.
  const railRouteIds = new Set<string>();
  for (const it of candidates)
    for (const leg of it.legs)
      if (!isWalk(leg.mode) && leg.mode.toUpperCase() === "RAIL" && leg.route_id)
        railRouteIds.add(leg.route_id);
  const destRoutes = [
    ...new Set(
      otpCards.flatMap((card) => {
        const last = card.transit_slots[card.transit_slots.length - 1];
        return (last?.lines ?? [])
          .map((l) => l.route_id)
          .filter(Boolean) as string[];
      }),
    ),
  ].filter((id) => !railRouteIds.has(id));

  // ── Corridor-bundle recovery (per-line ingredients from Postgres) ────────
  let bundleRows: BundleRow[] = [];
  try {
    bundleRows =
      destRoutes.length === 0
        ? []
        : ((await sql`
            SELECT dest_route_id, dest_short_name, transfer_stop, board_parent,
                   boarding_lines, boarding_route_ids,
                   boarding_headways_sec, boarding_ride_sec, transfer_walk_m
            FROM recover_corridor_bundles(${from.lat}, ${from.lon}, ${to.lat}, ${to.lon}, ${dow}, ${hour}, ${destRoutes.join(",")}, 400, 150, 1)
          `) as BundleRow[]);
  } catch (err) {
    console.error("[plan/otp2] corridor-bundle recovery failed:", err);
  }

  // ── Headways for every transit route we score (OTP first legs, dest tails,
  //    bundle members) — one batched query. ──
  const allRouteIds = new Set<string>();
  for (const it of candidates)
    for (const leg of it.legs)
      if (!isWalk(leg.mode) && leg.route_id) allRouteIds.add(leg.route_id);
  for (const r of bundleRows) {
    (r.boarding_route_ids ?? []).forEach((id) => id && allRouteIds.add(id));
    if (r.dest_route_id) allRouteIds.add(r.dest_route_id);
  }
  const headwayMap = new Map<string, number>();
  if (allRouteIds.size > 0) {
    try {
      const rows = (await sql`
        SELECT route_id, MIN(median_headway_seconds)::double precision AS hw
        FROM route_headway
        WHERE dow_bucket = ${dow} AND hour_of_day = ${hour} AND sample_count > 0
          AND route_id IN ${sql([...allRouteIds])}
        GROUP BY route_id
      `) as Array<{ route_id: string; hw: number }>;
      for (const r of rows) headwayMap.set(r.route_id, Number(r.hw));
    } catch (err) {
      console.error("[plan/otp2] headway lookup failed:", err);
    }
  }
  const hwOf = (id?: string) =>
    (id && headwayMap.get(id)) || DEFAULT_HEADWAY;

  // Per-line headway CV (the human-factor reliability term). Measured from the
  // Open Bus Stride archive / our veh_obs into line_reliability; keyed by the
  // rider-facing route_short_name for this day-type. Falls back to DEFAULT_CV
  // (an empty/unbackfilled table => current constant behavior, no regression).
  const cvMap = new Map<string, number>();
  try {
    const rows = (await sql`
      SELECT route_short_name, headway_cv
      FROM line_reliability
      WHERE dow_bucket = ${dow} AND headway_cv IS NOT NULL AND sample_count >= 20
    `) as Array<{ route_short_name: string; headway_cv: number }>;
    for (const r of rows) cvMap.set(r.route_short_name, Number(r.headway_cv));
  } catch (err) {
    console.error("[plan/otp2] line_reliability lookup failed:", err);
  }
  const cvOf = (shortName?: string): number => {
    const v = shortName ? cvMap.get(shortName) : undefined;
    return v ?? DEFAULT_CV;
  };

  // Unified gc for an OTP card: headway-based expected wait on the first
  // boarding (so it competes apples-to-apples with bundles), plus in-vehicle,
  // weighted walk, observed transfer waits, and the transfer penalty.
  const otpGc = (card: OtpCard): number => {
    const it = candidates[card.representative_idx];
    if (!it) return card.gc ?? 1e9;
    let inVeh = 0;
    let walk = 0;
    for (const l of it.legs) {
      if (isWalk(l.mode)) walk += l.duration_seconds;
      else inVeh += l.duration_seconds;
    }
    const total =
      (new Date(it.end_time).getTime() - new Date(it.start_time).getTime()) /
      1000;
    const otherWait = Math.max(0, total - inVeh - walk); // transfer waits (initial ~0 in OTP)
    const firstLines = card.transit_slots[0]?.lines ?? [];
    const hs = firstLines.map((l) => hwOf(l.route_id));
    const firstWait = hs.length
      ? combinedWaitSec(
          hs,
          firstLines.map((l) => cvOf(l.route_short_name)),
        )
      : 0;
    // Time relevance: a card whose SOONEST real departure is far beyond what the
    // headway implies (a service gap / not-running-yet) must be penalized — else
    // a frequent-on-paper line that doesn't run for 2h ranks like it leaves now.
    const idxs = card.variant_idxs.length
      ? card.variant_idxs
      : [card.representative_idx];
    const soonest = Math.min(
      ...idxs.map((i) =>
        candidates[i]?.start_time
          ? new Date(candidates[i].start_time).getTime()
          : Infinity,
      ),
    );
    const realWait = Number.isFinite(soonest)
      ? Math.max(0, (soonest - queryDate.getTime()) / 1000)
      : firstWait;
    const gapPenalty = W_WAIT * Math.max(0, realWait - firstWait);
    return (
      firstWait +
      gapPenalty +
      inVeh +
      W_WALK * walk +
      accessWalkConvex(it) +
      W_WAIT * otherWait +
      transferCost(card.transfers) +
      microTransferPenalty(it)
    );
  };
  for (const card of otpCards) card.gc = otpGc(card);

  // Lines you can ride DIRECTLY from the origin (0-transfer cards). There's no
  // point surfacing a "X -> L" transfer bundle when L is itself a direct ride
  // (the OD3 noise: dozens of feeders bundling into "...-> 25" when 25 is direct).
  const directLines = new Set<string>();
  for (const card of otpCards) {
    if (card.transfers !== 0) continue;
    // Only count a direct line as "no transfer needed" when it's genuinely at
    // the rider's doorstep (short access walk). If catching it directly needs a
    // long walk, a feeder bundle to it is still a real, better option (the daily
    // 24/25/125/126 -> 347 case: 347 IS reachable on foot, but far).
    const it = candidates[card.representative_idx];
    let lead = 0;
    for (const lg of it?.legs ?? []) {
      if (isWalk(lg.mode)) lead += lg.duration_seconds;
      else break;
    }
    if (lead > 300) continue; // >5 min walk to the direct line — keep the bundle
    for (const l of card.transit_slots[0]?.lines ?? [])
      if (l.route_short_name) directLines.add(l.route_short_name);
  }

  // Lines you can BOARD near the origin in a useful direction (the FIRST transit
  // leg of a card you can reach on a REASONABLE access walk). A bundle "X -> Y" is
  // degenerate when its destination line Y is one of these: Y runs parallel to the
  // boarding set X at the origin, so transferring X->Y is never better than just
  // boarding Y — the "25/125/126 -> 24" nonsense (24 boards at the origin alongside
  // 25/125/126). But "boardable" must mean boardable WITHOUT an absurd walk: OTP
  // routinely returns a degenerate direct (e.g. 347 after a 26-min walk to its
  // stop) that is itself dropped as a long-walk-direct — counting it here wrongly
  // marked 347 "origin-boardable" and SUPPRESSED the good 24/25/125/126 -> 347
  // feeder bundle (6-min walk to board 125), leaving the rider with neither. So a
  // line only counts as origin-boardable when its access walk is <= the cap.
  const otpItins = sane.length > 0 ? sane : candidates;
  const ORIGIN_BOARD_MAX_WALK_SEC = 600; // 10 min — past this it's a transfer-worthy hike, not a doorstep parallel
  const accessWalkSec = (card: OtpCard): number => {
    const first = otpItins[card.representative_idx]?.legs?.[0];
    return first && isWalk(first.mode) ? first.duration_seconds : 0;
  };
  const originBoardableLines = new Set<string>();
  for (const card of otpCards) {
    if (accessWalkSec(card) > ORIGIN_BOARD_MAX_WALK_SEC) continue;
    for (const l of card.transit_slots[0]?.lines ?? [])
      if (l.route_short_name) originBoardableLines.add(l.route_short_name);
  }

  // ── Build bundle cards via the greedy Spiess-Florian attractive set ──────
  // Exact-duplicate guard: skip a bundle whose (line set | dest line) already
  // exists as an OTP card.
  const otpSig = new Set(
    otpCards.map((card) => {
      const first = (card.transit_slots[0]?.lines ?? [])
        .map((l) => l.route_short_name)
        .sort()
        .join(",");
      const last =
        card.transit_slots[card.transit_slots.length - 1]?.lines?.[0]
          ?.route_short_name ?? "";
      return `${first}|${last}`;
    }),
  );
  // Dedupe rows. MULTI-line bundles (>=2 boarding lines) key on
  // (board_parent, transfer, dest), keeping the widest line set. SINGLE feeders
  // (1 boarding line, e.g. 90->347, 66->347 — strong single rides to a far dest
  // that OTP's Pareto search delayed/pruned and the >=2 bundle layer skips) key on
  // (board_parent, dest) only, keeping the FASTEST connection to the transfer, so a
  // feeder reachable via 7 transfer stops becomes one card, not seven builds.
  const rideOf = (r: BundleRow) =>
    Math.min(...(r.boarding_ride_sec ?? [Infinity]).map((s) => Number(s) || Infinity));
  const byKey = new Map<string, BundleRow>();
  for (const r of bundleRows) {
    const single = (r.boarding_lines?.length ?? 0) === 1;
    const k = single
      ? `S|${r.board_parent}|${r.dest_route_id}`
      : `${r.board_parent}|${r.transfer_stop}|${r.dest_route_id}`;
    const ex = byKey.get(k);
    if (!ex) byKey.set(k, r);
    else if (single) {
      if (rideOf(r) < rideOf(ex)) byKey.set(k, r); // keep fastest feeder
    } else if ((r.boarding_lines?.length ?? 0) > (ex.boarding_lines?.length ?? 0))
      byKey.set(k, r);
  }

  const bundleCards: OtpCard[] = [];
  // Synthesized itineraries for bundle cards (which have no underlying OTP
  // itinerary). Appended after `candidates`; a bundle card's representative_idx
  // points here so the app's trip-detail screen renders real legs.
  const bundleItins: EnrichedItinerary[] = [];
  const bundleSeen = new Set<string>();

  // Service-date anchor for real-schedule bundle construction (research6 Stage
  // 1). serviceMidnightMs = UTC ms of the service date's local midnight, so
  // (sec since service midnight) -> absolute ms = serviceMidnightMs + sec*1000.
  const bundleServiceDate = computeServiceDateInIdt(queryIso);
  const bundleWinStart = queryTimeOffsetSeconds(queryDate, bundleServiceDate);
  const serviceMidnightMs = queryDate.getTime() - bundleWinStart * 1000;
  const ACCESS_FLOOR_SEC = 240; // earliest board = now + walk/ready floor
  const bundleAfterSec = bundleWinStart + ACCESS_FLOOR_SEC;
  // Build single feeders (90->347) fastest-first so the cap keeps the best ones, and
  // bound how many we build (each is one build_bundle_trip query — keeps latency sane).
  const MAX_SINGLE_FEEDERS = 8;
  let singleFeedersBuilt = 0;
  const orderedRows = [...byKey.values()].sort((a, b) => {
    const as = (a.boarding_lines?.length ?? 0) === 1 ? 1 : 0;
    const bs = (b.boarding_lines?.length ?? 0) === 1 ? 1 : 0;
    if (as !== bs) return as - bs; // multi-line bundles first
    return rideOf(a) - rideOf(b); // then fastest feeder first
  });
  // ── Phase A: collect the bundle specs that pass all filters (sync). ──────
  // Was: a sequential loop that AWAITED build_bundle_trip per row. On intercity
  // ODs that meant 14+ rail/feeder schedule lookups serialized to ~21s (each scans
  // stop_times). We now gather every spec first, fire the builds in PARALLEL, then
  // assemble cards — wall time drops to the slowest single build.
  type BundleSpec = {
    r: BundleRow;
    memberLines: SetLine[];
    memberIds: string;
    combinedHeadway: number | null;
    setR: ReturnType<typeof attractiveSet>;
  };
  const MAX_BUNDLE_BUILDS = 16; // bound concurrency + worst-case latency
  const specs: BundleSpec[] = [];
  for (const r of orderedRows) {
    if (specs.length >= MAX_BUNDLE_BUILDS) break;
    if (directLines.has(r.dest_short_name)) continue; // dest is a doorstep direct ride — no transfer needed
    if (originBoardableLines.has(r.dest_short_name)) continue; // dest line is parallel to the boarding set at the origin (degenerate "25/125/126 -> 24")
    // Candidate first-leg lines for the greedy set (one per route_id; the
    // route_id-vs-short_name "32 problem" means two ids can share a name —
    // keep both frequencies in the math, dedupe names only for display).
    const cand: SetLine[] = (r.boarding_route_ids ?? []).map((id, i) => ({
      route_id: id,
      route_short_name: r.boarding_lines?.[i] ?? "",
      headwaySec: Number(r.boarding_headways_sec?.[i]) || DEFAULT_HEADWAY,
      rideSec: Number(r.boarding_ride_sec?.[i]) || 0,
      cv: cvOf(r.boarding_lines?.[i]),
    }));
    const setR = attractiveSet(cand);

    const nameSeen = new Set<string>();
    const memberLines = setR.members.filter((m) => {
      const n = m.route_short_name ?? "";
      if (nameSeen.has(n)) return false;
      nameSeen.add(n);
      return true;
    });
    if (memberLines.length === 0) continue;
    // Single feeders (90->347) are allowed but bounded; >=2-line bundles unbounded.
    if (memberLines.length === 1 && singleFeedersBuilt >= MAX_SINGLE_FEEDERS) continue;

    const sig = `${memberLines
      .map((m) => m.route_short_name)
      .sort()
      .join(",")}|${r.dest_short_name}`;
    if (otpSig.has(sig) || bundleSeen.has(sig)) continue;
    bundleSeen.add(sig);
    if (memberLines.length === 1) singleFeedersBuilt++;

    const F = memberLines.reduce((a, m) => a + 1 / m.headwaySec, 0);
    const combinedHeadway = F > 0 ? 1 / F : null;
    const memberIds = memberLines.map((m) => m.route_id).filter(Boolean).join(",");
    specs.push({ r, memberLines, memberIds, combinedHeadway, setR });
  }

  // ── Phase B: build every spec's ACTUAL next journey from stop_times IN
  // PARALLEL (real board stop/time, headsigns, access/egress walk). null = no
  // real connection in the window -> no card (never fabricate a far-future ghost).
  // Each build is time-boxed: build_bundle_trip's dest leg scans the dest route's
  // trips, and a long intercity route (rail, 480) makes a SINGLE build ~10-23s (the
  // ORDER BY .. LIMIT 1 materializes the whole route). Rather than block the rider's
  // result on that, cap each build — a slow one resolves to null (no card; OTP +
  // direct-recovery + intercity variety still cover it) so the bundle phase never
  // exceeds the budget. Urban builds finish in tens of ms and are unaffected.
  const BUNDLE_BUILD_BUDGET_MS = 2500;
  const specTrips = await Promise.all(
    specs.map((s) =>
      Promise.race([
        sql`
          SELECT * FROM build_bundle_trip(${from.lat}, ${from.lon}, ${to.lat}, ${to.lon},
            ${s.memberIds}, ${s.r.transfer_stop}, ${s.r.dest_route_id},
            ${bundleServiceDate}::date, ${bundleAfterSec})
        `
          .then((rows) => (rows as BundleTripRow[])[0] ?? null)
          .catch((err) => {
            console.error("[plan/otp2] build_bundle_trip failed:", err);
            return null;
          }),
        new Promise<BundleTripRow | null>((resolve) =>
          setTimeout(() => resolve(null), BUNDLE_BUILD_BUDGET_MS),
        ),
      ]),
    ),
  );

  // ── Phase C: assemble cards from the real trips (sync; repIdx stays correct). ──
  for (let __si = 0; __si < specs.length; __si++) {
    const { r, memberLines, combinedHeadway, setR } = specs[__si];
    const tripRow = specTrips[__si];
    if (!tripRow) continue;

    const abs = (sec: number) => msToIso(serviceMidnightMs + sec * 1000);
    const accSec = walkSec(from.lat, from.lon, tripRow.board_lat, tripRow.board_lon);
    const egrSec = walkSec(tripRow.alight_lat, tripRow.alight_lon, to.lat, to.lon);
    const realBoardDepMs = serviceMidnightMs + tripRow.board_dep_sec * 1000;
    const boardHeadsign = tripRow.board_headsign ?? undefined;
    const destHeadsign = tripRow.dest_headsign ?? undefined;
    const boardStop = { name: tripRow.board_stop_name, lat: tripRow.board_lat, lon: tripRow.board_lon, stop_id: tripRow.board_stop };
    const xfer = { name: tripRow.transfer_name, lat: tripRow.transfer_lat, lon: tripRow.transfer_lon, stop_id: r.transfer_stop };
    const alight = { name: tripRow.alight_stop_name, lat: tripRow.alight_lat, lon: tripRow.alight_lon, stop_id: tripRow.alight_stop };
    // Clamp the access walk so it never starts before "now".
    const accStartMs = Math.max(queryDate.getTime(), realBoardDepMs - accSec * 1000);
    const legs: EnrichedLeg[] = [
      { mode: "WALK", from: { name: "", lat: from.lat, lon: from.lon }, to: boardStop,
        start_time: msToIso(accStartMs), end_time: abs(tripRow.board_dep_sec),
        duration_seconds: Math.round((realBoardDepMs - accStartMs) / 1000) },
      { mode: "BUS", from: boardStop, to: xfer,
        start_time: abs(tripRow.board_dep_sec), end_time: abs(tripRow.transfer_arr_sec),
        duration_seconds: Math.max(0, tripRow.transfer_arr_sec - tripRow.board_dep_sec),
        route_short_name: tripRow.board_short, route_id: tripRow.board_route, headsign: boardHeadsign },
      { mode: "BUS", from: xfer, to: alight,
        start_time: abs(tripRow.dest_board_sec), end_time: abs(tripRow.alight_arr_sec),
        duration_seconds: Math.max(0, tripRow.alight_arr_sec - tripRow.dest_board_sec),
        route_short_name: r.dest_short_name, route_id: r.dest_route_id, headsign: destHeadsign },
      { mode: "WALK", from: alight, to: { name: "Destination", lat: to.lat, lon: to.lon },
        start_time: abs(tripRow.alight_arr_sec), end_time: msToIso(serviceMidnightMs + (tripRow.alight_arr_sec + egrSec) * 1000), duration_seconds: egrSec },
    ];

    const startMs = new Date(legs[0].start_time).getTime();
    const endMs = new Date(legs[legs.length - 1].end_time).getTime();
    // Unified gc — score the bundle from its REAL legs EXACTLY like an OTP card
    // (otpGc), so a slow 58-min frequent bundle can't beat a faster 47-min route.
    // The bundle's frequency edge enters ONLY as the small combined-frequency
    // first-leg wait (setR.waitSec), never as a discount on in-vehicle time.
    let inVehB = 0;
    let walkB = 0;
    for (const lg of legs) {
      if (isWalk(lg.mode)) walkB += lg.duration_seconds;
      else inVehB += lg.duration_seconds;
    }
    const totalB = (endMs - startMs) / 1000;
    const otherWaitB = Math.max(0, totalB - inVehB - walkB);
    const accessSec = legs[0].duration_seconds; // leading access walk
    const realWaitB = Math.max(0, (realBoardDepMs - queryDate.getTime()) / 1000);
    const gapPenaltyB = W_WAIT * Math.max(0, realWaitB - accessSec - setR.waitSec);
    const accessConvexB =
      ACCESS_CONVEX_K * Math.max(0, accessSec - ACCESS_FREE_SEC) ** 2;
    // Same transfer/micro treatment as otpGc, computed from the bundle's real legs.
    const transitLegsB = legs.filter((lg) => !isWalk(lg.mode)).length;
    let microB = 0;
    for (const lg of legs)
      if (!isWalk(lg.mode) && lg.duration_seconds <= MICRO_RIDE_SEC)
        microB += 420 - lg.duration_seconds;
    const bundleGc =
      setR.waitSec + inVehB + W_WALK * walkB + accessConvexB + W_WAIT * otherWaitB +
      transferCost(Math.max(0, transitLegsB - 1)) + microB + gapPenaltyB;
    const repIdx = candidates.length + bundleItins.length;
    bundleItins.push({
      duration_seconds: Math.round((endMs - startMs) / 1000),
      start_time: legs[0].start_time,
      end_time: msToIso(endMs),
      transfers: 1,
      legs,
    });

    bundleCards.push({
      group_key: `BUNDLE:${r.board_parent}>${r.transfer_stop}>${r.dest_route_id}`,
      mode_pattern: "BUS-BUS",
      transfers: 1,
      duration_seconds: Math.round((endMs - startMs) / 1000),
      start_time: legs[0].start_time,
      end_time: msToIso(endMs),
      representative_idx: repIdx,
      is_bundle: true,
      transfer_stop: r.transfer_stop,
      combined_headway_sec: combinedHeadway ?? undefined,
      gc: bundleGc,
      transit_slots: [
        {
          mode: "BUS",
          from_name: "",
          to_name: "",
          lines: memberLines.map((m) => ({
            route_short_name: m.route_short_name ?? "",
            route_id: m.route_id,
            headsign: boardHeadsign,
          })),
        },
        {
          mode: "BUS",
          from_name: "",
          to_name: "",
          lines: [
            {
              route_short_name: r.dest_short_name,
              route_id: r.dest_route_id,
              headsign: destHeadsign,
            },
          ],
        },
      ],
      variant_idxs: [],
    });
  }

  // ── Direct one-seat recovery ──────────────────────────────────────────────
  // OTP's Pareto search drops a one-seat ride when some transfer arrives a few
  // minutes earlier (it keeps 24->47 and prunes the direct 24), but every app
  // (Moovit, Google, busnearby) shows the one-seat option and riders explicitly
  // want it ("where is 24 by itself?"). Recover it straight from the schedule:
  // any route with a real trip boarding near the origin AND alighting near the
  // dest on the SAME trip, soonest departure in window. Add only the ones not
  // already shown as a 0-transfer card, ranked by arrival, capped, and gated to a
  // competitive arrival (not a milk-run detour). Purely additive — drops nothing.
  {
    const MAX_DIRECT_RECOVER = 3;
    const directWinEnd = bundleAfterSec + 45 * 60;
    // short_names already on screen as a one-seat (0-transfer) card — but ONLY
    // count ones departing IN the recovery window. A far-future direct (OTP keeps
    // a lone 24 at 11:25 because it Pareto-pruned the 10:01 one in favor of 24->47)
    // gets far-future-cut downstream, so it must NOT suppress the in-window direct
    // this recovery exists to surface. Without the window gate the late 24 hid the
    // early 24 and the rider saw neither.
    const shownDirect = new Set<string>();
    for (const c of otpCards) {
      if (c.transfers !== 0) continue;
      const depSec = (new Date(c.start_time).getTime() - serviceMidnightMs) / 1000;
      if (depSec > directWinEnd) continue;
      for (const l of c.transit_slots[0]?.lines ?? [])
        if (l.route_short_name) shownDirect.add(l.route_short_name);
    }
    try {
      // Fetch the origin/dest stop catchments FIRST, as concrete id lists. Folding the
      // two ST_DWithin lookups into the main query made bun:sql bind the coords as
      // params, so Postgres planned them GENERICALLY (ignored the GiST index, wrong
      // cardinality) and the whole join blew up: 84ms in psql became 21s here. With
      // literal stop_id arrays the main query gets an index-friendly custom plan.
      const [oStopRows, dStopRows] = await Promise.all([
        sql`SELECT stop_id FROM stops WHERE ST_DWithin(geom, ST_SetSRID(ST_MakePoint(${from.lon}, ${from.lat}),4326)::geography, 350)` as Promise<Array<{ stop_id: string }>>,
        sql`SELECT stop_id FROM stops WHERE ST_DWithin(geom, ST_SetSRID(ST_MakePoint(${to.lon}, ${to.lat}),4326)::geography, 400)` as Promise<Array<{ stop_id: string }>>,
      ]);
      const oStopIds = oStopRows.map((r) => r.stop_id);
      const dStopIds = dStopRows.map((r) => r.stop_id);
      const directRows = (oStopIds.length === 0 || dStopIds.length === 0)
        ? []
        : ((await sql`
        WITH
        svc AS (
          SELECT t.trip_id, t.route_id, t.trip_headsign
          FROM trips t JOIN calendar c ON c.service_id = t.service_id
          WHERE c.start_date::date <= ${bundleServiceDate}::date
            AND c.end_date::date   >= ${bundleServiceDate}::date
            AND CASE EXTRACT(DOW FROM ${bundleServiceDate}::date)::int
              WHEN 0 THEN c.sunday WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday
              WHEN 3 THEN c.wednesday WHEN 4 THEN c.thursday WHEN 5 THEN c.friday
              WHEN 6 THEN c.saturday END = 1
        ),
        board AS (
          SELECT s.route_id, s.trip_id, s.trip_headsign, st.stop_id AS board_stop,
                 st.stop_sequence AS bseq,
                 EXTRACT(EPOCH FROM st.departure_time::interval)::int AS dep_sec
          FROM svc s
          JOIN stop_times st ON st.trip_id = s.trip_id
          WHERE st.stop_id IN ${sql(oStopIds)}
            AND COALESCE(st.pickup_type, 0) = 0
            AND EXTRACT(EPOCH FROM st.departure_time::interval)::int >= ${bundleAfterSec}
            AND EXTRACT(EPOCH FROM st.departure_time::interval)::int <= ${directWinEnd}
        ),
        joined AS (
          SELECT b.route_id, b.trip_id, b.trip_headsign, b.board_stop, b.bseq, b.dep_sec,
                 a.stop_id AS alight_stop,
                 MIN(EXTRACT(EPOCH FROM a.arrival_time::interval)::int) AS arr_sec
          FROM board b
          JOIN stop_times a ON a.trip_id = b.trip_id AND a.stop_sequence > b.bseq
          WHERE a.stop_id IN ${sql(dStopIds)}
            AND COALESCE(a.drop_off_type, 0) = 0
          GROUP BY b.route_id, b.trip_id, b.trip_headsign, b.board_stop, b.bseq, b.dep_sec, a.stop_id
        )
        SELECT DISTINCT ON (j.route_id)
               j.route_id, r.route_short_name, j.trip_headsign,
               j.board_stop, bs.stop_name AS bname,
               ST_Y(bs.geom::geometry) AS blat, ST_X(bs.geom::geometry) AS blon, j.dep_sec,
               j.alight_stop, als.stop_name AS aname,
               ST_Y(als.geom::geometry) AS alat, ST_X(als.geom::geometry) AS alon, j.arr_sec
        FROM joined j
        JOIN routes r ON r.route_id = j.route_id
        JOIN stops bs ON bs.stop_id = j.board_stop
        JOIN stops als ON als.stop_id = j.alight_stop
        ORDER BY j.route_id, j.dep_sec, j.arr_sec
      `) as Array<{
        route_id: string; route_short_name: string; trip_headsign: string | null;
        board_stop: string; bname: string; blat: number; blon: number; dep_sec: number;
        alight_stop: string; aname: string; alat: number; alon: number; arr_sec: number;
      }>);

      const builtArr = [...otpCards, ...bundleCards].map((c) =>
        new Date(c.end_time).getTime(),
      );
      const bestArr = builtArr.length ? Math.min(...builtArr) : Infinity;
      const COMPETITIVE_MS = 25 * 60 * 1000;

      const picks = directRows
        .filter((row) => !shownDirect.has(row.route_short_name))
        .map((row) => ({ row, arrMs: serviceMidnightMs + Number(row.arr_sec) * 1000 }))
        .filter(
          (p) => !Number.isFinite(bestArr) || p.arrMs <= bestArr + COMPETITIVE_MS,
        )
        .sort((a, b) => a.arrMs - b.arrMs)
        .slice(0, MAX_DIRECT_RECOVER);

      for (const { row } of picks) {
        const depSec = Number(row.dep_sec);
        const arrSec = Number(row.arr_sec);
        const absSec = (sec: number) => msToIso(serviceMidnightMs + sec * 1000);
        const boardStop = { name: row.bname, lat: Number(row.blat), lon: Number(row.blon), stop_id: row.board_stop };
        const alightStop = { name: row.aname, lat: Number(row.alat), lon: Number(row.alon), stop_id: row.alight_stop };
        const accSec = walkSec(from.lat, from.lon, boardStop.lat, boardStop.lon);
        const egrSec = walkSec(alightStop.lat, alightStop.lon, to.lat, to.lon);
        const realBoardMs = serviceMidnightMs + depSec * 1000;
        const accStartMs = Math.max(queryDate.getTime(), realBoardMs - accSec * 1000);
        const hs = row.trip_headsign ?? undefined;
        const legs: EnrichedLeg[] = [
          { mode: "WALK", from: { name: "", lat: from.lat, lon: from.lon }, to: boardStop,
            start_time: msToIso(accStartMs), end_time: absSec(depSec),
            duration_seconds: Math.round((realBoardMs - accStartMs) / 1000) },
          { mode: "BUS", from: boardStop, to: alightStop,
            start_time: absSec(depSec), end_time: absSec(arrSec),
            duration_seconds: Math.max(0, arrSec - depSec),
            route_short_name: row.route_short_name, route_id: row.route_id, headsign: hs },
          { mode: "WALK", from: alightStop, to: { name: "Destination", lat: to.lat, lon: to.lon },
            start_time: absSec(arrSec),
            end_time: msToIso(serviceMidnightMs + (arrSec + egrSec) * 1000),
            duration_seconds: egrSec },
        ];
        const startMs = new Date(legs[0].start_time).getTime();
        const endMs = serviceMidnightMs + (arrSec + egrSec) * 1000;
        let inVeh = 0;
        let walkD = 0;
        for (const lg of legs) {
          if (isWalk(lg.mode)) walkD += lg.duration_seconds;
          else inVeh += lg.duration_seconds;
        }
        const accessSec = legs[0].duration_seconds;
        const realWait = Math.max(0, (realBoardMs - queryDate.getTime()) / 1000);
        const hw = headwayMap.get(row.route_id) ?? DEFAULT_HEADWAY;
        const firstWait = combinedWaitSec([hw], [cvOf(row.route_short_name)]);
        const gapPenalty = W_WAIT * Math.max(0, realWait - accessSec - firstWait);
        const accessConvex =
          ACCESS_CONVEX_K * Math.max(0, accessSec - ACCESS_FREE_SEC) ** 2;
        const directGc =
          firstWait + inVeh + W_WALK * walkD + accessConvex + gapPenalty;
        const repIdx = candidates.length + bundleItins.length;
        bundleItins.push({
          duration_seconds: Math.round((endMs - startMs) / 1000),
          start_time: legs[0].start_time,
          end_time: msToIso(endMs),
          transfers: 0,
          legs,
        });
        bundleCards.push({
          group_key: `DIRECT:${row.route_id}`,
          mode_pattern: "BUS",
          transfers: 0,
          duration_seconds: Math.round((endMs - startMs) / 1000),
          start_time: legs[0].start_time,
          end_time: msToIso(endMs),
          representative_idx: repIdx,
          is_bundle: false,
          gc: directGc,
          transit_slots: [
            {
              mode: "BUS",
              from_name: boardStop.name,
              to_name: alightStop.name,
              from_stop_id: boardStop.stop_id,
              lines: [{ route_short_name: row.route_short_name, route_id: row.route_id, headsign: hs }],
            },
          ],
          variant_idxs: [],
        });
        shownDirect.add(row.route_short_name);
      }
    } catch (err) {
      console.error("[plan/otp2] direct one-seat recovery failed:", err);
    }
  }

  // ── Per-line dedupe, scoped per destination ──────────────────────────────
  // A boarding line shouldn't appear in two cards to the SAME destination —
  // keep it on its lowest-gc card (now unified, so the comparison is fair: a
  // bundle can legitimately own a line over a single-line card and vice versa)
  // and strip it from the rest. Different destinations keep the line
  // (90->347 and 90->34/39 both stay).
  const firstLines = (card: OtpCard) => card.transit_slots[0]?.lines ?? [];
  const destSig = (card: OtpCard) =>
    (card.transit_slots[card.transit_slots.length - 1]?.lines ?? [])
      .map((l) => l.route_short_name)
      .sort()
      .join(",");

  let all = [...otpCards, ...bundleCards];

  // ── Final-leg (egress) Spiess-Florian merge — ALL cards ───────────────────
  // Two+ cards that share the SAME boarding station AND the SAME transfer stop,
  // differing only in the destination line boarded AT that transfer, are ONE rider
  // choice: "transfer here, take whichever of these comes first." This applies to
  // recovered bundle cards (47/48->189 and 47/48->2 via שד׳ רוקח) AND to plain OTP
  // cards (347->24 and 347->608 via the same stop): busnearby shows them as separate
  // line-centric rows, but Nativ is card-centric, so we collapse them into one richer
  // card (347 -> 24/608) with the parallel egress options visible. The board key is
  // the parent_station, so genuinely different boarding stops (289 vs 24) never merge.
  // DROP a dest line that arrives >EGRESS_BAND after the earliest (dominated, not a
  // co-choice). Representative = earliest arrival, so its concrete times stay honest.
  const EGRESS_BAND_MS = 12 * 60 * 1000; // a dest line >6 min slower isn't a co-choice
  {
    // (board parent_station > transfer stop) key, derived for BOTH card kinds.
    const mergeKey = (c: OtpCard): string | null => {
      if (c.transfers !== 1) return null; // single transfer point only
      if (c.is_bundle) {
        const p = c.group_key.slice(c.group_key.indexOf(":") + 1).split(">");
        return p.length >= 3 ? `${c.mode_pattern}|${p[0]}>${p[1]}` : null;
      }
      const s0 = c.transit_slots[0];
      const board = s0?.from_parent;
      const transfer = s0?.to_stop_id ?? s0?.to_parent; // first-leg alight = the transfer
      return board && transfer ? `${c.mode_pattern}|${board}>${transfer}` : null;
    };
    const groups = new Map<string, OtpCard[]>();
    for (const c of all) {
      const k = mergeKey(c);
      if (k) (groups.get(k) ?? groups.set(k, []).get(k)!).push(c);
    }
    const absorbed = new Set<OtpCard>();
    const arrOf = (c: OtpCard) => new Date(c.end_time).getTime();
    for (const grp of groups.values()) {
      if (grp.length < 2) continue;
      grp.sort((a, b) => arrOf(a) - arrOf(b));
      const rep = grp[0];
      const repArr = arrOf(rep);
      const destSeen = new Map<string, OtpLineInfo>(); // by short_name
      for (const c of grp) {
        // Beyond the co-choice band: NOT a parallel egress (you wouldn't wait for
        // it), so leave it as its own card — the dominance pass decides if it lives.
        // (Additive merge: we combine near-ties into a richer card but never DROP a
        // distinct slower option here, which used to thin the reference ODs.)
        if (arrOf(c) > repArr + EGRESS_BAND_MS) continue;
        for (const l of c.transit_slots[c.transit_slots.length - 1]?.lines ?? [])
          if (l.route_short_name && !destSeen.has(l.route_short_name))
            destSeen.set(l.route_short_name, l);
        if (c !== rep) absorbed.add(c);
      }
      const lastSlot = rep.transit_slots[rep.transit_slots.length - 1];
      if (lastSlot)
        lastSlot.lines = [...destSeen.values()].sort(
          (a, b) =>
            (parseInt(a.route_short_name, 10) || 1e9) -
            (parseInt(b.route_short_name, 10) || 1e9),
        );
      // Stable group_key reflecting the merged dest set (client id uniqueness).
      const kp = mergeKey(rep)!.split("|")[1];
      rep.group_key = `${rep.is_bundle ? "BUNDLE" : "MERGE"}:${kp}>${[...destSeen.keys()].sort().join("/")}`;
    }
    all = all.filter((c) => !absorbed.has(c));
  }

  // Bundle itineraries skipped the early backfill (built after it) — backfill them
  // now (operator color/route_type/parent_station on their legs, the grey-347 fix)
  // and attach a representative trip_id + shape so the trip detail and the map treat
  // a bundle leg exactly like an OTP-native one. Both passes are independent field
  // writes over the same legs, so run them together.
  if (bundleItins.length > 0) {
    await Promise.all([
      backfill(bundleItins).catch((err) =>
        console.error("[plan/otp2] bundle backfill failed:", err),
      ),
      attachBundleLegMeta(bundleItins),
    ]);
  }

  const allItins = [...candidates, ...bundleItins];
  // The line a card's representative itinerary ACTUALLY boards first — must never be
  // stripped from the badge, else the card shows a line the trip detail doesn't use
  // (the "badge 48 / inside 24" bug).
  const repBoardLine = (c: OtpCard): string => {
    const legs = (allItins[c.representative_idx]?.legs ?? []).filter(
      (l) => !isWalk(l.mode),
    );
    return legs[0]?.route_short_name ?? "";
  };
  const byDest = new Map<string, OtpCard[]>();
  for (const card of all) {
    const k = destSig(card);
    (byDest.get(k) ?? byDest.set(k, []).get(k)!).push(card);
  }
  for (const group of byDest.values()) {
    const best = new Map<string, OtpCard>();
    for (const card of group)
      for (const l of firstLines(card)) {
        const b = best.get(l.route_short_name);
        if (!b || (card.gc ?? 1e9) < (b.gc ?? 1e9))
          best.set(l.route_short_name, card);
      }
    for (const card of group) {
      const slot = card.transit_slots[0];
      const keep = repBoardLine(card);
      if (slot)
        slot.lines = slot.lines.filter(
          (l) =>
            best.get(l.route_short_name) === card || l.route_short_name === keep,
        );
    }
  }
  const walkOf = (c: OtpCard) => {
    const it = allItins[c.representative_idx];
    let total = 0;
    let max = 0;
    for (const l of it?.legs ?? [])
      if (isWalk(l.mode)) {
        total += l.duration_seconds;
        max = Math.max(max, l.duration_seconds);
      }
    return { total, max };
  };
  const isLongWalkDirect = (card: OtpCard): boolean => {
    if (card.mode_pattern === "WALK" || card.transfers !== 0) return false;
    const w = walkOf(card);
    // Only ABSURD walks (>25 min one leg, or >40 min total). A direct line with a
    // 16-22 min access/egress walk is a legitimate fewer-transfers option that
    // Google and Moovit both surface (corpus #10 direct 397 @22min access, #12
    // direct 150 @19min egress); the gc already ranks it by its walk cost, so we
    // keep it as an option instead of forcing a transfer. The original target was
    // "347 with 34 min on foot" — a single 34-min leg, still caught by max>1500.
    return w.max > 1500 || w.total > 2400;
  };
  // How many transit cards are NOT degenerate long-walk-directs — i.e. real
  // alternatives. A long-walk direct (347 with 34 min on foot) is dropped only
  // when such an alternative exists; if it's the only way there (intercity train
  // whose station is a 16-min walk from the destination, corpus #8), keep it —
  // emptying the result is worse than a long egress.
  const viableTransitAlts = all.filter(
    (c) => c.mode_pattern !== "WALK" && !isLongWalkDirect(c),
  ).length;
  all = all.filter((card) => {
    if (card.mode_pattern === "WALK") return true;
    // Degenerate: a transit slot with no named line (unresolved OTP leg).
    if (
      !card.transit_slots.every((s) =>
        (s.lines ?? []).some((l) => l.route_short_name),
      )
    )
      return false;
    if (isLongWalkDirect(card) && viableTransitAlts > 0) return false;
    return true;
  });

  // Mid-trip micro-transfer cleanup. A transit leg ridden <=3 min over a WALKABLE
  // distance that is a true MIDDLE leg (not first access, not last egress) is the
  // "ride one stop between transfers" junk (OTP #3331). Both guards matter: a short
  // EGRESS bus — the final hop off an intercity TRAIN to the destination — is a
  // legitimate connection (this filter was silently DROPPING every intercity train
  // whose last 500m was a quick bus, the "where are the trains??" bug), and a
  // short-but-FAR leg covers real ground you can't walk. Junky access/egress micros
  // are demoted by the soft microTransferPenalty in gc + the card cap instead of
  // dropped. Drop only while >=2 clean transit cards remain.
  const MICRO_DIST_M = 600; // <=~8 min on foot: a leg this short you'd just walk
  const hasMidMicro = (c: OtpCard): boolean => {
    if (c.mode_pattern === "WALK") return false;
    const transit = (allItins[c.representative_idx]?.legs ?? []).filter(
      (l) => !isWalk(l.mode),
    );
    return transit.some(
      (l, idx) =>
        idx > 0 &&
        idx < transit.length - 1 && // MIDDLE leg only — never access or egress
        l.duration_seconds <= MICRO_RIDE_SEC &&
        (l.distance_m ?? Infinity) < MICRO_DIST_M,
    );
  };
  if (all.filter((c) => c.mode_pattern !== "WALK" && !hasMidMicro(c)).length >= 2) {
    all = all.filter((c) => !hasMidMicro(c));
  }

  // Absurd access detour: a leading walk to the FIRST boarding that is both long
  // in absolute terms AND far worse than the best available access — drop it
  // (e.g. a 28-min / 2 km walk to catch line 910 when 3-7 min options exist).
  // The convex GC already ranks it last; this stops it from filling a visible
  // slot. Relative + floored, so a genuinely remote OD (every access walk long)
  // keeps its cards.
  const leadWalkSec = (c: OtpCard) => {
    let lead = 0;
    for (const l of allItins[c.representative_idx]?.legs ?? []) {
      if (isWalk(l.mode)) lead += l.duration_seconds;
      else break;
    }
    return lead;
  };
  const transitLeads = all
    .filter((c) => c.mode_pattern !== "WALK")
    .map(leadWalkSec);
  if (transitLeads.length > 0) {
    const minLead = Math.min(...transitLeads);
    all = all.filter(
      (c) =>
        c.mode_pattern === "WALK" ||
        !(leadWalkSec(c) > 900 && leadWalkSec(c) > minLead + 720),
    );
  }

  // Far-future cutoff: when near-term options exist, drop cards that don't leave
  // for too long after the soonest option (kills 2h-out ghosts). CONDITIONAL on how
  // many distinct route FAMILIES survive: on dense ODs 60 min is plenty, but on a
  // sparse / intercity OD (few families, long headways) the next departures are
  // legitimate options the apps show, so widen to 90/120 min instead of starving the
  // list (Haifa->Nahariya lost 5 of 11 cards to a flat 60-min cut). Anchor is
  // relative, so genuinely sparse ODs keep their cards.
  const depMsOf = (c: OtpCard) => {
    const it = allItins[c.representative_idx];
    return it ? new Date(it.start_time).getTime() : Infinity;
  };
  const transitNow = all.filter((c) => c.mode_pattern !== "WALK");
  const transitDeps = transitNow.map(depMsOf).filter((n) => Number.isFinite(n));
  if (transitDeps.length > 0) {
    const families = new Set(
      transitNow.map(
        (c) =>
          `${c.transit_slots[0]?.from_parent}>${c.transit_slots[c.transit_slots.length - 1]?.to_parent}`,
      ),
    ).size;
    const railLed = transitNow.some((c) =>
      (allItins[c.representative_idx]?.legs ?? []).some(
        (l) => l.mode.toUpperCase() === "RAIL",
      ),
    );
    const windowMin = families >= 6 ? 60 : railLed ? 120 : 90;
    const cutoff = Math.min(...transitDeps) + windowMin * 60 * 1000;
    all = all.filter((c) => c.mode_pattern === "WALK" || depMsOf(c) <= cutoff);
  }

  // Intercity flag (straight-line origin->dest >= 40 km). On a long trip the rider
  // is choosing among DIFFERENT feeders to a far station and among the next few
  // DEPARTURES of the same train — Moovit shows 5-7 such options (61/55->train,
  // 90->train, 126->train, the next train 30 min later). Our urban-tuned dominance
  // treats all of these as redundant (same far dest, "laggard" arrival) and collapses
  // to 1-2 cards. The relaxations below (wider laggard, higher floor, departure-aware
  // restore) are gated on this flag so urban ODs are untouched. 40 km separates
  // metro-internal trips (Jab->Reichman 12 km) from intercity (Jab->Jlm 55 km,
  // TLV->Haifa 80 km, RamatGan->Jlm 53 km).
  const isIntercity =
    haversineM(from.lat, from.lon, to.lat, to.lon) >= 40_000;

  // Arrival dominance: drop a transit card that another transit card beats on
  // arrival by a CLEAR margin (>=20 min) without costing more transfers or
  // materially more walking. This removes options that are simply far slower to
  // the same place (572->25 arriving 44 min after 24/48->25/125/189, 47/48->2 via
  // a worse stop arriving 51 min late) — these only became visible once the
  // egress-merge freed cap slots. The 20-min margin is deliberate: distinct
  // parallel boardings arriving within the band are ALL kept (the V4-Pareto
  // regression came from dropping sub-tolerance near-ties; this fires only on
  // cards another option clearly dominates). A simpler card (fewer transfers) is
  // never dropped for a faster busier one — the transfers<= guard protects it.
  // Carve-out: a long-walk DIRECT (a 0-transfer card with a >15-min single walk,
  // e.g. the 48 to Reichman with a 20-min egress hike) normally keeps its
  // fewer-transfers protection. But the "fewer transfers" benefit is meant to save
  // EFFORT — when the direct is BOTH ~15 min slower AND walks far more than a
  // transit option, the transfer-free framing is a lie (you walk 20 min instead).
  // Such a card loses protection and is dominated. Competitive long-walk directs
  // (corpus #10 397 @22-min access, #12 150 @19-min egress) have NO faster low-walk
  // alternative, so this never fires on them.
  const LONGWALK_ARR_MS = 15 * 60 * 1000;
  const arrMsOf = (c: OtpCard) => {
    const it = allItins[c.representative_idx];
    return it ? new Date(it.end_time).getTime() : Infinity;
  };
  // "Soft" drops are REDUNDANT-but-valid alternatives (same-family near-dupes,
  // cross-family laggards, direct-shadowed same-station transfers). They are removed
  // for cleanliness, but if a trip would otherwise be left too sparse we restore the
  // best of them so the rider still sees alternatives like the apps do. "Hard" drops
  // (absurd walks) are genuine junk and never come back.
  const softDropped = new Set<OtpCard>();
  // Keep at least this many transit cards when available. Intercity ODs get a higher
  // floor (6) because the rider genuinely wants several feeder/next-departure options
  // to a far station, which is what Moovit shows; urban stays at 4 (clutter control).
  const ALTERNATIVE_FLOOR = isIntercity ? 6 : 4;
  // final transit alight coordinate of a card (the destination it actually reaches)
  const finalAlightOf = (c: OtpCard) => {
    const legs = (allItins[c.representative_idx]?.legs ?? []).filter(
      (l) => !isWalk(l.mode),
    );
    const last = legs[legs.length - 1];
    return last ? { lat: last.to.lat, lon: last.to.lon } : null;
  };
  // Two cards reach the SAME destination if they drop at the same point (<=250m) OR
  // both drop within reach of the actual trip destination. The second clause is what
  // catches 61->161 (drops 281m from dest) vs the 61/65 direct (drops 40m from dest):
  // their drop POINTS are 320m apart, but both are AT the destination, so the slower
  // transfer is still redundant. A transfer that drops FAR from the dest (a long
  // egress to a genuinely different place) reaches neither and is kept.
  const DEST_REACH_M = 400;
  const reachesDest = (c: OtpCard): boolean => {
    const pt = finalAlightOf(c);
    return pt !== null && haversineM(pt.lat, pt.lon, to.lat, to.lon) <= DEST_REACH_M;
  };
  const sameDestination = (a: OtpCard, b: OtpCard): boolean => {
    const pa = finalAlightOf(a);
    const pb = finalAlightOf(b);
    if (!pa || !pb) return false;
    return (
      haversineM(pa.lat, pa.lon, pb.lat, pb.lon) <= 250 ||
      (haversineM(pa.lat, pa.lon, to.lat, to.lon) <= DEST_REACH_M &&
        haversineM(pb.lat, pb.lon, to.lat, to.lon) <= DEST_REACH_M)
    );
  };
  {
    const transit = all.filter((c) => c.mode_pattern !== "WALK");
    // FAMILY-AWARE dominance. A "family" = (boarding station, dest station, trunk line
    // = the longest-riding leg). Dominance is judged WITHIN a family, so distinct
    // boardings/trunks that arrive a bit later (busnearby's 531->48, a different
    // boarding than 347->24) are NOT globally dropped just for being slower — that is
    // what thinned us to 2 cards. A separate CROSS-family laggard cut still removes
    // genuine junk that arrives far after the best with no simplicity gain (572->25,
    // +44 min). The walk-junk rules stay global (correctness, not coverage).
    const trunkOf = (c: OtpCard): string => {
      const legs = (allItins[c.representative_idx]?.legs ?? []).filter(
        (l) => !isWalk(l.mode),
      );
      let best: EnrichedLeg | null = null;
      let bd = -1;
      for (const l of legs)
        if (l.duration_seconds > bd) {
          bd = l.duration_seconds;
          best = l;
        }
      return best
        ? best.mode.toUpperCase() === "RAIL"
          ? "RAIL"
          : best.route_short_name ?? ""
        : "";
    };
    const famKey = (c: OtpCard) =>
      `${c.transit_slots[0]?.from_parent}|${c.transit_slots[c.transit_slots.length - 1]?.to_parent}|${trunkOf(c)}`;
    const fam = new Map(transit.map((c) => [c, famKey(c)] as const));
    const IN_FAM_MS = 12 * 60 * 1000; // within a family, a >=12-min-earlier card wins
    // Cross-family laggard cut: removes genuine junk arriving far after the best with
    // no simplicity gain. On INTERCITY ODs we disable it (set huge) — a train leaving
    // 40-60 min later is a legitimate "next departure" the apps show, not junk, and the
    // far-future cutoff (120 min for rail-led) already bounds the window. Urban keeps
    // the tight cut.
    const LAGGARD_MS =
      (isIntercity ? 999 : transit.length >= 6 ? 35 : 50) * 60 * 1000;
    const hardDropped = new Set<OtpCard>();
    for (const c of transit) {
      const cLongWalkDirect = c.transfers === 0 && walkOf(c).max > 900;
      const cAbsurdWalk = walkOf(c).max > 1320; // a >22-min single walk is junk on any card
      let hard = false;
      let soft = false;
      for (const d of transit) {
        if (d === c) continue;
        // Within a family, a >=12-min-earlier card dominates a NEAR-DUPLICATE departure
        // (boards <20 min apart). A genuinely later departure (>=20 min after) survives
        // as a distinct "next departure" the apps show — departure-spread.
        const inFamDom =
          fam.get(d) === fam.get(c) &&
          arrMsOf(d) <= arrMsOf(c) - IN_FAM_MS &&
          depMsOf(c) - depMsOf(d) < 20 * 60 * 1000 &&
          d.transfers <= c.transfers &&
          walkOf(d).total <= walkOf(c).total + 240;
        const laggardDom =
          arrMsOf(d) <= arrMsOf(c) - LAGGARD_MS && d.transfers <= c.transfers;
        const longWalkDom =
          cLongWalkDirect &&
          arrMsOf(d) <= arrMsOf(c) - LONGWALK_ARR_MS &&
          walkOf(d).total + 480 <= walkOf(c).total; // d walks >=8 min less
        const absurdWalkDom =
          cAbsurdWalk &&
          arrMsOf(d) <= arrMsOf(c) + 5 * 60 * 1000 && // d arrives within +5 min
          walkOf(d).max + 900 <= walkOf(c).max; // d's longest walk >=15 min shorter
        if (longWalkDom || absurdWalkDom) hard = true; // junk walk — never restore
        else if (inFamDom || laggardDom) soft = true; // redundant alternative
      }
      if (hard) hardDropped.add(c);
      else if (soft) softDropped.add(c);
    }
    all = all.filter((c) => !hardDropped.has(c)); // soft drops handled by the floor below
  }

  // ── Direct-shadow dominance (boarding a direct line, then transferring) ───
  // Theory (Spiess-Florian / Chriqui-Robillard): the redundant case the rider keeps
  // flagging (61->161, the 24 inside 24/25/125/126->47) is BOARDING A LINE THAT IS
  // ITSELF DIRECT to the destination and then getting off to transfer — the optimal
  // strategy never does this unless the transfer beats riding that line to the end by
  // more than the ~10-min interchange penalty (Wardman 2004). So:
  //  - drop a transfer card whose EVERY boarding line is a direct line to the dest
  //    (e.g. 61->161: you'd just ride 61), unless it's >10 min faster than the direct;
  //  - PRUNE a direct boarding line out of a card that also has non-direct boarders
  //    (24 out of 24/25/125/126->47, leaving 25/125/126->47), keeping the rep's own
  //    line so the badge still matches the trip.
  // A transfer that boards a NON-direct line (189->walk, 33->161, a light-rail detour)
  // is a genuine alternative and is kept. This is narrower than shadowing every
  // slower same-destination transfer, which over-pruned real options.
  const SHADOW_SAVE_MS = 10 * 60 * 1000; // Wardman interchange penalty (~10 min)
  {
    const transit = all.filter((c) => c.mode_pattern !== "WALK");
    // short_names of accessible direct lines that reach the destination
    const directLines = new Set<string>();
    let bestDirectArr = Infinity;
    for (const c of transit) {
      if (c.transfers !== 0 || accessWalkSec(c) > 600 || !reachesDest(c)) continue;
      bestDirectArr = Math.min(bestDirectArr, arrMsOf(c));
      for (const l of c.transit_slots[0]?.lines ?? [])
        if (l.route_short_name) directLines.add(l.route_short_name);
    }
    if (directLines.size > 0) {
      for (const c of transit) {
        if (c.transfers === 0) continue;
        const slot = c.transit_slots[0];
        if (!slot) continue;
        const nonDirect = slot.lines.filter(
          (l) => !directLines.has(l.route_short_name),
        );
        if (nonDirect.length === 0) {
          // every boarding line is direct -> redundant "ride a direct line then
          // transfer", unless it reaches the dest >10 min faster than the direct
          if (reachesDest(c) && arrMsOf(c) >= bestDirectArr - SHADOW_SAVE_MS)
            softDropped.add(c);
        } else if (nonDirect.length < slot.lines.length) {
          // mixed: strip the direct boarders, but keep the rep's line (badge==rep)
          const repL = repBoardLine(c);
          slot.lines = slot.lines.filter(
            (l) =>
              !directLines.has(l.route_short_name) ||
              l.route_short_name === repL,
          );
        }
      }
    }
  }

  // ── Alternative floor ─────────────────────────────────────────────────────
  // The dominance + direct-shadow passes are deliberately aggressive (the rider
  // hates redundant clutter), but on a direct-dominated OD they can leave just the
  // one direct — too sparse. So when the surviving transit cards fall below
  // ALTERNATIVE_FLOOR, restore the best soft-dropped alternatives (earliest arrival
  // first) up to the floor. The rider keeps the clean top result AND a few options,
  // matching what Moovit/busnearby/Google show. Hard junk (absurd walks) stays gone.
  {
    const survivors = all.filter(
      (c) => c.mode_pattern !== "WALK" && !softDropped.has(c),
    );
    const restoreN = Math.max(0, ALTERNATIVE_FLOOR - survivors.length);
    // A candidate is only worth restoring if NO already-shown option to the same
    // destination already beats it on arrival with no more transfers. This is the
    // guard that was missing: it stops the floor from resurrecting a same-station
    // transfer that arrives AFTER the direct (the 24/25/125/126->47 at 10:43 vs the
    // 24/48 direct at 10:32 — strictly worse, never an "alternative"). A card to a
    // genuinely different destination is never dominated this way, so it can return.
    // A survivor dominates a candidate only if it reaches the same destination no
    // later with no more transfers. On INTERCITY ODs we add a DEPARTURE-proximity
    // requirement: an earlier-arriving survivor only dominates a candidate that leaves
    // in the same ~15-min wave. A train leaving 40 min later (90->train at 10:45 vs
    // 61->train at 09:44) is a distinct "next departure", not a redundant copy, so it
    // survives — exactly the option-spread Moovit shows. Urban keeps the strict guard
    // (the 24/25/125/126->47 @10:43 vs 24/48 @10:32 dedupe, same wave, still fires).
    const SAME_WAVE_MS = 15 * 60 * 1000;
    const dominatedBySurvivor = (c: OtpCard): boolean =>
      survivors.some(
        (d) =>
          sameDestination(c, d) &&
          arrMsOf(d) <= arrMsOf(c) &&
          d.transfers <= c.transfers &&
          (!isIntercity || Math.abs(depMsOf(d) - depMsOf(c)) <= SAME_WAVE_MS),
      );
    const restore = new Set<OtpCard>();
    for (const c of [...softDropped]
      .filter((c) => c.mode_pattern !== "WALK")
      .sort((a, b) => arrMsOf(a) - arrMsOf(b))) {
      if (restore.size >= restoreN) break;
      if (dominatedBySurvivor(c)) continue; // strictly worse than something shown -> stays dropped
      restore.add(c);
    }
    all = all.filter((c) => !softDropped.has(c) || restore.has(c));
  }

  // Collapse same-label lines within a slot (several Israel Railways routes all
  // labeled "רכבת" → one train badge). Distinct short_names (a real 24/25/125/126
  // bundle) are untouched.
  for (const card of all)
    for (const slot of card.transit_slots) {
      const seen = new Set<string>();
      slot.lines = slot.lines.filter((l) => {
        const k = l.route_short_name ?? "";
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    }

  // Dedup by DISPLAYED chain: two cards whose visible primary line per slot is the
  // same read as one rider choice — showing "50→370" or "24→31" twice wastes a
  // visible slot (corpus #7,#16), even when the underlying bundles differ in their
  // alternate connectors. Key on the primary (numerically-lowest) line per slot,
  // matching the badge the rider sees; keep the cheapest-gc instance. A genuinely
  // different route (25→347 vs 608→347) has a different primary and survives.
  const primaryOf = (names: string[]): string => {
    const sorted = [...names].filter(Boolean).sort((a, b) => {
      const na = Number(a), nb = Number(b);
      const an = !Number.isNaN(na), bn = !Number.isNaN(nb);
      if (an && bn) return na - nb;
      if (an) return -1;
      if (bn) return 1;
      return a.localeCompare(b);
    });
    return sorted[0] ?? "";
  };
  const chainSig = (c: OtpCard) =>
    c.mode_pattern === "WALK"
      ? "WALK"
      : c.transit_slots
          .map((s) => primaryOf((s.lines ?? []).map((l) => l.route_short_name)))
          .join(">");
  const bySig = new Map<string, OtpCard>();
  for (const c of all) {
    const k = chainSig(c);
    const prev = bySig.get(k);
    if (!prev || (c.gc ?? 1e9) < (prev.gc ?? 1e9)) bySig.set(k, c);
  }
  all = [...bySig.values()];

  // Single unified ranking by expected cost (OTP cards and bundles compete in
  // the same space), capped to a Moovit-sized handful.
  const ranked = [...all].sort((a, b) => (a.gc ?? 1e9) - (b.gc ?? 1e9));

  // Near-tie simplicity — the "band of indifference". Riders (and production
  // planners) accept a few extra minutes to avoid a transfer: Google takes a
  // route 14 min slower to drop one (docs/corpus-comparison.md #13,#3,#16). The
  // gc sort escalates the transfer penalty, but a faster busier card can still
  // edge out a simpler one inside the band. So walking the ranked list, if a
  // strictly-simpler card (>=1 fewer transfer, no extra walking) sits below a
  // leader yet arrives within the band (5 min for 1 fewer transfer, 8 for 2+),
  // promote it. Tight band + no-extra-walk guard keep it from resurrecting junk.
  const arrMs = (c: OtpCard) =>
    c.end_time ? new Date(c.end_time).getTime() : Infinity;
  for (let i = 0; i < ranked.length; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      const lead = ranked[i];
      const cand = ranked[j];
      if (lead.mode_pattern === "WALK" || cand.mode_pattern === "WALK") continue;
      const saved = lead.transfers - cand.transfers;
      if (saved < 1) continue;
      // A transfer is worth ~8-10 in-vehicle minutes (Guo & Wilson), and Google
      // accepts +14 min to drop one (corpus #13). A card that reaches ZERO
      // transfers (a single direct line/bundle) is especially preferred — riders
      // overwhelmingly want "just take the 24" over "take X, change to Y" — so it
      // earns the most generous band (14 min later arrival, +10 min extra walk).
      // Transfer-to-fewer-transfers reductions get 12 (>=2 saved) / 11 (1 saved).
      const reachesDirect = cand.transfers === 0;
      const bandMin = reachesDirect ? 14 : saved >= 2 ? 12 : 11;
      const walkSlack = reachesDirect ? 600 : 300;
      const laterMin = (arrMs(cand) - arrMs(lead)) / 60000;
      if (laterMin <= bandMin && walkOf(cand).total <= walkOf(lead).total + walkSlack) {
        ranked.splice(j, 1);
        ranked.splice(i, 0, cand);
        break;
      }
    }
  }
  // Cap a little wider than the display limit so the post-enrichment display dedup
  // (below) still leaves a full set after collapsing any enrichment-induced visual
  // duplicates.
  let cards = ranked.slice(0, OTP_MAX_CARDS + 4);

  const __tPreEnrich = Date.now();
  // ── Parallel-line enrichment (strict common-lines, EVERY bus slot) ───────
  // OTP/Pareto returns only the FASTEST line per leg and prunes its parallels —
  // so "25 -> 347" really means "24/25/125/126 -> 347". For EVERY bus slot we
  // union the lines that serve the SAME (boarding_parent -> alighting_parent)
  // corridor in the next hour (source: "enriched"). Strict on BOTH endpoints,
  // which is the substitutability rule a rider actually cares about:
  //   - ADDS true parallels (24/125/126 share 25's board AND alight) — incl.
  //     first legs, which the old dest-only pass never touched.
  //   - does NOT fold different alightings (66 vs 90 share a board but alight at
  //     different parents — the old "66-vs-90 fold" can't happen here).
  //   - does NOT fold different corridors (172 vs 25/125 don't share a board) —
  //     the looseness of the old find_dest_lines (board + dest-proximity) is gone.
  // Tradeoff vs the old dest-proximity pass: dest lines that land at sibling
  // poles under DIFFERENT parent_stations (e.g. 34/39) no longer auto-group.
  try {
    const serviceDate = computeServiceDateInIdt(queryIso);
    const winStart = queryTimeOffsetSeconds(queryDate, serviceDate);
    const winEnd = winStart + ENRICHMENT_WINDOW_MINUTES_DEFAULT * 60;

    // Collect every unique (boarding_parent, alighting_parent) pair across all
    // bus slots, query them in parallel, then merge missing short_names.
    type Slot = OtpCard["transit_slots"][number];
    const slotRefs: Array<{ slot: Slot; key: string }> = [];
    const pairs = new Map<string, { b: string; a: string }>();
    for (const card of cards) {
      for (const slot of card.transit_slots) {
        if (slot.mode.toUpperCase() !== "BUS") continue;
        const b = slot.from_parent;
        const a = slot.to_parent;
        if (!b || !a) continue;
        const key = `${b}|${a}`;
        slotRefs.push({ slot, key });
        if (!pairs.has(key)) pairs.set(key, { b, a });
      }
    }
    if (pairs.size > 0) {
      const cache = new Map<string, Awaited<ReturnType<typeof findEnrichmentLines>>["candidates"]>();
      await Promise.all(
        [...pairs.entries()].map(async ([key, p]) => {
          try {
            const r = await findEnrichmentLines(sql, p.b, p.a, serviceDate, winStart, winEnd);
            cache.set(key, r.candidates);
          } catch {
            cache.set(key, []);
          }
        }),
      );

      // Pole-proximity gate. A candidate boards SOMEWHERE in the slot's
      // boarding cluster (parent_station), but that cluster can span ~100m
      // and different street corners. A rider only treats "24/48 from here"
      // as one option if both actually leave the SAME pole (or a co-located
      // one a few steps away). 48 boards אבן גבירול/פרופ' שור; 24 boards
      // אבן גבירול/פנקס 83m up the street — busnearby shows these as TWO
      // cards, never merged. Gate: only union a candidate whose boarding
      // pole is within ENRICH_POLE_M of the slot's representative boarding
      // pole (slot.from_stop_id). Same-name split poles (two אבן גבירול/פנקס
      // poles ~39m apart) stay merged; the 83m different-corner case splits.
      const ENRICH_POLE_M = 50;
      const poleIds = new Set<string>();
      for (const { slot } of slotRefs) {
        if (slot.from_stop_id) poleIds.add(slot.from_stop_id);
      }
      for (const cands of cache.values())
        for (const c of cands)
          if (c.boarding_stop_id) poleIds.add(c.boarding_stop_id);
      const poleLoc = new Map<string, { lat: number; lon: number }>();
      if (poleIds.size > 0) {
        try {
          const rows = (await sql`
            SELECT stop_id,
                   ST_Y(geom::geometry) AS lat,
                   ST_X(geom::geometry) AS lon
            FROM stops
            WHERE stop_id IN ${sql([...poleIds])}
          `) as Array<{ stop_id: string; lat: number; lon: number }>;
          for (const r of rows)
            poleLoc.set(r.stop_id, { lat: Number(r.lat), lon: Number(r.lon) });
        } catch (e) {
          console.error("[plan/otp2] enrich pole-coord lookup failed:", e);
        }
      }
      const nearRepPole = (
        slot: OtpCard["transit_slots"][number],
        candBoardStop: string | undefined,
      ): boolean => {
        const repId = slot.from_stop_id;
        // No rep pole or no candidate pole known: keep prior behavior (don't
        // drop) — the gate only ACTS when it can prove the poles are far apart.
        if (!repId || !candBoardStop) return true;
        if (repId === candBoardStop) return true;
        const a = poleLoc.get(repId);
        const b = poleLoc.get(candBoardStop);
        if (!a || !b) return true;
        return haversineM(a.lat, a.lon, b.lat, b.lon) <= ENRICH_POLE_M;
      };

      for (const { slot, key } of slotRefs) {
        const cands = cache.get(key) ?? [];
        if (!cands.length) continue;
        const have = new Set(slot.lines.map((l) => l.route_short_name));
        for (const c of cands) {
          if (slot.lines.length >= 5) break; // keep the glyph readable
          if (have.has(c.route_short_name)) continue;
          if (!nearRepPole(slot, c.boarding_stop_id)) continue;
          have.add(c.route_short_name);
          slot.lines.push({
            route_short_name: c.route_short_name,
            route_id: c.route_id,
            route_type: c.route_type,
            agency_id: c.agency_id ?? undefined,
            headsign: c.headsign ?? undefined,
            source: "enriched",
          });
        }
      }
    }
  } catch (err) {
    console.error("[plan/otp2] parallel-line enrichment failed:", err);
  }
  const __enrichMs = Date.now() - __tPreEnrich;

  // Clean enrichment's cross-slot pollution: enrichment adds parallel lines per slot,
  // and a long direct line (the 24 in route 22826) gets tagged onto BOTH the board AND
  // the egress slot of a transfer card (47->25/125 became 47/24 -> 25/125/126/24).
  // That made the card look like a pointless 24->...->24 one-seat ride. Rather than
  // DROP the card (which was killing legitimate 47->25/125), PRUNE the ENRICHED line
  // that the same route_id duplicates across slots — keeping the real legs. (24 is
  // still shown as its own 24/48 direct card.) Never empty a slot.
  for (const c of cards) {
    const slots = c.transit_slots ?? [];
    if (slots.length < 2) continue;
    const counts = new Map<string, number>();
    for (const sl of slots)
      for (const l of sl.lines ?? [])
        if (l.route_id) counts.set(l.route_id, (counts.get(l.route_id) ?? 0) + 1);
    const dup = new Set(
      [...counts].filter(([, n]) => n > 1).map(([id]) => id),
    );
    if (dup.size === 0) continue;
    for (const sl of slots) {
      const pruned = (sl.lines ?? []).filter(
        (l) =>
          !(l.route_id && dup.has(l.route_id) && l.source === "enriched"),
      );
      if (pruned.length > 0) sl.lines = pruned;
    }
  }

  // Post-enrichment display dedup: enrichment can add a lower-numbered parallel
  // line that changes a card's displayed primary, turning two distinct bundles
  // into the same visible chain (corpus #7 50→370, #16 24→31). The pre-rank dedup
  // ran before enrichment and couldn't see this. Collapse here on the final
  // displayed chain (keeps the first = cheapest-gc), then trim to the display cap.
  const seenDisplayChain = new Set<string>();
  cards = cards
    .filter((c) => {
      const k = chainSig(c);
      if (seenDisplayChain.has(k)) return false;
      seenDisplayChain.add(k);
      return true;
    })
    .slice(0, OTP_MAX_CARDS);

  console.log(
    `[plan otp2] otp_itineraries=${itineraries.length} otp_cards=${otpCards.length} bundles=${bundleCards.length} shown=${cards.length} otp_ms=${__otpMs} enrich_ms=${__enrichMs} post_ms=${Date.now() - __t0 - __otpMs} total_ms=${Date.now() - __t0}`,
  );

  // ── Adapt to the PlanV2Response shape the mobile app consumes ────────────
  // The app reads transit_slots[].lines, representative_idx -> itineraries[],
  // and score (for the "best" sort). Everything else (tier/buffer/score_breakdown
  // /variants/displayed_time) is stubbed: the app is defensive and ignores them.
  // is_bundle/gc/combined_headway_sec are kept as extra fields for debugging;
  // the mobile types ignore unknown keys. (allItins computed above.)
  // Bundle (and any other synthesized) slot lines carry no agency_id/route_type —
  // backfill only touched itinerary legs, not the card's display lines. Resolve
  // them so the results-list badge isn't grey (the 347 fix, list side). One
  // batched query over the displayed cards' still-unresolved route_ids.
  const slotRouteIds = new Set<string>();
  for (const card of cards)
    for (const s of card.transit_slots)
      for (const l of s.lines)
        if (l.route_id && (!l.agency_id || l.route_type == null))
          slotRouteIds.add(l.route_id);
  const routeMetaMap = new Map<
    string,
    { agency_id?: string; route_type?: number }
  >();
  if (slotRouteIds.size > 0) {
    try {
      const rows = (await sql`
        SELECT route_id, agency_id, route_type
        FROM routes WHERE route_id IN ${sql([...slotRouteIds])}
      `) as Array<{
        route_id: string;
        agency_id: string | null;
        route_type: number | null;
      }>;
      for (const r of rows)
        routeMetaMap.set(r.route_id, {
          agency_id: r.agency_id ?? undefined,
          route_type: r.route_type ?? undefined,
        });
    } catch (err) {
      console.error("[plan/otp2] slot route meta failed:", err);
    }
  }
  const toLineInfo = (l: { route_short_name?: string; route_id?: string; route_type?: number; agency_id?: string; headsign?: string; source?: "enriched" }) => {
    const rm = l.route_id ? routeMetaMap.get(l.route_id) : undefined;
    return {
    route_short_name: l.route_short_name ?? "",
    route_ids: l.route_id ? [l.route_id] : [],
    headway_seconds: l.route_id ? headwayMap.get(l.route_id) ?? null : null,
    agency_id: l.agency_id ?? rm?.agency_id ?? "",
    route_type: l.route_type ?? rm?.route_type ?? 3,
    headsign: l.headsign ?? null,
    ...(l.source ? { source: l.source } : {}),
    };
  };
  const planCards = cards.map((card) => {
    const firstId = card.transit_slots[0]?.lines?.[0]?.route_id;
    return {
      group_key: card.group_key,
      boarding_parent: "",
      alighting_parent: "",
      mode_pattern: card.mode_pattern,
      representative_idx: card.representative_idx,
      transit_slots: card.transit_slots.map((s) => {
        const lines = s.lines.map(toLineInfo).sort((a, b) => {
          const na = Number(a.route_short_name);
          const nb = Number(b.route_short_name);
          const an = !Number.isNaN(na);
          const bn = !Number.isNaN(nb);
          if (an && bn) return na - nb;
          if (an) return -1;
          if (bn) return 1;
          return a.route_short_name.localeCompare(b.route_short_name);
        });
        // The mobile renders every line in the array, then appends
        // truncated_count as ADDITIONAL hidden lines. We keep the full set in
        // the array (trip detail needs it), so truncated_count is 0 — otherwise
        // a complete 4-line bundle shows a phantom "+1".
        return { mode: s.mode, lines, truncated_count: 0 };
      }),
      effective_headway_seconds:
        card.combined_headway_sec ?? (firstId ? headwayMap.get(firstId) ?? null : null),
      displayed_time: "",
      variants: [],
      score: card.gc ?? 0,
      score_breakdown: {
        initial_wait: 0,
        walk: 0,
        in_vehicle: 0,
        wait_at_stop: 0,
        transfer_wait: 0,
        transfer_penalty: 0,
        transit_leg_count: card.transit_slots.length,
        transfer_count: card.transfers,
      },
      tier: 1,
      tier_reason: "default",
      buffer_adjustment: 0,
      buffer_seconds: null,
      effective_savings_seconds: null,
      best_simpler_alt_group_key: null,
      // debug-only extras (ignored by the mobile types):
      is_bundle: card.is_bundle ?? false,
      gc: card.gc,
      combined_headway_sec: card.combined_headway_sec,
    };
  });

  return c.json({
    realtime: false,
    pipeline: "v2",
    count: planCards.length,
    cards: planCards,
    itineraries: allItins,
    diagnostics: {
      input_itineraries_count: candidates.length,
      walk_only_card_count: cards.filter((c) => c.mode_pattern === "WALK").length,
      transit_groups_count: otpCards.length,
      cards_after_grouping: otpCards.length + bundleCards.length,
      cards_after_collapse: planCards.length,
      cards_emitted: planCards.length,
      merged_in_collapse: 0,
      tier_counts: { tier_1: planCards.length, tier_2: 0, tier_3: 0 },
      fallback_active: false,
      buffer_adjusted_count: 0,
      proximity_violations: [],
    },
  });
});

export default app;
