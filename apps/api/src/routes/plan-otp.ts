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
import type { EnrichedItinerary, EnrichedLeg } from "./plan/aggregate";
import { aggregateOtp, OTP_MAX_CARDS, type OtpCard } from "./plan/otp-aggregate";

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
  const otpCards = aggregateOtp(candidates);

  // ── Corridor-bundle recovery ──────────────────────────────────────────
  // Any Pareto router prunes a frequent parallel-line bundle when one faster
  // line reaches the same transfer sooner — so a rider's real daily route
  // (e.g. 24/25/125/126 -> 347) never appears. Recover those bundles directly
  // from Postgres and merge them in, scored by COMBINED frequency so a
  // "leave-now" bundle ranks like Moovit ranks it. (Spiess-Florian.)
  let bundleCards: OtpCard[] = [];
  try {
    const jeru = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Jerusalem", weekday: "short", hour: "2-digit", hour12: false,
    }).formatToParts(queryDate);
    const wd = jeru.find((p) => p.type === "weekday")?.value ?? "Wed";
    const hour = Number(jeru.find((p) => p.type === "hour")?.value ?? "9");
    const dow = wd === "Fri" ? "friday" : wd === "Sat" ? "saturday" : "weekday";

    // Restrict recovery to the destination lines OTP actually used to reach the
    // destination (the last transit slot of each OTP card) — recover frequent
    // boardings that FEED those lines, not bundles to every marginal nearby route.
    const destRoutes = [
      ...new Set(
        otpCards.flatMap((c) => {
          const last = c.transit_slots[c.transit_slots.length - 1];
          return (last?.lines ?? []).map((l) => l.route_id).filter(Boolean) as string[];
        }),
      ),
    ];
    const rows = destRoutes.length === 0 ? [] : (await sql`
      SELECT dest_route_id, dest_short_name, transfer_stop, board_parent,
             boarding_lines, boarding_route_ids, n_lines, combined_headway_sec, transfer_walk_m
      FROM recover_corridor_bundles(${from.lat}, ${from.lon}, ${to.lat}, ${to.lon}, ${dow}, ${hour}, ${destRoutes.join(",")})
    `) as Array<{
      dest_route_id: string; dest_short_name: string; transfer_stop: string;
      board_parent: string; boarding_lines: string[]; boarding_route_ids: string[];
      n_lines: number; combined_headway_sec: number; transfer_walk_m: number;
    }>;

    // Proxy travel time per destination line = the fastest OTP itinerary that
    // uses that line (bundles share the dest line, so this approximates their
    // ride). Falls back to 45 min.
    const proxyByDest = new Map<string, number>();
    for (const it of candidates) {
      for (const leg of it.legs) {
        if (isWalk(leg.mode) || !leg.route_short_name) continue;
        const cur = proxyByDest.get(leg.route_short_name);
        if (cur == null || it.duration_seconds < cur)
          proxyByDest.set(leg.route_short_name, it.duration_seconds);
      }
    }
    // Signatures of OTP cards (boarding-line-set | dest line) to skip dupes.
    const otpSig = new Set(
      otpCards.map((c) => {
        const first = (c.transit_slots[0]?.lines ?? []).map((l) => l.route_short_name).sort().join(",");
        const last = c.transit_slots[c.transit_slots.length - 1]?.lines?.[0]?.route_short_name ?? "";
        return `${first}|${last}`;
      }),
    );

    // Dedupe bundles that resolved to the same (board_parent, transfer, dest)
    // twice (parent variants), keeping the widest line set.
    const byKey = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      const k = `${r.board_parent}|${r.transfer_stop}|${r.dest_route_id}`;
      const ex = byKey.get(k);
      if (!ex || r.n_lines > ex.n_lines) byKey.set(k, r);
    }

    const bundleSeen = new Set<string>();
    for (const r of byKey.values()) {
      const sig = `${[...r.boarding_lines].sort().join(",")}|${r.dest_short_name}`;
      if (otpSig.has(sig) || bundleSeen.has(sig)) continue; // dup of an OTP card or another bundle
      bundleSeen.add(sig);
      const proxy = proxyByDest.get(r.dest_short_name) ?? 2700;
      const wait = (r.combined_headway_sec ?? 1800) / 2;
      const xferWalkSec = (r.transfer_walk_m ?? 0) / 1.33; // walk speed ~1.33 m/s
      bundleCards.push({
        group_key: `BUNDLE:${r.board_parent}>${r.transfer_stop}>${r.dest_route_id}`,
        mode_pattern: "BUS-BUS",
        transfers: 1,
        duration_seconds: Math.round(proxy),
        start_time: "", end_time: "",
        representative_idx: -1,
        is_bundle: true,
        transfer_stop: r.transfer_stop,
        combined_headway_sec: r.combined_headway_sec,
        // gc: proxy ride + combined-frequency wait + transfer walk + one
        // transfer. The low bundle wait lets a frequent bundle rank near the
        // fastest; the transfer-walk term makes a tighter transfer (e.g. the
        // 0-walk daily bundle) beat a walk-requiring one for a shared line.
        gc: proxy + 1.0 * wait + 1.75 * xferWalkSec + 300,
        transit_slots: [
          { mode: "BUS", from_name: "", to_name: "",
            lines: r.boarding_lines.map((n, i) => ({
              route_short_name: n, route_id: r.boarding_route_ids[i],
            })) },
          { mode: "BUS", from_name: "", to_name: "",
            lines: [{ route_short_name: r.dest_short_name, route_id: r.dest_route_id }] },
        ],
        variant_idxs: [],
      });
    }
  } catch (err) {
    console.error("[plan/otp2] corridor-bundle recovery failed:", err);
  }

  const firstLines = (c: OtpCard) => c.transit_slots[0]?.lines ?? [];
  const destSig = (c: OtpCard) =>
    (c.transit_slots[c.transit_slots.length - 1]?.lines ?? [])
      .map((l) => l.route_short_name).sort().join(",");

  // Per-line dedupe, scoped per destination. A boarding line shouldn't appear in
  // two cards to the SAME destination — show it only on its best (lowest-gc)
  // route and strip it from the rest. (Different destinations keep the line:
  // 90->347 and 90->34/39 both stay.) Folding transfer-walk into bundle gc makes
  // "best" prefer the tighter transfer, so e.g. 125 stays on 125/126/24/25->347
  // and 125/9->347 collapses to 9->347.
  let all = [...otpCards, ...bundleCards];
  const byDest = new Map<string, OtpCard[]>();
  for (const c of all) {
    const k = destSig(c);
    (byDest.get(k) ?? byDest.set(k, []).get(k)!).push(c);
  }
  for (const group of byDest.values()) {
    // best home for a line: a REAL OTP itinerary beats a reconstructed bundle
    // (bundle proxy-gc isn't comparable to OTP's weighted gc); within the same
    // kind, lower gc wins.
    const best = new Map<string, OtpCard>();
    for (const c of group)
      for (const l of firstLines(c)) {
        const b = best.get(l.route_short_name);
        const cWins =
          !b ||
          (!c.is_bundle && b.is_bundle) ||
          (!!c.is_bundle === !!b.is_bundle && (c.gc ?? 1e9) < (b.gc ?? 1e9));
        if (cWins) best.set(l.route_short_name, c);
      }
    for (const c of group) {
      const slot = c.transit_slots[0];
      if (slot) slot.lines = slot.lines.filter((l) => best.get(l.route_short_name) === c);
    }
  }
  // Drop cards whose boarding slot emptied (all their lines moved elsewhere).
  all = all.filter(
    (c) => c.mode_pattern === "WALK" || (c.transit_slots[0]?.lines?.length ?? 0) > 0,
  );

  // OTP's real cards first (by gc), then recovered bundles (by gc), capped.
  const cards = [
    ...all.filter((c) => !c.is_bundle).sort((a, b) => (a.gc ?? 1e9) - (b.gc ?? 1e9)),
    ...all.filter((c) => c.is_bundle).sort((a, b) => (a.gc ?? 1e9) - (b.gc ?? 1e9)),
  ].slice(0, OTP_MAX_CARDS);
  console.log(
    `[plan otp2] otp_itineraries=${itineraries.length} otp_cards=${otpCards.length} bundles=${bundleCards.length} shown=${cards.length}`,
  );

  return c.json({
    realtime: false,
    pipeline: "otp",
    count: cards.length,
    cards,
    itineraries: candidates,
  });
});

export default app;
