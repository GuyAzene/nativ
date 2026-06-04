// SIRI -> GTFS-RT bridge.
//
// Polls the MoT SIRI-SM system snapshot on an interval, converts it to a
// GTFS-Realtime FeedMessage, and serves the latest protobuf at
// GET /gtfsrt.pb for MOTIS to poll. Runs only where the SIRI endpoint is
// reachable (IP-locked host with creds).
//
//   bun run src/index.ts            # poll + serve
//   bun run src/index.ts --once     # fetch once, print stats, exit (validation)

import GtfsRt from "gtfs-realtime-bindings";
import { fetchSnapshot, fetchStopDepartures, type SiriJourney } from "./siri.ts";
import { buildFeed, type ConvertStats } from "./convert.ts";
import { archivePositions } from "./archive.ts";

const { transit_realtime: rt } = GtfsRt;

const BASE_URL = process.env.MOT_SIRI_BASE_URL;
const KEY = process.env.MOT_SIRI_KEY;
const PORT = Number(process.env.PORT ?? 8090);
const POLL_INTERVAL_MS = Number(process.env.SIRI_POLL_INTERVAL_MS ?? 30000);

if (!BASE_URL || !KEY) {
  console.error("FATAL: MOT_SIRI_BASE_URL and MOT_SIRI_KEY must be set");
  process.exit(1);
}

// One live vehicle currently running a line (route_id), from the full-system
// snapshot. Only journeys that carry a VehicleLocation are vehicles; the rest
// are schedule-only and never appear here. Served by GET /vehicles?line_ref=X
// so the client can plot moving buses along a selected line's path.
interface LineVehicle {
  vehicle_ref: string;
  lat: number;
  lon: number;
  bearing?: number;
  /** OriginAimedDepartureTime "HH:MM" — pairs the vehicle to a specific run. */
  origin_departure?: string;
  /** Snapshot recording time, epoch ms (== last successful poll). */
  recorded_at_ms: number;
}

interface State {
  buffer: Uint8Array;
  stats: ConvertStats | null;
  updatedAt: number; // epoch ms of last successful build
  fetchedAt: number; // epoch ms of last fetch attempt
  lastError: string | null;
  responseTimestamp?: string;
  // route_id (SIRI LineRef) -> live vehicles on it, rebuilt every poll.
  vehiclesByLine: Map<string, LineVehicle[]>;
}

const state: State = {
  buffer: emptyFeed(),
  stats: null,
  updatedAt: 0,
  fetchedAt: 0,
  lastError: null,
  vehiclesByLine: new Map(),
};

// Index the snapshot's live vehicles by line (route_id). A journey is a live
// vehicle iff it carries a GPS position; schedule-only journeys are skipped.
function indexVehiclesByLine(
  journeys: SiriJourney[],
  nowMs: number,
): Map<string, LineVehicle[]> {
  const map = new Map<string, LineVehicle[]>();
  for (const j of journeys) {
    if (!j.lineRef || j.lat == null || j.lon == null || !j.vehicleRef) continue;
    const arr = map.get(j.lineRef);
    const v: LineVehicle = {
      vehicle_ref: j.vehicleRef,
      lat: j.lat,
      lon: j.lon,
      bearing: j.bearing,
      origin_departure: j.originDeparture,
      recorded_at_ms: nowMs,
    };
    if (arr) arr.push(v);
    else map.set(j.lineRef, [v]);
  }
  return map;
}

// Per-stop departures cache (GET /departures). Each entry is a fresh
// StopMonitoring query, cached briefly so repeated views of the same
// stop don't hammer the SIRI endpoint. trip_id -> predicted epoch sec.
const DEP_CACHE_MS = 15000;

