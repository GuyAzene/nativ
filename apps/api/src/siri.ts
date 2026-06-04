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
// the allowlisted host (guy-cloud) where MOT_SIRI_BASE_URL / MOT_SIRI_KEY are
// present in the environment. Anywhere else siriEnabled() is false and callers
// degrade to schedule-only. The feed's documented quirks (ghost trips,
// live-vs-scheduled, the LineRef==route_id join, origin-departure trip
// identity) are normalized here, in one place, exactly as the old bridge did.

const BASE_URL = process.env.MOT_SIRI_BASE_URL;
const KEY = process.env.MOT_SIRI_KEY;

const STOP_TTL_MS = 10_000;     // per-stop board cache
const SNAPSHOT_TTL_MS = 10_000; // full-system snapshot cache (shared by all lines)
// Per-request fetch timeouts. Must stay well under the client's 10s budget and
// the server idle timeout so a blocked SIRI call (e.g. from a non-allowlisted
// host) fails fast and degrades to schedule-only instead of hanging.
const STOP_FETCH_MS = 6_000;
const SNAPSHOT_FETCH_MS = 8_000;

export function siriEnabled(): boolean {
  return !!BASE_URL && !!KEY;
}

// ── Shared shapes (match what the route handlers consume) ──

// One predicted arrival at a stop, identified by its exact GTFS run via
// (lineRef == route_id) + (originDeparture == trip's first-stop departure).
export interface TripArrival {
  lineRef: string;
  originDeparture: string;
  eta: number;          // agency ExpectedArrivalTime, epoch sec
  live: boolean;        // true only when a tracked vehicle (GPS) backs it
  departed?: boolean;   // false = vehicle has not started its journey
  lat?: number;
  lon?: number;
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
          eta: Math.floor(ms / 1000),
          live: hasLocation,
          departed,
          lat: hasLocation ? num(loc.Latitude) : undefined,
          lon: hasLocation ? num(loc.Longitude) : undefined,
          recordedMs,
        });
      }
    }
  }
  return [...byTrip.values()]
    .map(({ recordedMs, ...a }) => a)
    .sort((a, b) => a.eta - b.eta);
}

// ── System snapshot -> per-line vehicles (line-detail map source) ──

interface SnapshotVehicle {
  lineRef?: string;
  vehicleRef?: string;
  lat?: number;
  lon?: number;
  bearing?: number;
  originDeparture?: string;
}

let snapAt = 0;
let snapVehicles: SnapshotVehicle[] = [];
let snapInflight: Promise<SnapshotVehicle[]> | null = null;

async function getSnapshotVehicles(): Promise<SnapshotVehicle[]> {
  if (Date.now() - snapAt < SNAPSHOT_TTL_MS) return snapVehicles;
  if (snapInflight) return snapInflight;
  snapInflight = (async () => {
    try {
      const v = await fetchSnapshotVehicles();
      snapVehicles = v;
      snapAt = Date.now();
      return v;
    } catch (err) {
      // Cache empty on failure so a blocked SIRI endpoint doesn't hang every
      // line-view request for the TTL window.
      console.error("[siri] snapshot fetch failed:", err instanceof Error ? err.message : err);
      snapVehicles = [];
      snapAt = Date.now();
      return [];
    } finally {
      snapInflight = null;
    }
  })();
  return snapInflight;
}

async function fetchSnapshotVehicles(): Promise<SnapshotVehicle[]> {
  const url =
    `${base()}/2.8/json?Key=${KEY}` +
    `&MonitoringRef=AllActiveTripsFilter&StopVisitDetailLevel=calls`;
  const res = await fetch(url, { signal: AbortSignal.timeout(SNAPSHOT_FETCH_MS) });
  if (!res.ok) {
    throw new Error(`SIRI snapshot: ${res.status} ${res.statusText}`);
  }
  const data: any = await res.json();
  const sd = data?.Siri?.ServiceDelivery;
  const out: SnapshotVehicle[] = [];
  for (const del of toArray<any>(sd?.StopMonitoringDelivery)) {
    for (const visit of toArray<any>(del?.MonitoredStopVisit)) {
      const j = visit?.MonitoredVehicleJourney;
      if (!j) continue;
      const oadt: string | undefined = j.OriginAimedDepartureTime;
      out.push({
        lineRef: j.LineRef,
        vehicleRef: j.VehicleRef,
        lat: num(j.VehicleLocation?.Latitude),
        lon: num(j.VehicleLocation?.Longitude),
        bearing: num(j.Bearing),
        originDeparture:
          oadt && oadt.length >= 16 ? oadt.slice(11, 16) : undefined,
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
  const all = await getSnapshotVehicles();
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
