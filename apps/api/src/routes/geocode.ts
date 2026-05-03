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
type MotisArea = {
  name?: string;
  adminLevel?: number;
  default?: boolean;
};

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
  areas?: MotisArea[];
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

// MOTIS returns areas in admin-level order: 2=country, 4=district,
// 5=sub-district, 6=region, 8=city. Just taking the first non-empty
// one yields "ישראל" for every Israeli result. Prefer the entry MOTIS
// flagged as `default` (its canonical place name), then the city level,
// then the most specific level we have.
function pickCity(areas: MotisArea[] | undefined): string | undefined {
  const named = areas?.filter((a) => a.name && a.name.trim().length > 0) ?? [];
  if (named.length === 0) return undefined;

  const def = named.find((a) => a.default);
  if (def?.name) return def.name.trim();

  const city = named.find((a) => a.adminLevel === 8);
  if (city?.name) return city.name.trim();

  // Most-specific (highest adminLevel) below country level.
  const sub = named
    .filter((a) => (a.adminLevel ?? 0) > 2)
    .sort((a, b) => (b.adminLevel ?? 0) - (a.adminLevel ?? 0))[0];
  return sub?.name?.trim();
}

function buildDescription(r: MotisRaw): string | undefined {
  const city = pickCity(r.areas);

  if (r.street && r.house_number) {
    const street = `${r.street} ${r.house_number}`.trim();
    return city ? `${street}, ${city}` : street;
  }
  if (r.street) {
    return city ? `${r.street}, ${city}` : r.street;
  }
  if (city) return city;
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
    id: r.id || `${r.lat},${r.lon}`,
    type: mapType(r.type),
    name,
    description: buildDescription(r),
    lat: r.lat,
    lon: r.lon,
    score: typeof r.score === "number" ? r.score : undefined,
  };
}

// Equirectangular distance in km — accurate enough at non-polar
// latitudes for re-ranking nearby vs distant matches.
function distanceKm(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
): number {
  const dLat = (b.lat - a.lat) * 111;
  const dLon = (b.lon - a.lon) * 111 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLon);
}

// Lower MOTIS score = better text match (negative log-likelihood-ish).
// Add a small distance penalty (km × weight) so a textually-okay match
// nearby beats a textually-strong match across the country, but a
// uniquely-named distant city still wins when the user actually typed
// its name.
const PROXIMITY_WEIGHT = 0.2;

function rankByProximity(
  results: GeocodeResult[],
  bias: { lat: number; lon: number },
): GeocodeResult[] {
  return [...results].sort((a, b) => {
    const sa = (a.score ?? 0) + distanceKm(bias, a) * PROXIMITY_WEIGHT;
    const sb = (b.score ?? 0) + distanceKm(bias, b) * PROXIMITY_WEIGHT;
    return sa - sb;
  });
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
  const normalized: GeocodeResult[] = [];
  for (const item of list) {
    const norm = normalize(item);
    if (norm) normalized.push(norm);
  }

  // Re-rank when we have a bias point. Done before slicing so a relevant
  // nearby match isn't lost when MOTIS pushed it past the cap.
  const ranked =
    lat != null && lon != null
      ? rankByProximity(normalized, { lat, lon })
      : normalized;

  const results = ranked.slice(0, limit);
  return c.json({ count: results.length, results });
});

export default app;
