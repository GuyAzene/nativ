// POST /plan/otp2 — the OTP2 routing path, evaluated head-to-head with the
// MOTIS /plan endpoint. OTP2 already ranks + filters itineraries internally
// (generalized cost + itineraryFilters knobs), so this route does NOT run the
// MOTIS-side score/tier/buffer/dominance passes. It only:
//   1. asks OTP2 for itineraries (otpPlan),
//   2. maps them into the same EnrichedItinerary the MOTIS pipeline produces,
//   3. backfills parent_station + route metadata from Postgres (feed-enrichment,
//      needed by both engines), and
//   4. reuses aggregateItineraries + enrichCardsFromPostgres so the cards come
//      out in the SAME shape as /plan?pipeline=v2 — apples-to-apples comparison.
//
// Cards are returned in OTP2's own ranked order (no re-sort here).

import { Hono } from "hono";
import { z } from "zod";
import { coordSchema } from "../schemas";
import { otpPlan, stripFeedId, type OtpItinerary } from "../otp";
import { sql } from "../db";
import {
  aggregateItineraries,
  type EnrichedItinerary,
  type EnrichedLeg,
} from "./plan/aggregate";
import { enrichCardsFromPostgres, computeServiceDateInIdt } from "./plan/enrich";

const app = new Hono();

const planRequest = z.object({
  from: coordSchema,
  to: coordSchema,
  time: z.string().datetime().optional(),
  arriveBy: z.boolean().optional(),
});

const isWalk = (mode: string) => mode.toUpperCase() === "WALK";
const msToIso = (ms: number) => new Date(ms).toISOString();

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
  const aggregateResult = aggregateItineraries(candidates, {
    destination: { lat: to.lat, lon: to.lon },
    queryTime: queryDate,
    windowMinutes: 60,
  });

  let enrichmentStats: unknown = null;
  try {
    enrichmentStats = await enrichCardsFromPostgres(
      aggregateResult.cards,
      computeServiceDateInIdt(queryIso),
      queryDate,
      sql,
    );
  } catch (err) {
    console.error("[plan/otp2] line enrichment failed:", err);
  }

  console.log(
    `[plan otp2] otp_itineraries=${itineraries.length} cards=${aggregateResult.cards.length}`,
  );

  return c.json({
    realtime: false,
    pipeline: "otp",
    count: aggregateResult.cards.length,
    cards: aggregateResult.cards,
    itineraries: candidates,
    diagnostics: { ...aggregateResult.diagnostics, enrichment: enrichmentStats },
  });
});

export default app;
