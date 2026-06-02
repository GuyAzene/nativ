// Fetch + parse the MoT SIRI-SM snapshot into a normalized list of
// vehicle journeys. Uses the system-wide AllActiveTripsFilter snapshot
// (JSON, calls detail), which the Data Center regenerates every ~30s and
// which carries, per vehicle: its position and predicted arrival times
// to every stop it has not yet visited (OnwardCalls).
//
// SIRI-Lite is HTTP GET; the request is <base>/2.8/json?Key=...&params.
// The endpoint is IP-locked by MoT, so this only works from an
// allowlisted host.

export interface SiriCall {
  /** Stop order on the trip; SIRI says first stop is Order 1. Maps to GTFS stop_sequence. */
  order: number;
  /** ISO8601 with offset, e.g. 2026-05-31T14:53:00+03:00 */
  expectedArrival?: string;
  /** National stop_code (not our stop_id). */
  stopPointRef?: string;
}

export interface SiriJourney {
  recordedAt?: string;
  lineRef?: string;
  /** FramedVehicleJourneyRef.DatedVehicleJourneyRef ("0" => unscheduled). */
  datedRef?: string;
  /** FramedVehicleJourneyRef.DataFrameRef, e.g. "2026-05-31". */
  dataFrameRef?: string;
  /**
   * OriginAimedDepartureTime as "HH:MM" (Asia/Jerusalem). With lineRef
   * (== route_id) this is the durable trip identity: (route_id,
   * origin-departure) is unique per route per day, stable across feed
   * publications (unlike datedRef / trip_id). Archived into veh_obs so the
   * nightly seg_runtime rollup can resolve each track to its exact shape.
   */
  originDeparture?: string;
  operatorRef?: string;
  vehicleRef?: string;
  lat?: number;
  lon?: number;
  bearing?: number;
  /** km/h per the MoT feed. */
  velocityKmh?: number;
  calls: SiriCall[];
}

export interface SiriSnapshot {
  responseTimestamp?: string;
  journeys: SiriJourney[];
}

