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
import { fetchSnapshot, fetchStopDepartures } from "./siri.ts";
import { buildFeed, reconstructTripId, type ConvertStats } from "./convert.ts";

const { transit_realtime: rt } = GtfsRt;

const BASE_URL = process.env.MOT_SIRI_BASE_URL;
const KEY = process.env.MOT_SIRI_KEY;
const PORT = Number(process.env.PORT ?? 8090);
const POLL_INTERVAL_MS = Number(process.env.SIRI_POLL_INTERVAL_MS ?? 30000);

if (!BASE_URL || !KEY) {
  console.error("FATAL: MOT_SIRI_BASE_URL and MOT_SIRI_KEY must be set");
  process.exit(1);
}

interface State {
  buffer: Uint8Array;
  stats: ConvertStats | null;
  updatedAt: number; // epoch ms of last successful build
  fetchedAt: number; // epoch ms of last fetch attempt
  lastError: string | null;
  responseTimestamp?: string;
}

const state: State = {
  buffer: emptyFeed(),
  stats: null,
  updatedAt: 0,
  fetchedAt: 0,
  lastError: null,
};

// Per-stop departures cache (GET /departures). Each entry is a fresh
// StopMonitoring query, cached briefly so repeated views of the same
// stop don't hammer the SIRI endpoint. trip_id -> predicted epoch sec.
const DEP_CACHE_MS = 15000;
const depCache = new Map<
  string,
  { at: number; predictions: Record<string, number> }
>();

async function stopPredictions(
  stopCode: string,
): Promise<Record<string, number>> {
  const cached = depCache.get(stopCode);
  if (cached && Date.now() - cached.at < DEP_CACHE_MS) {
    return cached.predictions;
  }
  const visits = await fetchStopDepartures(BASE_URL!, KEY!, stopCode);

  // The feed can return the same trip as several visits (a fresh GPS row
  // plus a stale schedule copy with an older RecordedAtTime). Keep, per
  // trip, the FRESHEST live visit — not whichever happened to come last in
  // array order — so a stale duplicate can't throw the predicted time off.
  const best = new Map<string, { eta: number; recordedMs: number }>();
  for (const v of visits) {
    // Only emit predictions for visits backed by a live tracked vehicle.
    // Schedule-only visits carry an ETA too, but it equals the timetable
    // (zero delay), so the API must leave those rows scheduled (grey).
    if (!v.live) continue;
    const tripId = reconstructTripId(v.datedRef, v.dataFrameRef);
    if (!tripId || !v.etaIso) continue;
    const ms = Date.parse(v.etaIso);
    if (!Number.isFinite(ms)) continue;
    const recordedMs = v.recordedAt ? Date.parse(v.recordedAt) : 0;
    const prev = best.get(tripId);
    if (!prev || recordedMs > prev.recordedMs) {
      best.set(tripId, { eta: Math.floor(ms / 1000), recordedMs });
    }
  }
  const predictions: Record<string, number> = {};
  for (const [tripId, { eta }] of best) predictions[tripId] = eta;
  depCache.set(stopCode, { at: Date.now(), predictions });
  return predictions;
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

async function poll(): Promise<void> {
  state.fetchedAt = Date.now();
  try {
    const snap = await fetchSnapshot(BASE_URL!, KEY!);
    const { buffer, stats } = buildFeed(
      snap.journeys,
      Math.floor(Date.now() / 1000),
    );
    state.buffer = buffer;
    state.stats = stats;
    state.responseTimestamp = snap.responseTimestamp;
    state.updatedAt = Date.now();
    state.lastError = null;
    console.log(
      `[siri-bridge] ${new Date().toISOString()} journeys=${stats.journeys} ` +
        `matched=${stats.matchedTrips} unscheduled=${stats.unscheduled} ` +
        `stop_time_updates=${stats.stopTimeUpdates} vehicles=${stats.vehiclePositions} ` +
        `bytes=${buffer.length}`,
    );
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    console.error(`[siri-bridge] poll failed: ${state.lastError}`);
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
      });
    }
    // Realtime predicted arrivals at a stop, keyed by static trip_id, via
    // a direct per-stop StopMonitoring query (complete coverage). The API
    // overlays these onto its scheduled /stops/:id/upcoming rows.
    if (url.pathname === "/departures") {
      const stopCode = url.searchParams.get("stop_code");
      if (!stopCode) {
        return Response.json({ error: "stop_code required" }, { status: 400 });
      }
      try {
        const predictions = await stopPredictions(stopCode);
        return Response.json({ stop_code: stopCode, predictions });
      } catch (err) {
        return Response.json(
          {
            stop_code: stopCode,
            predictions: {},
            error: err instanceof Error ? err.message : String(err),
          },
          { status: 502 },
        );
      }
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(`[siri-bridge] serving /gtfsrt.pb on :${PORT}, polling every ${POLL_INTERVAL_MS}ms`);
