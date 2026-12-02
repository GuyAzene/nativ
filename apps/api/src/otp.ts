// OpenTripPlanner client: asks OTP's GTFS GraphQL API for itineraries.
//
// OTP prefixes every id with the feed it came from:
//   "IL:14319"  national MoT feed   -> "14319"      (our ids as-is)
//   "TLV:5"     Tel Aviv weekend    -> "tlv:5"      (how load-feed.sh stores them)
// toOurId() does that mapping. Stop ids from the Tel Aviv feed still need
// one more step (stop_aliases, done in plan/itinerary.ts) because most of
// those stops are national stops under another id.

import { config } from "./config";

const GRAPHQL_URL = `${config.otpUrl}/otp/routers/default/index/graphql`;
const TIMEOUT_MS = 30_000;
// How many itineraries to ask for. More gives the curation more to choose
// from; OTP's own filters usually return fewer.
const NUM_ITINERARIES = 24;

export type OtpLeg = {
  mode: string;
  startTime: number; // epoch ms
  endTime: number;
  duration: number; // seconds
  distance?: number; // metres
  route?: { gtfsId?: string; shortName?: string; longName?: string } | null;
  trip?: { gtfsId?: string; tripHeadsign?: string } | null;
  from: { name?: string; lat: number; lon: number; stop?: { gtfsId?: string } | null };
  to: { name?: string; lat: number; lon: number; stop?: { gtfsId?: string } | null };
  legGeometry?: { points?: string } | null; // encoded polyline of the leg's path
};

export type OtpItinerary = {
  duration: number; // seconds
  startTime: number; // epoch ms
  endTime: number;
  numberOfTransfers: number;
  legs: OtpLeg[];
};

export type OtpQuery = {
  from: { lat: number; lon: number };
  to: { lat: number; lon: number };
  time: Date;
  arriveBy?: boolean;
};

// OTP down, slow or answering with an error. The API answers 502 for it.
export class OtpError extends Error {
  override name = "OtpError";
}

export function toOurId(gtfsId: string | null | undefined): string | undefined {
  if (!gtfsId) return undefined;
  const i = gtfsId.indexOf(":");
  if (i < 0) return gtfsId;
  const feed = gtfsId.slice(0, i);
  const id = gtfsId.slice(i + 1);
  return feed === "TLV" ? `tlv:${id}` : id;
}

// OTP's `plan` takes the feed's local wall clock (Asia/Jerusalem).
function jerusalemDateTime(d: Date): { date: string; time: string } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jerusalem",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    }).formatToParts(d).map((x) => [x.type, x.value]),
  ) as Record<string, string>;
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === "24" ? "00" : p.hour}:${p.minute}:${p.second}` };
}

export async function otpPlan(q: OtpQuery): Promise<OtpItinerary[]> {
  const { date, time } = jerusalemDateTime(q.time);
  const query = `{
    plan(
      from: { lat: ${q.from.lat}, lon: ${q.from.lon} }
      to: { lat: ${q.to.lat}, lon: ${q.to.lon} }
      date: "${date}"
      time: "${time}"
      numItineraries: ${NUM_ITINERARIES}
      transportModes: [{ mode: WALK }, { mode: TRANSIT }]
      arriveBy: ${q.arriveBy ? "true" : "false"}
    ) {
      itineraries {
        duration startTime endTime numberOfTransfers
        legs {
          mode startTime endTime duration distance
          route { gtfsId shortName longName }
          trip { gtfsId tripHeadsign }
          from { name lat lon stop { gtfsId } }
          to { name lat lon stop { gtfsId } }
          legGeometry { points }
        }
      }
    }
  }`;
  let res: Response;
  try {
    res = await fetch(GRAPHQL_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new OtpError(`OTP unreachable at ${config.otpUrl}: ${err instanceof Error ? err.message : err}`);
  }
  if (!res.ok) throw new OtpError(`OTP answered HTTP ${res.status}`);
  const json = (await res.json()) as {
    data?: { plan?: { itineraries?: OtpItinerary[] } };
    errors?: Array<{ message?: string }>;
  };
  if (json.errors?.length) {
    throw new OtpError(`OTP GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
  }
  return json.data?.plan?.itineraries ?? [];
}
