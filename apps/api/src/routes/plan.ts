import { Hono } from "hono";
import { z } from "zod";
import { motisPlan } from "../motis";
import { extractStopId } from "../motis-helpers";
import { coordSchema } from "../schemas";

const app = new Hono();

const planRequest = z.object({
  from: coordSchema,
  to: coordSchema,
  time: z.string().datetime().optional(),
  arriveBy: z.boolean().default(false),
});

type MotisItinerary = {
  duration: number;
  startTime: string;
  endTime: string;
  transfers: number;
  legs: MotisLeg[];
};

type MotisLeg = {
  mode: string;
  from: { name: string; lat: number; lon: number; stopId?: string };
  to: { name: string; lat: number; lon: number; stopId?: string };
  startTime: string;
  endTime: string;
  duration: number;
  distance?: number;
  routeShortName?: string;
  routeLongName?: string;
  headsign?: string;
};

app.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = planRequest.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
  }
  const { from, to, time, arriveBy } = parsed.data;

  let result: { itineraries?: MotisItinerary[] };
  try {
    result = (await motisPlan({
      fromLat: from.lat,
      fromLon: from.lon,
      toLat: to.lat,
      toLon: to.lon,
      time: time ?? new Date().toISOString(),
      arriveBy,
    })) as { itineraries?: MotisItinerary[] };
  } catch (err) {
    return c.json(
      {
        error: "routing_failed",
        message: err instanceof Error ? err.message : "unknown",
      },
      502,
    );
  }

  const itineraries = (result.itineraries ?? []).map((it) => ({
    duration_seconds: it.duration,
    start_time: it.startTime,
    end_time: it.endTime,
    transfers: it.transfers,
    legs: it.legs.map((leg) => ({
      mode: leg.mode,
      from: {
        name: leg.from.name,
        lat: leg.from.lat,
        lon: leg.from.lon,
        stop_id: leg.from.stopId ? extractStopId(leg.from.stopId) : undefined,
      },
      to: {
        name: leg.to.name,
        lat: leg.to.lat,
        lon: leg.to.lon,
        stop_id: leg.to.stopId ? extractStopId(leg.to.stopId) : undefined,
      },
      start_time: leg.startTime,
      end_time: leg.endTime,
      duration_seconds: leg.duration,
      distance_m: leg.distance,
      route_short_name: leg.routeShortName,
      route_long_name: leg.routeLongName,
      headsign: leg.headsign,
    })),
  }));

  return c.json({
    realtime: false,
    count: itineraries.length,
    itineraries,
  });
});

export default app;