function toArray<T>(v: T | T[] | undefined | null): T[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function num(v: unknown): number | undefined {
  if (v == null) return undefined;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

const SNAPSHOT_QUERY =
  "MonitoringRef=AllActiveTripsFilter&StopVisitDetailLevel=calls";

export function snapshotUrl(baseUrl: string, key: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/2.8/json?Key=${key}&${SNAPSHOT_QUERY}`;
}

export async function fetchSnapshot(
  baseUrl: string,
  key: string,
  timeoutMs = 45000,
): Promise<SiriSnapshot> {
  const res = await fetch(snapshotUrl(baseUrl, key), {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`SIRI request failed: ${res.status} ${res.statusText}`);
  }
  return parseSnapshot(await res.json());
}

// ── Per-stop StopMonitoring (the departures board source) ────────────
// The system snapshot (AllActiveTripsFilter) only carries a vehicle's
// onward calls, so it misses arrivals whose StopPointRef we can't match
// to a stop_code. A direct per-stop StopMonitoring query returns the
// COMPLETE set of predicted arrivals at one stop, exactly like the
// official apps. Used for GET /departures.
export interface StopDeparture {
  datedRef?: string;
  dataFrameRef?: string;
  /** Predicted arrival at this stop, ISO 8601 with offset. */
  etaIso?: string;
  /**
   * True only when a real tracked vehicle backs this visit. The MoT feed
   * does NOT populate the SIRI `Monitored` flag, and it emits an
   * ExpectedArrivalTime for schedule-only rows too (just a copy of the
   * timetable), so "has an ETA" is NOT "is live". The actual discriminator,
   * verified field-by-field against the reference board (busnearby's
   * מקדים/live vs מתוכנן/scheduled): a live visit carries a
   * `VehicleLocation` (and a non-zero `DistanceFromStop`); a schedule-only
   * visit has neither. Only live visits should render green/realtime.
   *
   * NOTE (verified against the live feed): position-less visits always have
   * ExpectedArrivalTime == AimedArrivalTime, i.e. they carry zero delay
   * information. So there is no realtime signal to recover from a non-GPS
   * row; greenifying only GPS-backed rows loses nothing.
   */
  live: boolean;
  /**
   * When SIRI recorded this visit (ISO 8601). The feed can return the SAME
   * trip as multiple visits (a fresh GPS row plus a stale schedule copy
   * with an old RecordedAtTime), so the consumer must dedupe by trip and
   * keep the freshest entry rather than letting array order decide.
   */
  recordedAt?: string;
  /**
   * PublishedLineName — the human line number ("66", "90", ...). Display
   * only; the join is on lineRef + originDeparture below.
   */
  line?: string;
  /**
   * SIRI LineRef. Verified == GTFS route_id (2510 -> line 61, 2533 -> 66).
   * Stable across feed publications, unlike trip_id.
   */
  lineRef?: string;
  /**
   * OriginAimedDepartureTime as "HH:MM" (Asia/Jerusalem). Verified to equal
   * the GTFS trip's first-stop departure_time to the minute. Together with
   * lineRef this is the durable trip identity: (route_id, origin-departure)
   * is unique per route per day. SIRI's DatedVehicleJourneyRef is NOT
   * reliably the GTFS trip_id (line 66's dvjr `499336` exists in no feed
   * version), which is why we join on this instead.
   */
  originDeparture?: string;
  /**
   * False when the vehicle has NOT started its journey (MonitoredCall.
   * AimedArrivalTime present, per ICD p.14) — i.e. sitting at/near origin.
   * Drives the max(now, scheduled-origin) anchor in the ETA computation.
   */
  departed?: boolean;
  /** Vehicle GPS latitude (when live). Used by the API's position-based ETA. */
  lat?: number;
  /** Vehicle GPS longitude (when live). */
  lon?: number;
}

export async function fetchStopDepartures(
  baseUrl: string,
  key: string,
  stopCode: string,
  timeoutMs = 15000,
): Promise<StopDeparture[]> {
  // PreviewInterval=PT60M to cover the same 60-minute board window.
  const url =
    `${baseUrl.replace(/\/+$/, "")}/2.8/json?Key=${key}` +
    `&MonitoringRef=${encodeURIComponent(stopCode)}&PreviewInterval=PT60M`;
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`SIRI stop ${stopCode}: ${res.status} ${res.statusText}`);
  }
  const data: any = await res.json();
  const sd = data?.Siri?.ServiceDelivery;
  const out: StopDeparture[] = [];
  for (const del of toArray<any>(sd?.StopMonitoringDelivery)) {
    for (const visit of toArray<any>(del?.MonitoredStopVisit)) {
      const j = visit?.MonitoredVehicleJourney;
      if (!j) continue;
      const fvjr = j.FramedVehicleJourneyRef ?? {};

      // Reject finished-trip "ghosts". The MoT ICD defines
      // DatedVehicleJourneyRef = "0" as no scheduled-trip association. The
      // data center emits such an entry for a vehicle's COMPLETED trip, with
      // the GPS frozen where the run ended and the OLD origin departure time
      // retained — so it would otherwise match a real scheduled departure and
      // show as a live arrival that never comes (the "ghost" busnearby et al.
      // don't display). The same physical vehicle reappears on its CURRENT
      // trip with a real trip id and a fresh RecordedAtTime. Verified on the
      // full live feed: trip="0" entries had a median record age of ~32 min
      // (86% stale) vs ~37 s for real-trip entries. Drop them at the source.
      if (fvjr.DatedVehicleJourneyRef === "0") continue;

      const loc = j.VehicleLocation;
      const hasLocation =
        loc != null && num(loc.Latitude) != null && num(loc.Longitude) != null;

      // "Has the vehicle started its journey?" Per the MoT ICD (p.14),
      // MonitoredCall.AimedArrivalTime "will pass only when the Vehicle has
      // NOT started the journey." So its PRESENCE means not-yet-departed.
      // We do NOT hide these — a not-departed bus with a real GPS fix is
      // still a live vehicle the rider should see; we instead compute its
      // ETA honestly (see rt_board_eta): an undeparted bus's arrival is
      // anchored to max(now, scheduled origin departure) + travel time from
      // its position, so it neither freezes at "now" nor lies early.
      const departed = j.MonitoredCall?.AimedArrivalTime == null;

      // OriginAimedDepartureTime -> "HH:MM" in Asia/Jerusalem. The MoT feed
      // emits ISO with a +03:00/+02:00 offset, so the HH:MM in the string is
      // already local wall time; slice it directly (offset-safe vs Date()).
      const oadt: string | undefined = j.OriginAimedDepartureTime;
      const originDeparture =
        oadt && oadt.length >= 16 ? oadt.slice(11, 16) : undefined;
      out.push({
        datedRef: fvjr.DatedVehicleJourneyRef,
        dataFrameRef: fvjr.DataFrameRef,
        etaIso: j.MonitoredCall?.ExpectedArrivalTime,
        // Live whenever we have a GPS fix (departed or sitting at origin).
        // The not-departed honesty lives in the ETA formula, not in hiding.
        live: hasLocation,
        departed,
        recordedAt: visit.RecordedAtTime,
        line: j.PublishedLineName,
        lineRef: j.LineRef,
        originDeparture,
        lat: hasLocation ? num(loc.Latitude) : undefined,
        lon: hasLocation ? num(loc.Longitude) : undefined,
      });
    }
  }
  return out;
}

// Exported for offline testing against a captured payload.
export function parseSnapshot(data: any): SiriSnapshot {
  const sd = data?.Siri?.ServiceDelivery;
  const journeys: SiriJourney[] = [];
  for (const del of toArray<any>(sd?.StopMonitoringDelivery)) {
    for (const visit of toArray<any>(del?.MonitoredStopVisit)) {
      const j = visit?.MonitoredVehicleJourney;
      if (!j) continue;
      const fvjr = j.FramedVehicleJourneyRef ?? {};
      const calls: SiriCall[] = [];
      const pushCall = (c: any) => {
        const order = num(c?.Order);
        if (order == null) return;
        calls.push({
          order,
          expectedArrival: c?.ExpectedArrivalTime,
          stopPointRef: c?.StopPointRef,
        });
      };
      // MonitoredCall is the stop the vehicle is at / just passed; it
      // usually has no prediction in snapshot mode. OnwardCalls carry
      // the predictions for every stop ahead.
      pushCall(j.MonitoredCall);
      for (const oc of toArray<any>(j.OnwardCalls?.OnwardCall)) pushCall(oc);

      // OriginAimedDepartureTime -> "HH:MM" local (offset-safe slice, as in
      // fetchStopDepartures): the ISO carries a +03:00/+02:00 offset so the
      // HH:MM in the string is already Jerusalem wall time.
      const oadt: string | undefined = j.OriginAimedDepartureTime;
      const originDeparture =
        oadt && oadt.length >= 16 ? oadt.slice(11, 16) : undefined;

      journeys.push({
        recordedAt: visit.RecordedAtTime,
        lineRef: j.LineRef,
        datedRef: fvjr.DatedVehicleJourneyRef,
        dataFrameRef: fvjr.DataFrameRef,
        originDeparture,
        operatorRef: j.OperatorRef,
        vehicleRef: j.VehicleRef,
        lat: num(j.VehicleLocation?.Latitude),
        lon: num(j.VehicleLocation?.Longitude),
        bearing: num(j.Bearing),
        velocityKmh: num(j.Velocity),
        calls,
      });
    }
  }
  return { responseTimestamp: sd?.ResponseTimestamp, journeys };
}
