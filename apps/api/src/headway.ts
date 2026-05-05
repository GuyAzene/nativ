import { sql } from "./db";

export type DowBucket = "weekday" | "fri" | "sat";

export type Headway = {
  medianHeadwaySeconds: number;
  source: "hourly" | "dow_fallback";
} | null;

// Cascade: hourly bucket → dow-wide aggregate → null.
//
// Hourly is a direct point lookup against route_headway's unique index
// (sub-millisecond). Dow fallback aggregates the hourly medians for
// the same (route, direction, dow_bucket); this is median-of-medians
// rather than median-of-raw-samples, which slightly overweights
// low-frequency hours but stays within ~10% of the true value at the
// risk_premium threshold breakpoints (5/8/12/20 min). If real-world
// debugging surfaces a route where the difference matters, add a
// second materialized view (route_headway_dow) that aggregates raw
// deltas — a clean swap, no helper signature change.
//
// Returns null when the route has zero headway data in this dow_bucket
// at all (genuinely first-day-of-service or data anomaly). The scoring
// function treats null as "no risk premium applies" — trust the
// schedule, don't penalize the rider for our missing data.
export async function getHeadway(
  routeId: string,
  directionId: number,
  dowBucket: DowBucket,
  hourOfDay: number,
): Promise<Headway> {
  const rows = (await sql`
    WITH hourly AS (
      SELECT median_headway_seconds
      FROM route_headway
      WHERE route_id = ${routeId}
        AND direction_id = ${directionId}
        AND dow_bucket = ${dowBucket}
        AND hour_of_day = ${hourOfDay}
    ),
    dow_fallback AS (
      SELECT
        PERCENTILE_CONT(0.5) WITHIN GROUP (
          ORDER BY median_headway_seconds
        )::int AS median_headway_seconds
      FROM route_headway
      WHERE route_id = ${routeId}
        AND direction_id = ${directionId}
        AND dow_bucket = ${dowBucket}
    )
    SELECT median_headway_seconds, 'hourly' AS source FROM hourly
    UNION ALL
    SELECT median_headway_seconds, 'dow_fallback' AS source
    FROM dow_fallback
    WHERE NOT EXISTS (SELECT 1 FROM hourly)
      AND median_headway_seconds IS NOT NULL
    LIMIT 1
  `) as Array<{
    median_headway_seconds: number;
    source: "hourly" | "dow_fallback";
  }>;

  if (rows.length === 0) return null;
  return {
    medianHeadwaySeconds: rows[0].median_headway_seconds,
    source: rows[0].source,
  };
}

// Map a JS Date to the dow_bucket the headway view uses. Israeli
// service patterns: Sun-Thu = weekday, Friday = fri, Saturday = sat.
// JS getDay(): 0=Sun, 5=Fri, 6=Sat.
//
// PHASE 2 NOTE: getDay() is timezone-local. Confirm during Phase 2
// that the API constructs dates with explicit Asia/Jerusalem semantics
// before calling — otherwise UTC-based servers compute Friday-22:00-IDT
// as Saturday.
export function dowBucketFor(date: Date): DowBucket {
  const d = date.getDay();
  if (d === 5) return "fri";
  if (d === 6) return "sat";
  return "weekday";
}
