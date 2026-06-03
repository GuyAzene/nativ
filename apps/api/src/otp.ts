// OpenTripPlanner 2 client — the v2/OTP routing backend, evaluated next to
// MOTIS. Queries OTP2's GTFS GraphQL API (POST .../index/graphql) and returns
// itineraries in a normalized shape the /plan/otp2 route maps into the same
// EnrichedItinerary the MOTIS pipeline uses.
//
// Differences from MOTIS worth noting:
//   * times are epoch-millis (MOTIS gives ISO strings) — converted by caller;
//   * route.gtfsId / stop.gtfsId / trip.gtfsId carry "FEED:id" — we built the
//     graph with feedId "IL", so the GTFS id is the part after the colon and
//     equals our national route_id / stop_id / trip_id directly (cleaner than
//     MOTIS, where route_id is derived from a prefixed trip_id);
//   * OTP2 ranks + filters internally (generalized cost + itineraryFilters),
//     so this path skips the MOTIS-side score/tier/buffer/dominance passes.

const otpUrl = process.env.OTP2_URL ?? "http://localhost:8082";
const OTP_GRAPHQL = `${otpUrl}/otp/routers/default/index/graphql`;
const OTP_TIMEOUT_MS = 30_000;
const OTP_NUM_ITINERARIES = 24;

export type OtpPlanRequest = {
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  time: string; // ISO 8601 UTC
  arriveBy?: boolean;
};

export type OtpStop = { gtfsId?: string } | null;
export type OtpLeg = {
  mode: string;
  startTime: number; // epoch ms
  endTime: number;
  duration: number; // seconds
  distance?: number;
  route?: { gtfsId?: string; shortName?: string; longName?: string } | null;
  trip?: { gtfsId?: string; tripHeadsign?: string } | null;
  from: { name?: string; lat: number; lon: number; stop?: OtpStop };
  to: { name?: string; lat: number; lon: number; stop?: OtpStop };
  // Encoded polyline (precision 5) of the leg's true path: GTFS shape for
  // transit, OSM street route for walk. Drawn on the client map.
  legGeometry?: { points?: string; length?: number } | null;
};
export type OtpItinerary = {
  duration: number; // seconds
  startTime: number; // epoch ms
  endTime: number;
  numberOfTransfers: number;
  legs: OtpLeg[];
};

// ISO UTC -> Asia/Jerusalem (date "YYYY-MM-DD", time "HH:MM:SS"), which is what
// OTP2's GTFS GraphQL `plan(date:, time:)` expects (feed-local wall clock).
function toJerusalemDateTime(iso: string): { date: string; time: string } {
  const d = new Date(iso);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jerusalem",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
  };
}

// "IL:14319" -> "14319". OTP prefixes every entity id with the feedId.
export function stripFeedId(gtfsId: string | undefined | null): string | undefined {
  if (!gtfsId) return undefined;
  const i = gtfsId.indexOf(":");
  return i >= 0 ? gtfsId.slice(i + 1) : gtfsId;
}

export async function otpPlan(req: OtpPlanRequest): Promise<OtpItinerary[]> {
  const { date, time } = toJerusalemDateTime(req.time);
  const query = `{
    plan(
      from: { lat: ${req.fromLat}, lon: ${req.fromLon} }
      to: { lat: ${req.toLat}, lon: ${req.toLon} }
      date: "${date}"
      time: "${time}"
      numItineraries: ${OTP_NUM_ITINERARIES}
      transportModes: [{ mode: WALK }, { mode: TRANSIT }]
      arriveBy: ${req.arriveBy ? "true" : "false"}
    ) {
      itineraries {
        duration startTime endTime numberOfTransfers
        legs {
          mode startTime endTime duration distance
          route { gtfsId shortName longName }
          trip { gtfsId tripHeadsign }
          from { name lat lon stop { gtfsId } }
          to { name lat lon stop { gtfsId } }
          legGeometry { points length }
        }
      }
    }
  }`;

  const res = await fetch(OTP_GRAPHQL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(OTP_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`OTP plan failed: ${res.status} ${res.statusText}`);
  }
  const json = (await res.json()) as {
    data?: { plan?: { itineraries?: OtpItinerary[] } };
    errors?: unknown;
  };
  if (json.errors) {
    throw new Error(`OTP GraphQL errors: ${JSON.stringify(json.errors)}`);
  }
  return json.data?.plan?.itineraries ?? [];
}
