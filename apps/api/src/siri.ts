// On-demand MoT SIRI-SM client, called directly by the API (no separate
// bridge poller). Two access patterns, each with a short in-memory cache so
// we hit MoT only while a rider is actually looking, and concurrent viewers
// of the same stop/line share one fetch:
//
//   getStopArrivals(stopCode) -> live predicted arrivals at one stop, via a
//     per-stop StopMonitoring query (cheap, complete). Backs the departures
//     board's realtime overlay.
//   getLineVehicles(routeIds) -> live vehicle positions on one or more lines,
//     filtered out of the system snapshot (AllActiveTripsFilter). Backs the
//     line-detail map.
//
// The MoT endpoint is IP-locked and key-gated, so this only produces data on
// the allowlisted SIRI host where MOT_SIRI_BASE_URL / MOT_SIRI_KEY are
// present in the environment. Anywhere else siriEnabled() is false and callers
// degrade to schedule-only. The feed's documented quirks (ghost trips,
// live-vs-scheduled, the LineRef==route_id join, origin-departure trip
// identity) are normalized here, in one place, exactly as the old bridge did.

import { sql } from "./db";

const BASE_URL = process.env.MOT_SIRI_BASE_URL;
const KEY = process.env.MOT_SIRI_KEY;

const STOP_TTL_MS = 10_000;     // per-stop board cache
// Warm-snapshot freshness window. Kept above the background poll interval (15s)
// so a line view between polls is always served from the warm cache without a
// redundant on-demand fetch. In on-demand mode (no poller), this is just the
// snapshot cache TTL.
const SNAPSHOT_TTL_MS = 20_000;
// Per-request fetch timeouts. Must stay well under the client's 10s budget and
// the server idle timeout so a blocked SIRI call (e.g. from a non-allowlisted
// host) fails fast and degrades to schedule-only instead of hanging.
const STOP_FETCH_MS = 6_000;
const SNAPSHOT_FETCH_MS = 8_000;

export function siriEnabled(): boolean {
  return !!BASE_URL && !!KEY;
}

// ── Shared shapes (match what the route handlers consume) ──

// One predicted arrival at a stop. Joined to GTFS by the CANONICAL key when
// possible — tripId, reconstructed from SIRI FramedVehicleJourneyRef
// (DatedVehicleJourneyRef + DataFrameRef) as the MoT GTFS `trips.trip_id` is
// literally `<DatedVehicleJourneyRef>_<DDMMYY of DataFrameRef>` (ICD §4.4). The
// (lineRef == route_id, originDeparture "HH:MM") pair is the documented FALLBACK
// when the exact id can't be reconstructed.
export interface TripArrival {
  lineRef: string;
  originDeparture: string;
  tripId?: string;      // exact GTFS trip_id (canonical join); undefined => fallback
  eta: number;          // agency ExpectedArrivalTime, epoch sec
  live: boolean;        // true only when a tracked vehicle (GPS) backs it
  departed?: boolean;   // false = vehicle has not started its journey
  lat?: number;
  lon?: number;
  recordedMs: number;   // RecordedAtTime epoch ms — staleness of this fix (0 = unknown)
  distanceFromStop?: number; // MonitoredCall.DistanceFromStop: cumulative metres
                             // travelled from journey start (MoT redefinition of
                             // LinkDistance) — an exact along-shape position.
}

// MoT GTFS trip_id == `<DatedVehicleJourneyRef>_<DDMMYY>` where the date is the
// SIRI DataFrameRef (the authoritative service date, correct even for after-
// midnight service days). Returns undefined for ghosts / missing parts so the
// caller falls back to the (route_id, origin-departure) match.
function reconstructTripId(datedRef?: string, dataFrameRef?: string): string | undefined {
  if (!datedRef || datedRef === "0" || !dataFrameRef) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dataFrameRef);
  if (!m) return undefined;
  const [, yyyy, mm, dd] = m;
  return `${datedRef}_${dd}${mm}${yyyy.slice(2)}`;
}

export interface LineVehicle {
  vehicleRef: string;
  lat: number;
  lon: number;
  bearing?: number;
  originDeparture?: string;
}

// ── Helpers ──

