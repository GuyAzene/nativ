// POST /plan/otp2 — the OTP2 routing path, evaluated head-to-head with the
// MOTIS /plan endpoint. OTP2 already ranks + filters itineraries internally
// (generalized cost + itineraryFilters knobs), so this route does NOT run the
// MOTIS-side score/tier/buffer/dominance passes. It only:
//   1. asks OTP2 for itineraries (otpPlan),
//   2. maps them into the same EnrichedItinerary the MOTIS pipeline produces,
//   3. backfills parent_station + route metadata from Postgres (feed-enrichment,
//      needed by both engines),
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
import { aggregateOtp, OTP_MAX_CARDS, type OtpCard } from "./plan/otp-aggregate";
import {
  attractiveSet,
  combinedWaitSec,
  DEFAULT_CV,
  type SetLine,
} from "./plan/bundle";
import {
  findEnrichmentLines,
  computeServiceDateInIdt,
  queryTimeOffsetSeconds,
  ENRICHMENT_WINDOW_MINUTES_DEFAULT,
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
      // headway is omitted for the OTP path (the MOTIS-side scoring that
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
      }
    }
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
  const otpCards = aggregateOtp(candidates);

  // ── Unified cost weights (one space for OTP cards AND recovered bundles) ──
  const W_WALK = 1.75; // walking ~1.75x as onerous as in-vehicle (Wardman)
  const W_WAIT = 1.0; // transfer/other wait at face value
  const TRANSFER_PENALTY = 300; // per boarding, seconds (suppresses multi-transfer noise)
  const DEFAULT_HEADWAY = 900; // fallback when route_headway has no sample
  const DEFAULT_TAIL = 2700; // fallback tail cost if no OTP itin uses the dest line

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
  // bundles to every marginal nearby route.
  const destRoutes = [
    ...new Set(
      otpCards.flatMap((card) => {
        const last = card.transit_slots[card.transit_slots.length - 1];
        return (last?.lines ?? [])
          .map((l) => l.route_id)
          .filter(Boolean) as string[];
      }),
    ),
  ];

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
            FROM recover_corridor_bundles(${from.lat}, ${from.lon}, ${to.lat}, ${to.lon}, ${dow}, ${hour}, ${destRoutes.join(",")})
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

  // Tail D for a destination line: the EARLIEST REACHABLE OTP itinerary that uses
  // it (dest-leg start >= query + minLead so the rider can actually make it),
  // returning that leg's cost (headway-based wait + ride + egress) and position.
  // Anchoring the synthesized bundle itinerary to the earliest reachable dest leg
  // (not the cheapest) keeps the bundle's departure realistic, so the
  // time-relevance gap penalty judges it fairly (a min-cost-but-late tail used to
  // make a near-term bundle look like it left an hour later).
  type TailInfo = { cost: number; itinIdx: number; legIdx: number };
  type TailCand = TailInfo & { startMs: number; feasible: boolean };
  const bestTail = (destRouteId: string, minLeadSec: number): TailInfo => {
    const floorMs = queryDate.getTime() + minLeadSec * 1000;
    let best: TailCand | null = null;
    for (let itinIdx = 0; itinIdx < candidates.length; itinIdx++) {
      const it = candidates[itinIdx];
      const di = it.legs.findIndex(
        (l) => !isWalk(l.mode) && l.route_id === destRouteId,
      );
      if (di < 0) continue;
      const startMs = new Date(it.legs[di].start_time).getTime();
      let ride = 0;
      let walk = 0;
      for (let i = di; i < it.legs.length; i++) {
        if (isWalk(it.legs[i].mode)) walk += it.legs[i].duration_seconds;
        else ride += it.legs[i].duration_seconds;
      }
      const cost =
        combinedWaitSec([hwOf(destRouteId)], [DEFAULT_CV]) + ride + W_WALK * walk;
      const feasible = startMs >= floorMs;
      const cand: TailCand = { cost, itinIdx, legIdx: di, startMs, feasible };
      // Prefer feasible (reachable) tails; among the same feasibility, earliest.
      if (!best) best = cand;
      else if (feasible !== best.feasible) {
        if (feasible) best = cand;
      } else if (startMs < best.startMs) best = cand;
    }
    return best
      ? { cost: best.cost, itinIdx: best.itinIdx, legIdx: best.legIdx }
      : { cost: DEFAULT_TAIL, itinIdx: -1, legIdx: -1 };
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
          hs.map(() => DEFAULT_CV),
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
      W_WAIT * otherWait +
      TRANSFER_PENALTY * card.transfers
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
  // Dedupe rows resolving to the same (board_parent, transfer, dest) (parent
  // variants), keeping the widest candidate line set.
  const byKey = new Map<string, BundleRow>();
  for (const r of bundleRows) {
    const k = `${r.board_parent}|${r.transfer_stop}|${r.dest_route_id}`;
    const ex = byKey.get(k);
    if (!ex || (r.boarding_lines?.length ?? 0) > (ex.boarding_lines?.length ?? 0))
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
  for (const r of byKey.values()) {
    if (directLines.has(r.dest_short_name)) continue; // dest is a direct ride — no transfer needed
    // Candidate first-leg lines for the greedy set (one per route_id; the
    // route_id-vs-short_name "32 problem" means two ids can share a name —
    // keep both frequencies in the math, dedupe names only for display).
    const cand: SetLine[] = (r.boarding_route_ids ?? []).map((id, i) => ({
      route_id: id,
      route_short_name: r.boarding_lines?.[i] ?? "",
      headwaySec: Number(r.boarding_headways_sec?.[i]) || DEFAULT_HEADWAY,
      rideSec: Number(r.boarding_ride_sec?.[i]) || 0,
      cv: DEFAULT_CV,
    }));
    const setR = attractiveSet(cand);

    const nameSeen = new Set<string>();
    const memberLines = setR.members.filter((m) => {
      const n = m.route_short_name ?? "";
      if (nameSeen.has(n)) return false;
      nameSeen.add(n);
      return true;
    });
    if (memberLines.length < 2) continue; // greedy trimmed it below a bundle

    const sig = `${memberLines
      .map((m) => m.route_short_name)
      .sort()
      .join(",")}|${r.dest_short_name}`;
    if (otpSig.has(sig) || bundleSeen.has(sig)) continue;
    bundleSeen.add(sig);

    const xferWalkSec = (r.transfer_walk_m ?? 0) / WALK_SPEED;
    const F = memberLines.reduce((a, m) => a + 1 / m.headwaySec, 0);
    const combinedHeadway = F > 0 ? 1 / F : null;

    // ── Real-schedule trip (research6 Stage 1) ───────────────────────────
    // Build the ACTUAL next journey from stop_times so the card has a real
    // boarding stop, real board time, real headsigns, and access/egress walk
    // legs. Falls back to the headway-median synth if no real connection found.
    let tripRow: BundleTripRow | null = null;
    try {
      const memberIds = memberLines
        .map((m) => m.route_id)
        .filter(Boolean)
        .join(",");
      const rows = (await sql`
        SELECT * FROM build_bundle_trip(${from.lat}, ${from.lon}, ${to.lat}, ${to.lon},
          ${memberIds}, ${r.transfer_stop}, ${r.dest_route_id},
          ${bundleServiceDate}::date, ${bundleAfterSec})
      `) as BundleTripRow[];
      tripRow = rows[0] ?? null;
    } catch (err) {
      console.error("[plan/otp2] build_bundle_trip failed:", err);
    }

    let legs: EnrichedLeg[];
    let boardHeadsign: string | undefined;
    let destHeadsign: string | undefined;
    let realBoardDepMs: number;
    let tailCost: number;

    if (tripRow) {
      const abs = (sec: number) => msToIso(serviceMidnightMs + sec * 1000);
      const accSec = walkSec(from.lat, from.lon, tripRow.board_lat, tripRow.board_lon);
      const egrSec = walkSec(tripRow.alight_lat, tripRow.alight_lon, to.lat, to.lon);
      realBoardDepMs = serviceMidnightMs + tripRow.board_dep_sec * 1000;
      boardHeadsign = tripRow.board_headsign ?? undefined;
      destHeadsign = tripRow.dest_headsign ?? undefined;
      const boardStop = { name: tripRow.board_stop_name, lat: tripRow.board_lat, lon: tripRow.board_lon, stop_id: tripRow.board_stop };
      const xfer = { name: tripRow.transfer_name, lat: tripRow.transfer_lat, lon: tripRow.transfer_lon, stop_id: r.transfer_stop };
      const alight = { name: tripRow.alight_stop_name, lat: tripRow.alight_lat, lon: tripRow.alight_lon, stop_id: tripRow.alight_stop };
      // Clamp the access walk so it never starts before "now" (the board time is
      // real; if the full walk would start in the past, show a shorter walk from
      // now rather than time travel).
      const accStartMs = Math.max(queryDate.getTime(), realBoardDepMs - accSec * 1000);
      legs = [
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
      // gc tail cost from the REAL journey (dest ride + egress walk), so ranking
      // tracks the real trip; first-leg expected cost stays from the bundle set.
      tailCost = Math.max(0, tripRow.alight_arr_sec - tripRow.transfer_arr_sec) + W_WALK * egrSec;
    } else {
      // Fallback: headway-median synth anchored to the earliest reachable OTP tail.
      const tail = bestTail(r.dest_route_id, setR.rideSec + xferWalkSec + 60);
      tailCost = tail.cost;
      const board = memberLines[0];
      let tailLegs: EnrichedLeg[] = [];
      if (tail.itinIdx >= 0)
        tailLegs = candidates[tail.itinIdx].legs.slice(tail.legIdx).map((l) => ({ ...l }));
      const transferMs = tailLegs[0]?.start_time != null
        ? new Date(tailLegs[0].start_time).getTime()
        : queryDate.getTime() + Math.round(setR.waitSec * 1000);
      const transferPoint = tailLegs[0]?.from ?? { name: "", lat: to.lat, lon: to.lon, stop_id: r.transfer_stop };
      const boardLeg: EnrichedLeg = {
        mode: "BUS", from: { name: "", lat: from.lat, lon: from.lon }, to: transferPoint,
        start_time: msToIso(transferMs - Math.round((setR.rideSec + xferWalkSec) * 1000)),
        end_time: msToIso(transferMs - Math.round(xferWalkSec * 1000)),
        duration_seconds: Math.round(setR.rideSec),
        route_short_name: board.route_short_name, route_id: board.route_id, headway_seconds: Math.round(board.headwaySec),
      };
      if (tailLegs.length === 0) {
        const destEndMs = transferMs + Math.round(tail.cost * 1000);
        tailLegs = [{ mode: "BUS", from: transferPoint, to: { name: "", lat: to.lat, lon: to.lon },
          start_time: msToIso(transferMs), end_time: msToIso(destEndMs), duration_seconds: Math.round(tail.cost),
          route_short_name: r.dest_short_name, route_id: r.dest_route_id, headway_seconds: null }];
      }
      destHeadsign = tailLegs[0]?.headsign ?? undefined;
      legs = [boardLeg, ...tailLegs];
      realBoardDepMs = new Date(boardLeg.start_time).getTime();
    }

    const startMs = new Date(legs[0].start_time).getTime();
    const endMs = new Date(legs[legs.length - 1].end_time).getTime();
    // Time relevance: penalize only the wait BEYOND the access walk + expected
    // headway wait — walking to the stop isn't a "gap"; a line not running for
    // hours is.
    const accessSec = legs[0].mode.toUpperCase() === "WALK" ? legs[0].duration_seconds : 0;
    const realWaitB = Math.max(0, (realBoardDepMs - queryDate.getTime()) / 1000);
    const gapPenaltyB = W_WAIT * Math.max(0, realWaitB - accessSec - setR.waitSec);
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
      // Unified Spiess-Florian gc: first-leg expected cost + transfer walk + one
      // transfer + the (real, when available) dest tail, plus the gap penalty.
      gc: setR.cost + W_WALK * xferWalkSec + TRANSFER_PENALTY + tailCost + gapPenaltyB,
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
      if (slot)
        slot.lines = slot.lines.filter(
          (l) => best.get(l.route_short_name) === card,
        );
    }
  }
  // Drop cards whose boarding slot emptied (all their lines moved elsewhere) and
  // degenerate cards where any transit slot has no named line (e.g. an OTP leg
  // whose route didn't resolve -> "34 -> ").
  all = all.filter((card) => {
    if (card.mode_pattern === "WALK") return true;
    return card.transit_slots.every(
      (s) => (s.lines ?? []).some((l) => l.route_short_name),
    );
  });

  // Single unified ranking by expected cost (OTP cards and bundles compete in
  // the same space), capped to a Moovit-sized handful.
  const cards = [...all]
    .sort((a, b) => (a.gc ?? 1e9) - (b.gc ?? 1e9))
    .slice(0, OTP_MAX_CARDS);

  // ── Parallel-line enrichment (destination-side bundle) ───────────────────
  // OTP/Pareto returns only the FASTEST line per leg and prunes its parallels —
  // so the return trip shows "347 -> 25" instead of "347 -> 24/25/125/126". For
  // each shown slot, query Postgres for every line serving that
  // (boarding_parent -> alighting_parent) segment with service in the next hour
  // and union the missing ones in (source: "enriched"). Reuses the MOTIS-path
  // findEnrichmentLines (same pickup/drop-off + in-window service rules).
  try {
    const serviceDate = computeServiceDateInIdt(queryIso);
    const winStart = queryTimeOffsetSeconds(queryDate, serviceDate);
    const winEnd = winStart + ENRICHMENT_WINDOW_MINUTES_DEFAULT * 60;
    // Enrich ONLY the LAST transit slot (the destination leg). Enriching a
    // first/intermediate (transfer-feeding) leg by shared parent_station wrongly
    // folds in lines that stop at a different pole and don't actually make the
    // same transfer (the 66-vs-90 bug). The destination leg is safe: every
    // parallel line there drops the rider near the destination, where they walk.
    const lastBusSlot = (card: OtpCard) => {
      const s = card.transit_slots[card.transit_slots.length - 1];
      return s && s.mode.toUpperCase() === "BUS" && s.from_parent && s.to_parent
        ? s
        : null;
    };
    const pairs = new Map<string, { board: string; alight: string }>();
    for (const card of cards) {
      const slot = lastBusSlot(card);
      if (!slot) continue;
      pairs.set(`${slot.from_parent}|${slot.to_parent}`, {
        board: slot.from_parent!,
        alight: slot.to_parent!,
      });
    }
    if (pairs.size > 0) {
      const results = new Map<string, Awaited<ReturnType<typeof findEnrichmentLines>>["candidates"]>();
      await Promise.all(
        [...pairs.entries()].map(async ([key, p]) => {
          try {
            const r = await findEnrichmentLines(sql, p.board, p.alight, serviceDate, winStart, winEnd);
            results.set(key, r.candidates);
          } catch {
            results.set(key, []);
          }
        }),
      );
      for (const card of cards) {
        const slot = lastBusSlot(card);
        if (!slot) continue;
        {
          const cands = results.get(`${slot.from_parent}|${slot.to_parent}`) ?? [];
          if (!cands.length) continue;
          const have = new Set(slot.lines.map((l) => l.route_short_name));
          const added = new Set<string>();
          for (const c of cands) {
            if (have.has(c.route_short_name) || added.has(c.route_short_name)) continue;
            added.add(c.route_short_name);
            slot.lines.push({
              route_short_name: c.route_short_name,
              route_id: c.route_id,
              route_type: c.route_type,
              agency_id: c.agency_id,
              headsign: c.headsign ?? undefined,
              source: "enriched",
            });
          }
        }
      }
    }
  } catch (err) {
    console.error("[plan/otp2] parallel-line enrichment failed:", err);
  }

  console.log(
    `[plan otp2] otp_itineraries=${itineraries.length} otp_cards=${otpCards.length} bundles=${bundleCards.length} shown=${cards.length}`,
  );

  // ── Adapt to the PlanV2Response shape the mobile app consumes ────────────
  // The app reads transit_slots[].lines, representative_idx -> itineraries[],
  // and score (for the "best" sort). Everything else (tier/buffer/score_breakdown
  // /variants/displayed_time) is stubbed: the app is defensive and ignores them.
  // is_bundle/gc/combined_headway_sec are kept as extra fields for debugging;
  // the mobile types ignore unknown keys.
  const allItins = [...candidates, ...bundleItins];
  const toLineInfo = (l: { route_short_name?: string; route_id?: string; route_type?: number; agency_id?: string; headsign?: string; source?: "enriched" }) => ({
    route_short_name: l.route_short_name ?? "",
    route_ids: l.route_id ? [l.route_id] : [],
    headway_seconds: l.route_id ? headwayMap.get(l.route_id) ?? null : null,
    agency_id: l.agency_id ?? "",
    route_type: l.route_type ?? 3,
    headsign: l.headsign ?? null,
    ...(l.source ? { source: l.source } : {}),
  });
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
