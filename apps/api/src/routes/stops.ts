import { Hono } from "hono";
import { z } from "zod";
import { sql } from "../db";

const app = new Hono();

// Optional realtime overlay for departures. When set (only where the
// SIRI->GTFS-RT bridge runs, e.g. http://siri-bridge:8090), the upcoming
// endpoint asks the bridge for live predicted arrivals at the stop and
// merges them by trip_id. Unset elsewhere => static schedule only.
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
  // enrichment script adds those so MOTIS treats clustered poles as one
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
  const { minutes, limit } = parsed.data;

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
  const LATE_GRACE = 3600;
  const departures = await sql`
    WITH now_local AS (
      SELECT
        DATE(NOW() AT TIME ZONE 'Asia/Jerusalem') AS today,
        EXTRACT(EPOCH FROM (NOW() AT TIME ZONE 'Asia/Jerusalem')::time)::int
          AS now_sec,
        EXTRACT(DOW FROM DATE(NOW() AT TIME ZONE 'Asia/Jerusalem'))::int
          AS dow
    )
    SELECT
      st.trip_id,
      st.departure_time,
      r.route_short_name,
      r.route_long_name,
      r.route_type,
      r.agency_id,
      t.trip_headsign,
      t.direction_id,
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
        SPLIT_PART(st.departure_time, ':', 1)::int * 3600
        + SPLIT_PART(st.departure_time, ':', 2)::int * 60
        + SPLIT_PART(st.departure_time, ':', 3)::int
      ) BETWEEN n.now_sec - ${LATE_GRACE}::int
            AND n.now_sec + ${minutes}::int * 60
    ORDER BY st.departure_time
    LIMIT 100
  `;

  // Realtime overlay: ask the bridge for live predicted arrivals at this
  // stop, keyed by LINE. Best-effort and gated — if the bridge isn't
  // configured or the call fails, we ship the static schedule.
  //
  // We match on (line + arrival time), NOT trip_id. SIRI's
  // DatedVehicleJourneyRef is not reliably the GTFS trip_id (verified:
  // line 66's dvjr `499336` exists in no feed version; only ~5/9 dvjr
  // matched), so a trip_id merge silently dropped most realtime. Instead
  // we zip each line's SIRI arrivals against that line's static rows in
  // ascending time order: the Nth upcoming SIRI arrival of line L maps to
  // the Nth upcoming static row of line L. SIRI arrivals carry a `live`
  // flag (tracked vehicle = green; otherwise it's the operator schedule,
  // which we still prefer over our GTFS time since the reference board
  // follows it).
  type LineArrival = { eta: number; live: boolean };
  let realtime = false;
  let arrivalsByLine: Record<string, LineArrival[]> = {};
  if (SIRI_BRIDGE_URL && departures.length > 0) {
    try {
      const codeRows = await sql`
        SELECT stop_code FROM stops WHERE stop_id = ${id} LIMIT 1
      `;
      const stopCode = codeRows[0]?.stop_code as string | undefined;
      if (stopCode) {
        const res = await fetch(
          `${SIRI_BRIDGE_URL}/departures?stop_code=${encodeURIComponent(stopCode)}`,
          { signal: AbortSignal.timeout(3000) },
        );
        if (res.ok) {
          const body = (await res.json()) as {
            arrivals?: Record<string, LineArrival[]>;
          };
          arrivalsByLine = body.arrivals ?? {};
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

  // Match each static row to the NEAREST-in-time SIRI arrival of the same
  // line (not by index). Index-zip drifts whenever a bus has already
  // departed in SIRI's view but our static feed still lists it: the
  // indices slip by one and every subsequent pairing — and thus every
  // predicted time — is wrong (the "scatter"). Nearest-time matching is
  // robust to count/offset differences between the two lists. Each SIRI
  // arrival is consumed at most once (a Set of used indices per line), so
  // two static rows can't claim the same arrival.
  const MATCH_TOLERANCE_SEC = 12 * 60;
  const usedByLine: Record<string, Set<number>> = {};

  const matchNearest = (
    line: string,
    schedEpoch: number,
  ): { eta: number; live: boolean } | null => {
    const candidates = arrivalsByLine[line];
    if (!candidates || candidates.length === 0) return null;
    const used = (usedByLine[line] ??= new Set());
    let best = -1;
    let bestDelta = Infinity;
    for (let i = 0; i < candidates.length; i++) {
      if (used.has(i)) continue;
      const delta = Math.abs(candidates[i]!.eta - schedEpoch);
      if (delta < bestDelta) {
        bestDelta = delta;
        best = i;
      }
    }
    if (best < 0 || bestDelta > MATCH_TOLERANCE_SEC) return null;
    used.add(best);
    return candidates[best]!;
  };

  const staticRows = (departures as Array<Record<string, unknown>>).map((d) => {
    const line = String(d.route_short_name ?? "");
    const scheduledEpoch = Number(d.scheduled_epoch);
    const match = matchNearest(line, scheduledEpoch);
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
    return { row: { ...d, realtime: false }, eff: scheduledEpoch };
  });

  // Coverage: SIRI may report more arrivals for a line than our static
  // window returned (a live bus whose static row fell outside the window,
  // or extra runs). Surface those leftover LIVE arrivals as their own rows
  // so the board carries the same realtime breadth as the reference board,
  // borrowing line-level display fields (operator color, headsign, etc.)
  // from any static row of the same line.
  const lineTemplate: Record<string, Record<string, unknown>> = {};
  for (const d of departures as Array<Record<string, unknown>>) {
    const line = String(d.route_short_name ?? "");
    if (!lineTemplate[line]) lineTemplate[line] = d;
  }
  const extraRows: Array<{ row: Record<string, unknown>; eff: number }> = [];
  for (const [line, candidates] of Object.entries(arrivalsByLine)) {
    const used = usedByLine[line] ?? new Set<number>();
    const tmpl = lineTemplate[line];
    if (!tmpl) continue; // line not in our static schedule for this stop/day
    for (let i = 0; i < candidates.length; i++) {
      if (used.has(i)) continue;
      const a = candidates[i]!;
      if (!a.live) continue; // only resurface tracked buses, not extra schedule
      realtime = true;
      extraRows.push({
        row: {
          ...tmpl,
          trip_id: undefined,
          realtime: true,
          predicted_arrival_time: new Date(a.eta * 1000).toISOString(),
        },
        eff: a.eta,
      });
    }
  }

  const enriched = [...staticRows, ...extraRows]
    // Live rows: keep if arriving now or later (60s grace for "arriving").
    // Non-live rows: strictly future, so the grace window only resurfaces
    // buses we actually have a live prediction for.
    .filter(({ row, eff }) =>
      row.realtime ? eff >= nowEpoch - 60 : eff >= nowEpoch,
    )
    // One time axis: predicted for live, SIRI-or-GTFS schedule otherwise.
    .sort((a, b) => a.eff - b.eff)
    .slice(0, limit)
    .map(({ row }) => {
      // Drop the internal sort key from the wire shape.
      const rest = { ...row } as Record<string, unknown>;
      delete rest.scheduled_epoch;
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