function toArray<T>(v: T | T[] | undefined | null): T[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function num(v: unknown): number | undefined {
  if (v == null) return undefined;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function base(): string {
  return (BASE_URL ?? "").replace(/\/+$/, "");
}

// ── Per-stop StopMonitoring (departures board source) ──

const stopCache = new Map<string, { at: number; arrivals: TripArrival[] }>();
const stopInflight = new Map<string, Promise<TripArrival[]>>();

// Bounded eviction: STOP_TTL_MS is a READ-side freshness check only (getStopArrivals returns
// stale-but-present entries' arrivals on a hit but refetches once expired) — without a sweep,
// stopCache grows with cumulative unique stop_codes forever (the slow-accumulation leak behind the
// OOM). Drop expired entries on an interval; .unref so the timer never holds the process open.
setInterval(() => {
  const cutoff = Date.now() - STOP_TTL_MS;
  for (const [k, v] of stopCache) if (v.at < cutoff) stopCache.delete(k);
}, 60_000).unref?.();

/** Exposed for /debug/heap (DEBUG_HEAP-gated). */
export const stopCacheSize = (): number => stopCache.size;

export async function getStopArrivals(stopCode: string): Promise<TripArrival[]> {
  if (!siriEnabled()) return [];
  const cached = stopCache.get(stopCode);
  if (cached && Date.now() - cached.at < STOP_TTL_MS) return cached.arrivals;

  const existing = stopInflight.get(stopCode);
  if (existing) return existing;

  const p = (async () => {
    try {
      const arrivals = await fetchStopArrivals(stopCode);
      stopCache.set(stopCode, { at: Date.now(), arrivals });
      return arrivals;
    } catch (err) {
      // Cache an empty result on failure too, so a blocked/slow SIRI endpoint
      // doesn't make every request wait the full timeout for the TTL window.
      console.error(`[siri] stop ${stopCode} fetch failed:`, err instanceof Error ? err.message : err);
      stopCache.set(stopCode, { at: Date.now(), arrivals: [] });
      return [];
    } finally {
      stopInflight.delete(stopCode);
    }
  })();
  stopInflight.set(stopCode, p);
  return p;
}

async function fetchStopArrivals(stopCode: string): Promise<TripArrival[]> {
  const url =
    `${base()}/2.8/json?Key=${KEY}` +
    `&MonitoringRef=${encodeURIComponent(stopCode)}&PreviewInterval=PT60M`;
  const res = await fetch(url, { signal: AbortSignal.timeout(STOP_FETCH_MS) });
  if (!res.ok) {
    throw new Error(`SIRI stop ${stopCode}: ${res.status} ${res.statusText}`);
  }
  const data: any = await res.json();
  const sd = data?.Siri?.ServiceDelivery;

  // Dedupe by exact trip identity (lineRef|originDeparture): the feed can
  // return the same run as a fresh GPS row plus a stale schedule copy. Prefer
  // the live one, then the freshest RecordedAtTime.
  const byTrip = new Map<string, TripArrival & { recordedMs: number }>();
  for (const del of toArray<any>(sd?.StopMonitoringDelivery)) {
    for (const visit of toArray<any>(del?.MonitoredStopVisit)) {
      const j = visit?.MonitoredVehicleJourney;
      if (!j) continue;
      const fvjr = j.FramedVehicleJourneyRef ?? {};

      // Reject finished-trip "ghosts" (DatedVehicleJourneyRef "0"): frozen GPS
      // + stale ETA + retained old origin time, would show as a live arrival
      // that never comes. Verified ~32min median age vs ~37s for real trips.
      if (fvjr.DatedVehicleJourneyRef === "0") continue;

      const loc = j.VehicleLocation;
      const hasLocation =
        loc != null && num(loc.Latitude) != null && num(loc.Longitude) != null;

      // MonitoredCall.AimedArrivalTime present == vehicle has NOT started the
      // journey (MoT ICD p.14). We still show GPS-backed not-departed buses;
      // the honesty lives in the ETA formula (rt_board_eta), not in hiding.
      const departed = j.MonitoredCall?.AimedArrivalTime == null;

      const etaIso: string | undefined = j.MonitoredCall?.ExpectedArrivalTime;
      if (!etaIso) continue;
      const ms = Date.parse(etaIso);
      if (!Number.isFinite(ms)) continue;

      const oadt: string | undefined = j.OriginAimedDepartureTime;
      const originDeparture =
        oadt && oadt.length >= 16 ? oadt.slice(11, 16) : undefined;
      const lineRef: string | undefined = j.LineRef;
      if (!lineRef || !originDeparture) continue;

      const tripId = reconstructTripId(fvjr.DatedVehicleJourneyRef, fvjr.DataFrameRef);
      const distanceFromStop = num(j.MonitoredCall?.DistanceFromStop);
      const recordedMs = visit.RecordedAtTime
        ? Date.parse(visit.RecordedAtTime)
        : 0;
      const key = `${lineRef}|${originDeparture}`;
      const existing = byTrip.get(key);
      const better =
        !existing ||
        (hasLocation && !existing.live) ||
        (hasLocation === existing.live && recordedMs > existing.recordedMs);
      if (better) {
        byTrip.set(key, {
          lineRef,
          originDeparture,
          tripId,
          eta: Math.floor(ms / 1000),
          live: hasLocation,
          departed,
          lat: hasLocation ? num(loc.Latitude) : undefined,
          lon: hasLocation ? num(loc.Longitude) : undefined,
          recordedMs,
          distanceFromStop: distanceFromStop ?? undefined,
        });
      }
    }
  }
  return [...byTrip.values()].sort((a, b) => a.eta - b.eta);
}

// ── System snapshot -> per-line vehicles (line-detail map source) ──
//
// One full-system snapshot serves every line view AND feeds the historic
// archive. A single background poller (startSiriPoller) keeps it warm, so a
// line view is served instantly from memory and is never staler than the poll
// interval. Without the poller (local dev), getLineVehicles fetches on demand
// with the same cache/failure semantics. This is the consolidation that
// retired the separate SIRI->GTFS-RT bridge: the API owns SIRI end to end —
// serve, snap-to-ETA (Postgres rt_board_eta), and archive.

interface SnapshotJourney {
  recordedAt?: string;
  lineRef?: string;
  datedRef?: string;          // FramedVehicleJourneyRef ("0" => unscheduled/ghost)
  originDeparture?: string;
  vehicleRef?: string;
  lat?: number;
  lon?: number;
  bearing?: number;
  velocityKmh?: number;
}

let snapAt = 0;
let snapJourneys: SnapshotJourney[] = [];
let snapInflight: Promise<SnapshotJourney[]> | null = null;

// Fetch (or coalesce onto an in-flight fetch), update the warm cache, and
// archive — failures cache empty so a blocked endpoint can't hang callers.
async function refreshSnapshot(): Promise<SnapshotJourney[]> {
  if (snapInflight) return snapInflight;
  snapInflight = (async () => {
    try {
      const j = await fetchSnapshotJourneys();
      snapJourneys = j;
      snapAt = Date.now();
      void archivePositions(j); // best-effort, never blocks serving
      return j;
    } catch (err) {
      console.error("[siri] snapshot fetch failed:", err instanceof Error ? err.message : err);
      snapJourneys = [];
      snapAt = Date.now();
      return [];
    } finally {
      snapInflight = null;
    }
  })();
  return snapInflight;
}

async function getSnapshotJourneys(): Promise<SnapshotJourney[]> {
  if (Date.now() - snapAt < SNAPSHOT_TTL_MS) return snapJourneys; // warm
  return refreshSnapshot();
}

async function fetchSnapshotJourneys(): Promise<SnapshotJourney[]> {
  const url =
    `${base()}/2.8/json?Key=${KEY}` +
    `&MonitoringRef=AllActiveTripsFilter&StopVisitDetailLevel=calls`;
  const res = await fetch(url, { signal: AbortSignal.timeout(SNAPSHOT_FETCH_MS) });
  if (!res.ok) {
    throw new Error(`SIRI snapshot: ${res.status} ${res.statusText}`);
  }
  const data: any = await res.json();
  const sd = data?.Siri?.ServiceDelivery;
  const out: SnapshotJourney[] = [];
  for (const del of toArray<any>(sd?.StopMonitoringDelivery)) {
    for (const visit of toArray<any>(del?.MonitoredStopVisit)) {
      const j = visit?.MonitoredVehicleJourney;
      if (!j) continue;
      const fvjr = j.FramedVehicleJourneyRef ?? {};
      const oadt: string | undefined = j.OriginAimedDepartureTime;
      out.push({
        recordedAt: visit.RecordedAtTime,
        lineRef: j.LineRef,
        datedRef: fvjr.DatedVehicleJourneyRef,
        originDeparture:
          oadt && oadt.length >= 16 ? oadt.slice(11, 16) : undefined,
        vehicleRef: j.VehicleRef,
        lat: num(j.VehicleLocation?.Latitude),
        lon: num(j.VehicleLocation?.Longitude),
        bearing: num(j.Bearing),
        velocityKmh: num(j.Velocity),
      });
    }
  }
  return out;
}

export async function getLineVehicles(
  routeIds: string[],
): Promise<{ vehicles: LineVehicle[]; ageSeconds: number | null }> {
  if (!siriEnabled()) return { vehicles: [], ageSeconds: null };
  const wanted = new Set(routeIds);
  const all = await getSnapshotJourneys();
  const vehicles: LineVehicle[] = [];
  for (const v of all) {
    if (!v.lineRef || !wanted.has(v.lineRef)) continue;
    if (v.lat == null || v.lon == null || !v.vehicleRef) continue; // live = has GPS
    vehicles.push({
      vehicleRef: v.vehicleRef,
      lat: v.lat,
      lon: v.lon,
      bearing: v.bearing,
      originDeparture: v.originDeparture,
    });
  }
  const ageSeconds = snapAt ? Math.round((Date.now() - snapAt) / 1000) : null;
  return { vehicles, ageSeconds };
}

// ── Background poller: keep the snapshot warm + archive every cycle ──
// Enabled only where SIRI is reachable AND SIRI_POLL_INTERVAL_MS > 0 (prod).
// Off => getLineVehicles fetches on demand instead. The MoT snapshot
// regenerates ~30s, so a 15s poll always holds the freshest available data and
// hands it to a line view with zero fetch latency.
let pollTimer: ReturnType<typeof setInterval> | null = null;

export function startSiriPoller(): void {
  if (pollTimer) return;
  const interval = Number(process.env.SIRI_POLL_INTERVAL_MS ?? 0);
  if (!siriEnabled() || !Number.isFinite(interval) || interval <= 0) {
    console.log("[siri] background poller disabled (on-demand mode)");
    return;
  }
  console.log(`[siri] background snapshot poller every ${interval}ms (archive=${process.env.ARCHIVE_POSITIONS === "true"})`);
  void refreshSnapshot(); // prime immediately
  pollTimer = setInterval(() => void refreshSnapshot(), interval);
}

// ── Position archive (historic ETA model) ──
// One row per live, real-trip vehicle per snapshot into veh_obs. Raw lat/lon;
// snapping to shape segments happens in the nightly seg_runtime rollup. Feeds
// the per-segment travel-time model behind rt_board_eta so position-based ETAs
// improve with observed history. ENTIRELY best-effort; gated by
// ARCHIVE_POSITIONS=true. Uses the API's existing Postgres client.
const ARCHIVE = process.env.ARCHIVE_POSITIONS === "true";
let lastPartitionDay = "";

async function ensurePartition(): Promise<void> {
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
  if (day === lastPartitionDay) return;
  // yesterday/today/tomorrow: a clock-skewed RecordedAtTime near a day boundary
  // still lands in an existing partition.
  await sql`SELECT veh_obs_ensure_partition((${day}::date - 1))`;
  await sql`SELECT veh_obs_ensure_partition(${day}::date)`;
  await sql`SELECT veh_obs_ensure_partition((${day}::date + 1))`;
  lastPartitionDay = day;
}

async function archivePositions(journeys: SnapshotJourney[]): Promise<void> {
  if (!ARCHIVE) return;
  try {
    await ensurePartition();
    // MoT vehicles occasionally report a stale (frozen GPS) or future (clock-skew)
    // RecordedAtTime. Such a row falls outside the partition window, and since the
    // archive is ONE batched INSERT, a single bad ts fails the whole batch (and
    // floods the log). Drop ts outside a sane window around now — those clocks are
    // junk for the per-segment model anyway.
    const nowMs = Date.now();
    const minTsMs = nowMs - 26 * 3600_000; // 26h back (covers yesterday's partition)
    const maxTsMs = nowMs + 12 * 3600_000; // 12h ahead (skew tolerance)
    const rows = journeys
      .filter(
        (j) =>
          j.lat != null &&
          j.lon != null &&
          j.vehicleRef != null &&
          j.recordedAt != null &&
          j.datedRef !== "0",
      )
      .filter((j) => {
        const t = Date.parse(j.recordedAt!);
        return Number.isFinite(t) && t >= minTsMs && t <= maxTsMs;
      })
      .map((j) => ({
        ts: j.recordedAt!,
        vehicle_ref: j.vehicleRef!,
        line_ref: j.lineRef ?? null,
        dated_ref: j.datedRef ?? null,
        origin_dep: j.originDeparture ?? null,
        lat: j.lat!,
        lon: j.lon!,
        bearing: j.bearing ?? null,
        velocity_kmh: j.velocityKmh ?? null,
      }));
    if (rows.length === 0) return;
    await sql`
      INSERT INTO veh_obs ${sql(rows)}
      ON CONFLICT (ts, vehicle_ref) DO NOTHING
    `;
  } catch (err) {
    console.error("[siri] archive write failed (non-fatal):", err instanceof Error ? err.message : err);
  }
}
