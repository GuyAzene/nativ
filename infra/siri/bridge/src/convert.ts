// Convert normalized SIRI journeys into a GTFS-Realtime FeedMessage that
// MOTIS can poll. This is where the static<->realtime merge happens.
//
// The merge key (validated 61/61 against the live feed): a SIRI journey's
// FramedVehicleJourneyRef maps to our static GTFS trip_id as
//   trip_id = `${DatedVehicleJourneyRef}_${DD}${MM}${YY}`
// where DD/MM/YY come from DataFrameRef ("YYYY-MM-DD"). MOTIS then
// replaces that trip's scheduled stop times with the predicted ones
// (TripUpdate), so realtime overrides the schedule per physical run.
//
// DatedVehicleJourneyRef === "0" means an unscheduled vehicle (no trip to
// override) -> emitted as a position-only entity.

import GtfsRt from "gtfs-realtime-bindings";
import type { SiriJourney } from "./siri.ts";

const { transit_realtime: rt } = GtfsRt;

export interface ConvertStats {
  journeys: number;
  matchedTrips: number;
  unscheduled: number;
  stopTimeUpdates: number;
  vehiclePositions: number;
  entities: number;
}

/** SIRI (DatedVehicleJourneyRef, DataFrameRef) -> static GTFS trip_id. */
export function reconstructTripId(
  datedRef: string | undefined,
  dataFrameRef: string | undefined,
): string | null {
  if (!datedRef || datedRef === "0" || !dataFrameRef) return null;
  const m = /^(\d{2})(\d{2})-(\d{2})-(\d{2})$/.exec(dataFrameRef);
  if (!m) return null;
  const [, , yy, mm, dd] = m; // m[1]=century, yy=year, mm=month, dd=day
  return `${datedRef}_${dd}${mm}${yy}`;
}

/** "YYYY-MM-DD" -> "YYYYMMDD" (GTFS-RT trip.start_date). */
function gtfsStartDate(dataFrameRef: string | undefined): string | undefined {
  if (!dataFrameRef) return undefined;
  return dataFrameRef.replace(/-/g, "");
}

function epochSec(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

const SCHEDULED = rt.TripDescriptor.ScheduleRelationship.SCHEDULED;

// Index for the realtime departures board: stop_code -> (trip_id ->
// predicted arrival epoch seconds). Built from the same journeys, so a
// per-stop lookup is O(1) at request time. Keyed by StopPointRef (the
// national stop_code) and the reconstructed static trip_id, which is
// exactly what the API's /stops/:id/upcoming rows carry.
export function buildStopIndex(
  journeys: SiriJourney[],
): Map<string, Map<string, number>> {
  const index = new Map<string, Map<string, number>>();
  for (const j of journeys) {
    const tripId = reconstructTripId(j.datedRef, j.dataFrameRef);
    if (!tripId) continue;
    for (const c of j.calls) {
      if (!c.stopPointRef || !c.expectedArrival) continue;
      const eta = epochSec(c.expectedArrival);
      if (eta == null) continue;
      let byTrip = index.get(c.stopPointRef);
      if (!byTrip) {
        byTrip = new Map();
        index.set(c.stopPointRef, byTrip);
      }
      byTrip.set(tripId, eta);
    }
  }
  return index;
}

export function buildFeed(
  journeys: SiriJourney[],
  nowSec: number,
): { buffer: Uint8Array; stats: ConvertStats } {
  const entity: any[] = [];
  const stats: ConvertStats = {
    journeys: journeys.length,
    matchedTrips: 0,
    unscheduled: 0,
    stopTimeUpdates: 0,
    vehiclePositions: 0,
    entities: 0,
  };

  let seq = 0;
  for (const j of journeys) {
    const tripId = reconstructTripId(j.datedRef, j.dataFrameRef);
    const startDate = gtfsStartDate(j.dataFrameRef);
    const ts = epochSec(j.recordedAt) ?? nowSec;
    const tripDesc = tripId
      ? { tripId, startDate, scheduleRelationship: SCHEDULED }
      : undefined;

    // VehiclePosition for anything with a location (scheduled or not).
    if (j.lat != null && j.lon != null) {
      entity.push({
        id: `vp_${j.vehicleRef ?? tripId ?? seq++}`,
        vehicle: {
          trip: tripDesc,
          vehicle: j.vehicleRef ? { id: j.vehicleRef } : undefined,
          position: {
            latitude: j.lat,
            longitude: j.lon,
            bearing: j.bearing,
            speed: j.velocityKmh != null ? j.velocityKmh / 3.6 : undefined,
          },
          timestamp: ts,
        },
      });
      stats.vehiclePositions++;
    }

    if (!tripId) {
      stats.unscheduled++;
      continue;
    }
    stats.matchedTrips++;

    // TripUpdate: one StopTimeUpdate per predicted call, keyed by
    // stop_sequence (SIRI Order). GTFS-RT requires stop_sequence to match
    // the static trip's stop_times.stop_sequence.
    const stopTimeUpdate = j.calls
      .filter((c) => Number.isFinite(c.order) && c.expectedArrival)
      .map((c) => ({
        stopSequence: c.order,
        arrival: { time: epochSec(c.expectedArrival) },
        scheduleRelationship:
          rt.TripUpdate.StopTimeUpdate.ScheduleRelationship.SCHEDULED,
      }));

    if (stopTimeUpdate.length === 0) continue;
    stats.stopTimeUpdates += stopTimeUpdate.length;

    entity.push({
      id: `tu_${tripId}`,
      tripUpdate: {
        trip: tripDesc,
        vehicle: j.vehicleRef ? { id: j.vehicleRef } : undefined,
        stopTimeUpdate,
        timestamp: ts,
      },
    });
  }

  stats.entities = entity.length;

  const message = rt.FeedMessage.fromObject({
    header: {
      gtfsRealtimeVersion: "2.0",
      incrementality: rt.FeedHeader.Incrementality.FULL_DATASET,
      timestamp: nowSec,
    },
    entity,
  });
  const buffer = rt.FeedMessage.encode(message).finish();
  return { buffer, stats };
}