// One predicted arrival at the stop, identified by its exact GTFS trip via
// (lineRef == route_id) + (originDeparture == trip's first-stop departure).
// Verified: (route_id, origin-departure-minute) is unique per route per day,
// and SIRI's LineRef/OriginAimedDepartureTime map to GTFS route_id/origin
// departure to the minute. This is stable across feed publications, unlike
// SIRI's DatedVehicleJourneyRef (line 66's dvjr `499336` exists in no feed
// version), which is why we join on this instead of trip_id.
interface TripArrival {
  /** SIRI LineRef == GTFS route_id. */
  lineRef: string;
  /** OriginAimedDepartureTime as "HH:MM". */
  originDeparture: string;
  /** Agency predicted arrival at this stop, epoch sec (SIRI ExpectedArrivalTime). */
  eta: number;
  /** True when a tracked vehicle backs it (green); false = SIRI schedule. */
  live: boolean;
  /** False = vehicle has not started its journey (sitting at/near origin). */
  departed?: boolean;
  /** Vehicle GPS (when live) so the API can compute a position-based ETA. */
  lat?: number;
  lon?: number;
}
interface StopBoard {
  /** One entry per identified trip arriving at this stop. */
  arrivals: TripArrival[];
}
const depCache = new Map<string, { at: number; board: StopBoard }>();

async function stopBoard(stopCode: string): Promise<StopBoard> {
  const cached = depCache.get(stopCode);
  if (cached && Date.now() - cached.at < DEP_CACHE_MS) {
    return cached.board;
  }
  const visits = await fetchStopDepartures(BASE_URL!, KEY!, stopCode);

  // Key by (lineRef, originDeparture) — the exact trip identity. Dedupe the
  // same trip seen as several visits (a fresh live row + a stale schedule
  // copy); prefer the live one, and among same-liveness keep the freshest.
  const byTrip = new Map<string, TripArrival & { recordedMs: number }>();
  for (const v of visits) {
    if (!v.lineRef || !v.originDeparture || !v.etaIso) continue;
    const ms = Date.parse(v.etaIso);
    if (!Number.isFinite(ms)) continue;
    const eta = Math.floor(ms / 1000);
    const recordedMs = v.recordedAt ? Date.parse(v.recordedAt) : 0;
    const key = `${v.lineRef}|${v.originDeparture}`;
    const existing = byTrip.get(key);
    const better =
      !existing ||
      (v.live && !existing.live) ||
      (v.live === existing.live && recordedMs > existing.recordedMs);
    if (better) {
      byTrip.set(key, {
        lineRef: v.lineRef,
        originDeparture: v.originDeparture,
        eta,
        live: v.live,
        departed: v.departed,
        lat: v.lat,
        lon: v.lon,
        recordedMs,
      });
    }
  }
  const board: StopBoard = {
    arrivals: [...byTrip.values()]
      .map(({ recordedMs, ...a }) => a)
      .sort((a, b) => a.eta - b.eta),
  };
  depCache.set(stopCode, { at: Date.now(), board });
  return board;
}

function emptyFeed(): Uint8Array {
  const msg = rt.FeedMessage.fromObject({
    header: {
      gtfsRealtimeVersion: "2.0",
      incrementality: rt.FeedHeader.Incrementality.FULL_DATASET,
      timestamp: Math.floor(Date.now() / 1000),
    },
    entity: [],
  });
  return rt.FeedMessage.encode(msg).finish();
}

// In-flight guard: setInterval fires on a fixed cadence regardless of how
// long a poll takes. The full-system snapshot is large, so at a short
// interval a slow fetch could otherwise overlap the next tick and stack
// concurrent heavy requests against MoT. Skip a tick if one is still running.
let polling = false;

async function poll(): Promise<void> {
  if (polling) {
    console.warn("[siri-bridge] poll still in flight; skipping this tick");
    return;
  }
  polling = true;
  state.fetchedAt = Date.now();
  try {
    const snap = await fetchSnapshot(BASE_URL!, KEY!);
    const { buffer, stats } = buildFeed(
      snap.journeys,
      Math.floor(Date.now() / 1000),
    );
    const now = Date.now();
    state.buffer = buffer;
    state.stats = stats;
    state.responseTimestamp = snap.responseTimestamp;
    state.vehiclesByLine = indexVehiclesByLine(snap.journeys, now);
    state.updatedAt = now;
    state.lastError = null;
    // Best-effort: persist this snapshot's vehicle positions for the
    // historical segment-speed model (Stage 2). Never blocks/fails the poll.
    void archivePositions(snap.journeys);
    console.log(
      `[siri-bridge] ${new Date().toISOString()} journeys=${stats.journeys} ` +
        `matched=${stats.matchedTrips} unscheduled=${stats.unscheduled} ` +
        `stop_time_updates=${stats.stopTimeUpdates} vehicles=${stats.vehiclePositions} ` +
        `bytes=${buffer.length}`,
    );
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    console.error(`[siri-bridge] poll failed: ${state.lastError}`);
  } finally {
    polling = false;
  }
}

