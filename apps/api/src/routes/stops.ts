import { Hono } from "hono";
import { z } from "zod";
import { sql } from "../db";
import { siriEnabled, getStopArrivals, type TripArrival as SiriTripArrival } from "../siri";

const app = new Hono();

// Realtime overlay for departures. Preferred path: the API queries MoT SIRI
// directly (siriEnabled() — MOT_SIRI_* present, on the allowlisted host).
// Transitional fallback: an external SIRI->GTFS-RT bridge at SIRI_BRIDGE_URL.
// Neither available (e.g. local dev) => static schedule only.
const SIRI_BRIDGE_URL = process.env.SIRI_BRIDGE_URL;

const stopsNearbyQuery = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
  radius: z.coerce.number().min(1).max(5000).default(500),
  limit: z.coerce.number().min(1).max(100).default(20),
});

app.get("/", async (c) => {
  const parsed = stopsNearbyQuery.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
  }
  const { lat, lon, radius, limit } = parsed.data;

  // Exclude synthetic parent stations (location_type=1). The GTFS
  // enrichment script adds those so the router treats clustered poles as one
  // logical station for transfer purposes — they share their averaged
  // location with their member poles, but have NO stop_times rows. If
  // we surface them in the nearby list, the user sees a stop with zero
  // upcoming departures and the home screen renders empty.
  const stops = await sql`
    SELECT
      stop_id,
      stop_code,
      stop_name,
      stop_lat,
      stop_lon,
      -- Phase 2 plumbing: every stop is its own parent if no SYN_ or
      -- native parent exists. Consumers (mobile aggregation, Phase 3+)
      -- can group nearby stops by parent without null-handling.
      COALESCE(parent_station, stop_id) AS parent_station,
      ROUND(
        ST_Distance(geom, ST_MakePoint(${lon}, ${lat})::geography)::numeric,
        1
      ) AS distance_m
    FROM stops
    WHERE ST_DWithin(geom, ST_MakePoint(${lon}, ${lat})::geography, ${radius})
      AND COALESCE(location_type, 0) = 0
    ORDER BY distance_m
    LIMIT ${limit}
  `;

  return c.json({
    realtime: false,
    count: stops.length,
    stops,
  });
});

app.get("/:id", async (c) => {
  const id = c.req.param("id");
  if (!id || id.length > 64) {
    return c.json({ error: "invalid_id" }, 400);
  }

  const result = await sql`
    SELECT
      stop_id,
      stop_code,
      stop_name,
      stop_desc,
      stop_lat,
      stop_lon,
      location_type,
      parent_station,
      zone_id
    FROM stops
    WHERE stop_id = ${id}
    LIMIT 1
  `;

  if (result.length === 0) {
    return c.json({ error: "not_found" }, 404);
  }

  return c.json({ realtime: false, stop: result[0] });
});

const upcomingQuery = z.object({
  minutes: z.coerce.number().min(1).max(360).default(60),
  limit: z.coerce.number().min(1).max(100).default(20),
  // Optional comma-separated route_ids. When set, the board is filtered to just
  // these routes. The trip-detail "boarding group" uses this to show only the
  // journey's lines (e.g. the 24/25/125/126 bundle) at the boarding pole — the
  // same live overlay, scoped to the group, so "next arrival across the group"
  // is just the soonest row. Empty/absent = the full board (departures tab).
  routes: z
    .string()
    .optional()
    .transform((s) =>
      s
        ? s
            .split(",")
            .map((r) => r.trim())
            .filter(Boolean)
        : undefined,
    ),
  // Optional ISO instant to ANCHOR the board at, instead of "now". The trip
  // detail passes a leg's planned departure so a FUTURE-dated journey (e.g.
  // "leave 08:00 tomorrow") shows the scheduled departures around that time,
  // not the live "next from now" board. The live SIRI overlay is applied only
  // when `at` is within LIVE_HORIZON of real now (a trip departing imminently);
  // otherwise the board is schedule-only (realtime:false, no live dots) — you
  // can't track a bus that hasn't been dispatched.
  at: z
    .string()
    .datetime({ offset: true })
    .optional(),
});

