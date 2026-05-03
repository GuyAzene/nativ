import { Hono } from "hono";
import { z } from "zod";
import { motisGeocode } from "../motis";

const app = new Hono();

const geocodeQuery = z.object({
  text: z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1).max(200)),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lon: z.coerce.number().min(-180).max(180).optional(),
  limit: z.coerce.number().int().min(1).max(20).default(10),
});

// MOTIS shape is fluid across versions; treat every field as optional.
type MotisRaw = {
  type?: string;
  id?: string;
  name?: string;
  lat?: number;
  lon?: number;
  level?: number;
  score?: number;
  street?: string;
  house_number?: string;
  zip?: string;
  region?: { name?: string };
  areas?: Array<{ name?: string }>;
};

type GeocodeResult = {
  id: string;
  type: "stop" | "address" | "place" | "region" | "unknown";
  name: string;
  description?: string;
  lat: number;
  lon: number;
  score?: number;
};

function mapType(t: string | undefined): GeocodeResult["type"] {
  switch (t?.toUpperCase()) {
    case "STOP":
      return "stop";
    case "ADDRESS":
      return "address";
    case "PLACE":
      return "place";
    case "REGION":
      return "region";
    default:
      return "unknown";
  }
}

function buildDescription(r: MotisRaw): string | undefined {
  if (r.street && r.house_number) {
    return `${r.street} ${r.house_number}`.trim();
  }
  if (r.street) return r.street;
  const area = r.areas?.find((a) => a.name && a.name.trim().length > 0)?.name;
  if (area) return area.trim();
  if (r.region?.name && r.region.name.trim().length > 0) {
    return r.region.name.trim();
  }
  return undefined;
}

function normalize(raw: unknown): GeocodeResult | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as MotisRaw;

  if (typeof r.lat !== "number" || typeof r.lon !== "number") return null;
  const name = r.name?.trim();
  if (!name) return null;

  return {
    id: r.id ?? `${r.lat},${r.lon}`,
    type: mapType(r.type),
    name,
    description: buildDescription(r),
    lat: r.lat,
    lon: r.lon,
    score: typeof r.score === "number" ? r.score : undefined,
  };
}

app.get("/", async (c) => {
  const parsed = geocodeQuery.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
  }
  const { text, lat, lon, limit } = parsed.data;

  let raw: unknown;
  try {
    raw = await motisGeocode({ text, lat, lon });
  } catch (err) {
    return c.json(
      {
        error: "geocode_failed",
        message: err instanceof Error ? err.message : "unknown",
      },
      502,
    );
  }

  const list = Array.isArray(raw) ? raw : [];
  const results: GeocodeResult[] = [];
  for (const item of list) {
    const norm = normalize(item);
    if (norm) results.push(norm);
    if (results.length >= limit) break;
  }

  return c.json({ count: results.length, results });
});

export default app;