// --once: validation path. Fetch, convert, decode-back, print stats.
if (process.argv.includes("--once")) {
  await poll();
  if (!state.stats) {
    console.error("no data");
    process.exit(1);
  }
  const decoded = rt.FeedMessage.decode(state.buffer);
  const tripUpdates = decoded.entity.filter((e) => e.tripUpdate);
  console.log(JSON.stringify(state.stats, null, 2));
  console.log("decoded entities:", decoded.entity.length);
  console.log(
    "sample trip_ids:",
    tripUpdates.slice(0, 5).map((e) => e.tripUpdate!.trip!.tripId),
  );
  console.log(
    "sample first StopTimeUpdate:",
    JSON.stringify(tripUpdates[0]?.tripUpdate?.stopTimeUpdate?.[0]),
  );
  process.exit(0);
}

// Server + poll loop.
await poll();
setInterval(poll, POLL_INTERVAL_MS);

const ageSec = () => Math.round((Date.now() - state.updatedAt) / 1000);

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/gtfsrt.pb") {
      console.log(
        `[siri-bridge] GET /gtfsrt.pb from ${req.headers.get("user-agent") ?? "?"} (${state.buffer.length} bytes)`,
      );
      return new Response(state.buffer as unknown as BodyInit, {
        headers: { "content-type": "application/x-protobuf" },
      });
    }
    if (url.pathname === "/health") {
      // Stale if no successful update in 3 poll intervals.
      const stale = state.updatedAt === 0 ||
        Date.now() - state.updatedAt > POLL_INTERVAL_MS * 3;
      return Response.json(
        {
          status: stale ? "stale" : "ok",
          age_seconds: state.updatedAt ? ageSec() : null,
          last_error: state.lastError,
        },
        { status: stale ? 503 : 200 },
      );
    }
    if (url.pathname === "/debug") {
      return Response.json({
        stats: state.stats,
        age_seconds: state.updatedAt ? ageSec() : null,
        response_timestamp: state.responseTimestamp,
        last_error: state.lastError,
        poll_interval_ms: POLL_INTERVAL_MS,
        departures_cache_size: depCache.size,
        lines_with_vehicles: state.vehiclesByLine.size,
      });
    }
    // Realtime predicted arrivals at a stop, keyed by LINE, via a direct
    // per-stop StopMonitoring query (complete coverage). The API zips each
    // line's arrivals against that line's static rows by time order.
    if (url.pathname === "/departures") {
      const stopCode = url.searchParams.get("stop_code");
      if (!stopCode) {
        return Response.json({ error: "stop_code required" }, { status: 400 });
      }
      try {
        const board = await stopBoard(stopCode);
        return Response.json({ stop_code: stopCode, ...board });
      } catch (err) {
        return Response.json(
          {
            stop_code: stopCode,
            arrivals: [],
            error: err instanceof Error ? err.message : String(err),
          },
          { status: 502 },
        );
      }
    }
    // Live vehicles currently running one or more lines (route_ids), from the
    // last full-system snapshot. line_ref may be comma-separated (a display
    // "line" maps to several directional route_ids). Used by the API's
    // /lines/vehicles proxy to plot moving buses on the line-detail map.
    if (url.pathname === "/vehicles") {
      const lineRef = url.searchParams.get("line_ref");
      if (!lineRef) {
        return Response.json({ error: "line_ref required" }, { status: 400 });
      }
      const refs = lineRef
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const vehicles = refs.flatMap((r) => state.vehiclesByLine.get(r) ?? []);
      return Response.json({
        line_ref: lineRef,
        age_seconds: state.updatedAt ? ageSec() : null,
        vehicles,
      });
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(`[siri-bridge] serving /gtfsrt.pb on :${PORT}, polling every ${POLL_INTERVAL_MS}ms`);