app.get("/:id/upcoming", async (c) => {
  const id = c.req.param("id");
  if (!id || id.length > 64) {
    return c.json({ error: "invalid_id" }, 400);
  }

  const parsed = upcomingQuery.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
  }
  const { minutes, limit, routes, at } = parsed.data;

  // Anchor instant for the schedule window. `at` lets the trip detail request a
  // FUTURE leg's departures; absent => now. The SIRI live overlay only makes
  // sense near real now, so gate it on |at - now|.
  const LIVE_HORIZON_SEC = 25 * 60;
  const anchorMs = at ? Date.parse(at) : Date.now();
  const anchorIso = new Date(anchorMs).toISOString();
  const liveMode = Math.abs(anchorMs - Date.now()) <= LIVE_HORIZON_SEC * 1000;

  // Compare departures as seconds-since-midnight, not strings. GTFS
  // encodes after-midnight service-day extensions as HH >= 24 (e.g.
  // "24:30:00" for 00:30 the next morning), and at 23:50 local the user
  // expects the next 60 minutes of buses — including those encoded
  // "24:00"–"24:50". A string-compare BETWEEN with `until_str` formatted
  // back to "00:50:00" would also fail because "00:50:00" < "23:50:00"
  // lexically. Parsing both sides as integers fixes both cases.
  // Use Jerusalem-local date for calendar matching too — CURRENT_DATE
  // uses the server's session timezone, which can disagree with the
  // local calendar across midnight UTC.
  // Widen the lower bound by LATE_GRACE so a bus running behind schedule
  // (its scheduled time already passed, but it physically hasn't arrived)
  // still has a row to carry its live prediction. Without this, late buses
  // vanish from the board while the reference app (busnearby) keeps them at
  // the top — the source of the "off by a few minutes" mismatch, since the
  // user's soonest live bus is exactly one that ran late. Non-live rows are
  // re-filtered to strictly-future below, so the grace only resurfaces buses
  // that have a live prediction. scheduled_epoch is the absolute UTC instant
  // of the scheduled departure, so we can sort live + scheduled rows on one
  // comparable time axis.
  // For a live (now) board, widen the lower bound by LATE_GRACE so a late bus
  // keeps its row. For a future scheduled board there's no live prediction to
  // resurface, so anchor the window at the planned time forward (only a small
  // grace), else a "leave 08:00" board would lead with 07:00 departures.
  const LATE_GRACE = liveMode ? 3600 : 300;
  const departures = await sql`
    WITH now_local AS (
      SELECT
        DATE(${anchorIso}::timestamptz AT TIME ZONE 'Asia/Jerusalem') AS today,
        EXTRACT(EPOCH FROM (${anchorIso}::timestamptz AT TIME ZONE 'Asia/Jerusalem')::time)::int
          AS now_sec,
        EXTRACT(DOW FROM DATE(${anchorIso}::timestamptz AT TIME ZONE 'Asia/Jerusalem'))::int
          AS dow
    )
    SELECT
      st.trip_id,
      st.departure_time,
      r.route_short_name,
      r.route_long_name,
      r.route_type,
      r.agency_id,
      t.route_id,
      t.trip_headsign,
      t.direction_id,
      -- The trip's origin departure (first stop_sequence departure_time,
      -- HH:MM). With route_id, this is the durable join key to SIRI: SIRI
      -- carries LineRef (== route_id) + OriginAimedDepartureTime, and
      -- (route_id, origin-departure-minute) is unique per route per day,
      -- so it identifies the exact physical run — stable across feed
      -- publications, unlike trip_id.
      (
        SELECT SUBSTRING(MIN(st2.departure_time) FROM 1 FOR 5)
        FROM stop_times st2
        WHERE st2.trip_id = st.trip_id
      ) AS origin_departure,
      EXTRACT(EPOCH FROM (
        (n.today + make_interval(secs =>
          SPLIT_PART(st.departure_time, ':', 1)::int * 3600
          + SPLIT_PART(st.departure_time, ':', 2)::int * 60
          + SPLIT_PART(st.departure_time, ':', 3)::int
        )) AT TIME ZONE 'Asia/Jerusalem'
      ))::bigint AS scheduled_epoch
    FROM stop_times st
    JOIN trips t ON t.trip_id = st.trip_id
    JOIN routes r ON r.route_id = t.route_id
    JOIN calendar c ON c.service_id = t.service_id
    CROSS JOIN now_local n
    WHERE st.stop_id = ${id}
      AND n.today BETWEEN c.start_date AND c.end_date
      AND CASE n.dow
            WHEN 0 THEN c.sunday
            WHEN 1 THEN c.monday
            WHEN 2 THEN c.tuesday
            WHEN 3 THEN c.wednesday
            WHEN 4 THEN c.thursday
            WHEN 5 THEN c.friday
            WHEN 6 THEN c.saturday
          END = 1
      -- pickup_type=1 means the bus passes through this stop but
      -- doesn't pick up passengers — drop-off-only on this trip.
      -- Surfacing it as an "upcoming departure" is wrong: the user
      -- can't board it. ~7% of stop_times rows in the MoT feed have
      -- pickup_type=1 (intercity drop-off-only stops, school
      -- services, etc.). The MoT feed populates this meaningfully.
      AND COALESCE(st.pickup_type, 0) = 0
      AND (
        ${routes == null || routes.length === 0}
        OR t.route_id IN ${sql(routes && routes.length ? routes : ["__never__"])}
      )
      AND (
        SPLIT_PART(st.departure_time, ':', 1)::int * 3600
        + SPLIT_PART(st.departure_time, ':', 2)::int * 60
        + SPLIT_PART(st.departure_time, ':', 3)::int
      ) BETWEEN n.now_sec - ${LATE_GRACE}::int
            AND n.now_sec + ${minutes}::int * 60
    ORDER BY st.departure_time
    LIMIT 100
  `;

  // Realtime overlay: ask the bridge for live predicted arrivals at this
  // stop. Best-effort and gated — if the bridge isn't configured or the
  // call fails, we ship the static schedule.
  //
  // The join is CANONICAL when possible: SIRI's FramedVehicleJourneyRef
  // reconstructs the exact GTFS trip_id (`<DatedVehicleJourneyRef>_<DDMMYY of
  // DataFrameRef>`), which we match against the schedule row's trip_id. When the
  // id can't be reconstructed we fall back to the documented pair (lineRef ==
  // route_id, originDeparture "HH:MM"). Staleness: each arrival carries the
  // vehicle's RecordedAtTime; a fix older than STALE_MS no longer counts as live
  // (kills the "frozen Now" — a quiet vehicle stops claiming a position ETA).
  type TripArrival = {
    lineRef: string;
    originDeparture: string;
    tripId?: string;
    eta: number;          // agency ExpectedArrivalTime (epoch sec)
    live: boolean;
    departed?: boolean;
    lat?: number;
    lon?: number;
    recordedMs?: number;
    distanceFromStop?: number;
  };
  // A position fix older than this no longer backs a live "Now". MoT regenerates
  // the snapshot ~30s and StopMonitoring is real-time, so >75s means the feed lost
  // the vehicle (a stuck-in-traffic bus keeps pinging its frozen position, so it
  // stays fresh — only a genuinely-gone vehicle ages out). Unknown recordedMs
  // (e.g. legacy bridge) counts as fresh so we never regress those paths.
  const STALE_MS = Number(process.env.SIRI_STALE_MS ?? 75_000);
  const fresh = (a: TripArrival): boolean =>
    !a.recordedMs || Date.now() - a.recordedMs <= STALE_MS;
  let realtime = false;
  let siriArrivals: TripArrival[] = [];
  let stopLat: number | null = null;
  let stopLon: number | null = null;
  if ((siriEnabled() || SIRI_BRIDGE_URL) && departures.length > 0 && liveMode) {
    try {
      const codeRows = await sql`
        SELECT stop_code, stop_lat, stop_lon FROM stops WHERE stop_id = ${id} LIMIT 1
      `;
      const stopCode = codeRows[0]?.stop_code as string | undefined;
      stopLat = codeRows[0]?.stop_lat != null ? Number(codeRows[0].stop_lat) : null;
      stopLon = codeRows[0]?.stop_lon != null ? Number(codeRows[0].stop_lon) : null;
      if (stopCode) {
        if (siriEnabled()) {
          // Direct on-demand SIRI query (cached ~10s, shared across viewers).
          siriArrivals = (await getStopArrivals(stopCode)) as SiriTripArrival[];
        } else if (SIRI_BRIDGE_URL) {
          // Transitional: external bridge proxy.
          const res = await fetch(
            `${SIRI_BRIDGE_URL}/departures?stop_code=${encodeURIComponent(stopCode)}`,
            { signal: AbortSignal.timeout(3000) },
          );
          if (res.ok) {
            const body = (await res.json()) as { arrivals?: TripArrival[] };
            siriArrivals = body.arrivals ?? [];
          }
        }
      }
    } catch (err) {
      console.error("[stops] realtime departures overlay failed:", err);
    }
  }

  const nowEpoch = Math.floor(Date.now() / 1000);
  // Render an epoch back to a "HH:MM:SS" Asia/Jerusalem clock string, the
  // same shape as GTFS departure_time, so the SIRI-corrected schedule slots
  // into the existing field with no client change.
  const localHms = (epochSec: number): string =>
    new Date(epochSec * 1000).toLocaleTimeString("en-GB", {
      timeZone: "Asia/Jerusalem",
      hour12: false,
    });

  // CP4: replace the agency ExpectedArrivalTime with a POSITION-BASED ETA for
  // buses (rt_board_eta in Postgres). The agency ETA is schedule-bound and
  // goes stale (frozen countdown, ETA inverse to distance); rt_board_eta
  // snaps the vehicle's GPS to its shape, derives a live schedule-deviation,
  // and gates the agency value — substituting the position ETA only when the
  // agency one is implausible/stale, and trusting the operator otherwise. Rail
  // / light rail (route_type 0,2, no shapes) keep the agency ETA by design.
  // One batched call: feed every live arrival's (route_id, origin, lat/lon,
  // route_type, agency_eta) through the function; map result back by trip key.
  const correctedEta = new Map<string, number>(); // "route_id|origin" -> epoch sec
  const liveArrivals = siriArrivals.filter(
    (a) => a.live && a.lat != null && a.lon != null && fresh(a),
  );
  if (liveArrivals.length > 0) {
    try {
      // bun:sql doesn't allow an object-array helper as a VALUES table
      // (helpers are INSERT/UPDATE/WHERE-IN only), so pass parallel arrays
      // and unnest them into a derived table. Keys stay aligned by index.
      const keys = liveArrivals.map((a) => `${a.lineRef}|${a.originDeparture}`);
      const routeIds = liveArrivals.map((a) => a.lineRef);
      const origins = liveArrivals.map((a) => a.originDeparture);
      const lats = liveArrivals.map((a) => a.lat!);
      const lons = liveArrivals.map((a) => a.lon!);
      const agencyEtas = liveArrivals.map((a) =>
        new Date(a.eta * 1000).toISOString(),
      );
      const departedFlags = liveArrivals.map((a) => a.departed !== false);
      // Canonical trip_id + the operator odometer (DistanceFromStop), passed so
      // rt_board_eta resolves the exact trip and uses the exact along-shape
      // position. Empty string / -1 => "not provided" (the function treats them
      // as NULL and falls back to the snap + tolerance match).
      const tripIds = liveArrivals.map((a) => a.tripId ?? "");
      const dists = liveArrivals.map((a) => a.distanceFromStop ?? -1);
      const corrected = await sql`
        SELECT v.k,
               EXTRACT(EPOCH FROM b.eta_ts)::bigint AS eta_sec,
               b.source, b.detail, b.d_remain_m, b.deviation_sec
        FROM unnest(
               ${keys}::text[], ${routeIds}::text[], ${origins}::text[],
               ${lats}::float8[], ${lons}::float8[], ${agencyEtas}::timestamptz[],
               ${departedFlags}::boolean[], ${tripIds}::text[], ${dists}::float8[]
             ) AS v(k, route_id, origin, lat, lon, agency_eta, departed, trip_id, dist)
        JOIN routes r ON r.route_id = v.route_id
        CROSS JOIN LATERAL rt_board_eta(
          v.route_id, v.origin, v.lat, v.lon,
          ${id}, COALESCE(r.route_type, 3), v.agency_eta, v.departed,
          p_trip_id => NULLIF(v.trip_id, ''), p_dist => NULLIF(v.dist, -1)
        ) b
        WHERE b.eta_ts IS NOT NULL
      `;
      for (const row of corrected as Array<{ k: string; eta_sec: string; source: string; detail: string; d_remain_m: number | null; deviation_sec: number | null }>) {
        correctedEta.set(row.k, Number(row.eta_sec));
        if (process.env.SIRI_DEBUG === "1") {
          const a = liveArrivals.find((x) => `${x.lineRef}|${x.originDeparture}` === row.k);
          const nowS = Math.floor(Date.now() / 1000);
          console.error(
            `[stops ETA] stop=${id} line=${a?.lineRef} src=${row.source}/${row.detail} d_remain=${row.d_remain_m == null ? "-" : Math.round(row.d_remain_m)}m dev=${row.deviation_sec == null ? "-" : Math.round(row.deviation_sec)}s posETA=+${Math.round((Number(row.eta_sec) - nowS) / 60)}min agencyETA=+${Math.round((a!.eta - nowS) / 60)}min dist=${a?.distanceFromStop ?? "-"}`,
          );
        }
      }
    } catch (err) {
      console.error("[stops] position-ETA (rt_board_eta) failed:", err);
      // Non-fatal: fall through to the agency ETA below.
    }
  }

  // Index FRESH SIRI arrivals two ways: by the exact reconstructed trip_id
  // (canonical, primary) and by "<route_id>|<origin HH:MM>" (fallback), applying
  // the position-corrected ETA where rt_board_eta produced one. STALE arrivals are
  // excluded entirely — they no longer override the schedule, so a vehicle that
  // went quiet degrades to its GTFS time (and is dropped downstream if already
  // past = "assume it passed") instead of a frozen live "Now".
  const siriByTrip = new Map<string, TripArrival>();
  const siriByTripId = new Map<string, TripArrival>();
  for (const a of siriArrivals) {
    if (!fresh(a)) continue;
    const key = `${a.lineRef}|${a.originDeparture}`;
    const corrected = correctedEta.get(key);
    const row = corrected != null ? { ...a, eta: corrected } : a;
    siriByTrip.set(key, row);
    if (a.tripId) siriByTripId.set(a.tripId, row);
  }
  if (process.env.SIRI_DEBUG === "1" && siriArrivals.length > 0) {
    const total = siriArrivals.length;
    const liveAll = siriArrivals.filter((a) => a.live && a.lat != null);
    const liveStale = liveAll.filter((a) => !fresh(a));
    const ages = liveAll
      .filter((a) => a.recordedMs)
      .map((a) => Math.round((Date.now() - a.recordedMs!) / 1000))
      .sort((x, y) => x - y);
    const med = ages.length ? ages[Math.floor(ages.length / 2)] : -1;
    const withId = siriArrivals.filter((a) => a.tripId).length;
    const withDist = siriArrivals.filter((a) => a.distanceFromStop != null).length;
    console.error(
      `[stops DBG] stop=${id} arrivals=${total} live=${liveAll.length} liveStale=${liveStale.length} liveAgeMedian=${med}s liveAgeMax=${ages.length ? ages[ages.length - 1] : -1}s liveArrivalsUsed=${liveArrivals.length} positionETAs=${correctedEta.size} tripId=${withId}/${total} dist=${withDist}/${total}`,
    );
  }
  const tripKeyOf = (d: Record<string, unknown>): string =>
    `${String(d.route_id ?? "")}|${String(d.origin_departure ?? "")}`;

  const staticRows = (departures as Array<Record<string, unknown>>).map((d) => {
    const scheduledEpoch = Number(d.scheduled_epoch);
    // Canonical join on the exact trip_id first; fall back to (route_id, HH:MM).
    const tid = d.trip_id != null ? String(d.trip_id) : undefined;
    const match =
      (tid ? siriByTripId.get(tid) : undefined) ?? siriByTrip.get(tripKeyOf(d));
    if (match) {
      if (match.live) {
        realtime = true;
        return {
          row: {
            ...d,
            realtime: true,
            predicted_arrival_time: new Date(match.eta * 1000).toISOString(),
          },
          eff: match.eta,
        };
      }
      // SIRI knows this trip but it's not tracked yet: use its (operator)
      // schedule, which the reference board follows. Row stays grey.
      return {
        row: {
          ...d,
          realtime: false,
          departure_time: localHms(match.eta),
          schedule_source: "siri",
        },
        eff: match.eta,
      };
    }
    // SIRI silent on this exact trip: keep our GTFS schedule.
    return { row: { ...d, realtime: false }, eff: scheduledEpoch };
  });

  // Coverage: SIRI may report a tracked trip whose static row fell outside
  // our window (e.g. a late bus whose scheduled time already passed the
  // grace bound). Surface those leftover LIVE arrivals as their own rows,
  // borrowing line-level display fields (operator color, headsign) from a
  // static row of the same route_id.
  const matchedKeys = new Set(
    (departures as Array<Record<string, unknown>>).map(tripKeyOf),
  );
  const matchedTripIds = new Set(
    (departures as Array<Record<string, unknown>>)
      .map((d) => (d.trip_id != null ? String(d.trip_id) : ""))
      .filter(Boolean),
  );
  const routeTemplate: Record<string, Record<string, unknown>> = {};
  for (const d of departures as Array<Record<string, unknown>>) {
    const rid = String(d.route_id ?? "");
    if (!routeTemplate[rid]) routeTemplate[rid] = d;
  }
  // Candidate orphans: FRESH live arrivals we couldn't match to a scheduled trip
  // by EITHER key (canonical trip_id or route_id|origin) — e.g. SIRI's
  // OriginAimedDepartureTime is inconsistent with our GTFS and the id didn't
  // reconstruct. Stale fixes are excluded (no phantom orphan "Now").
  const orphanCandidates = siriArrivals.filter(
    (a) =>
      a.live &&
      fresh(a) &&
      a.lat != null &&
      a.lon != null &&
      !matchedKeys.has(`${a.lineRef}|${a.originDeparture}`) &&
      !(a.tripId && matchedTripIds.has(a.tripId)) &&
      routeTemplate[a.lineRef],
  );

  // Resolve each orphan's ETA from its GPS ALONE via rt_orphan_eta — never
  // from SIRI's claimed ExpectedArrivalTime, which for these is unreliable
  // (it's why they didn't match). The function snaps the vehicle to the
  // route's active trips and returns now + the schedule's remaining travel
  // time from where the bus physically is; it returns NULL when the GPS
  // can't be placed on a serving trip (off-route / already past), in which
  // case we DROP the orphan rather than invent a time. This kills the
  // "bus 15 km away shown as 3 min" phantom that duplicated a real arrival.
  const orphanEta = new Map<number, number>(); // index -> epoch sec
  if (orphanCandidates.length > 0) {
    try {
      const idxs = orphanCandidates.map((_, i) => i);
      const routeIds = orphanCandidates.map((a) => a.lineRef);
      const lats = orphanCandidates.map((a) => a.lat!);
      const lons = orphanCandidates.map((a) => a.lon!);
      const rows = await sql`
        SELECT v.i,
               EXTRACT(EPOCH FROM rt_orphan_eta(
                 v.route_id, v.lat, v.lon, ${id}
               ))::bigint AS eta_sec
        FROM unnest(
               ${idxs}::int[], ${routeIds}::text[],
               ${lats}::float8[], ${lons}::float8[]
             ) AS v(i, route_id, lat, lon)
      `;
      for (const row of rows as Array<{ i: number; eta_sec: string | null }>) {
        if (row.eta_sec != null) orphanEta.set(Number(row.i), Number(row.eta_sec));
      }
    } catch (err) {
      console.error("[stops] orphan position-ETA failed:", err);
    }
  }

  // Straight-line metres between two lat/lon (good enough at city scale).
  const metersBetween = (la1: number, lo1: number, la2: number, lo2: number): number => {
    const R = 6371000, toRad = (d: number) => (d * Math.PI) / 180;
    const dLat = toRad(la2 - la1), dLon = toRad(lo2 - lo1);
    const x =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(la1)) * Math.cos(toRad(la2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  };
  const NEAR_M = 1500; // a live bus this close is a real arrival, never drop it
  const BUS_MPS = 5; // ~18 km/h incl. stops, for a coarse near-bus ETA fallback

  const extraRows: Array<{ row: Record<string, unknown>; eff: number }> = [];
  orphanCandidates.forEach((a, i) => {
    let eta = orphanEta.get(i);
    if (eta == null) {
      // Couldn't snap to the route. Only drop it if the bus is genuinely far
      // (the "15 km away shown as 3 min" phantom). A live, GPS-bearing bus that
      // is physically NEAR the stop is a real arrival the rider can see — keep
      // it with a coarse straight-line ETA rather than throwing it away.
      if (stopLat == null || stopLon == null) return;
      const dist = metersBetween(stopLat, stopLon, a.lat!, a.lon!);
      if (dist > NEAR_M) return; // far -> drop (phantom)
      eta = nowEpoch + Math.round(dist / BUS_MPS);
    }
    const tmpl = routeTemplate[a.lineRef]!;
    realtime = true;
    extraRows.push({
      row: {
        ...tmpl,
        trip_id: undefined,
        realtime: true,
        predicted_arrival_time: new Date(eta * 1000).toISOString(),
      },
      eff: eta,
    });
  });

  const ranked = [...staticRows, ...extraRows]
    // Live rows: keep if arriving now or later (60s grace for "arriving").
    // Non-live rows: strictly future, so the grace window only resurfaces
    // buses we actually have a live prediction for.
    .filter(({ row, eff }) =>
      row.realtime ? eff >= nowEpoch - 60 : eff >= nowEpoch,
    )
    // One time axis: predicted for live, SIRI-or-GTFS schedule otherwise.
    .sort((a, b) => a.eff - b.eff);

  // Drop a GREY row when a LIVE row of the same line arrives within
  // DEDUP_WINDOW. Such a grey is almost always the same physical bus the
  // exact (route_id, origin) join missed by a minute (SIRI's origin time
  // drifts from our GTFS), surfacing once as a matched live/orphan row and
  // again as an unmatched grey — the duplicate (one green, one white) at
  // nearly the same minute. Collapsing grey-into-live removes the clutter
  // and matches the reference board, which shows only the live one.
  //
  // Deliberately one-directional: we NEVER drop a live row, so a genuinely
  // distinct tracked bus can't be hidden. Two live rows close together are
  // kept (real bunching); two grey rows close together are kept (we don't
  // merge schedule). At worst this hides a scheduled twin ~1-2 min from a
  // live bus, which is the right call for the board.
  const DEDUP_WINDOW = 150; // seconds
  const liveMinsByLine = new Map<string, number[]>();
  for (const { row, eff } of ranked) {
    if (!row.realtime) continue;
    const line = String((row as Record<string, unknown>).route_short_name ?? "");
    (liveMinsByLine.get(line) ?? liveMinsByLine.set(line, []).get(line)!).push(eff);
  }
  const deduped = ranked.filter(({ row, eff }) => {
    if (row.realtime) return true; // never drop a live row
    const line = String((row as Record<string, unknown>).route_short_name ?? "");
    const liveTimes = liveMinsByLine.get(line);
    if (!liveTimes || liveTimes.length === 0) return true;
    // The line IS being tracked live. A scheduled (grey) bus EARLIER than the
    // soonest live one is a phantom: if a 33א were really arriving in 2 min,
    // SIRI would be tracking it; instead the next tracked 33א is ~24 min out, so
    // the 2-min scheduled row is a late/cancelled run. Drop it (matches the
    // reference board, which shows only the live 20-min bus).
    const minLive = Math.min(...liveTimes);
    if (eff < minLive) return false;
    // Drop a grey duplicate within the window of any live row of this line.
    return !liveTimes.some((lt) => Math.abs(lt - eff) <= DEDUP_WINDOW);
  });

  const enriched = deduped
    .sort((a, b) => a.eff - b.eff)
    .slice(0, limit)
    .map(({ row }) => {
      // Drop internal-only fields from the wire shape (used server-side for
      // the realtime join / sort, not part of the client contract).
      const rest = { ...row } as Record<string, unknown>;
      delete rest.scheduled_epoch;
      delete rest.origin_departure;
      delete rest.route_id;
      return rest;
    });

  return c.json({
    realtime,
    stop_id: id,
    window_minutes: minutes,
    count: enriched.length,
    departures: enriched,
  });
});

export default app;
