// Vehicle-position archive writer (Stage 2 foundation).
//
// Persists one row per live vehicle per snapshot poll into Postgres `veh_obs`
// (see infra/postgres/veh_obs.sql). This is the raw training data for the
// historical per-segment travel-time model that fixes the congestion-blind
// "frozen countdown" ETA. We store RAW lat/lon; snapping to shape segments
// happens in a nightly batch, not here (snapping ~7k vehicles every 30s would
// be far too heavy, and raw re-snaps fine offline).
//
// ENTIRELY BEST-EFFORT: every failure is swallowed and logged. Archiving must
// NEVER affect the live GTFS-RT feed or the departures board. Controlled by
// ARCHIVE_POSITIONS=true (off by default so the bridge runs identically where
// no archive DB is configured).

import { SQL } from "bun";
import type { SiriJourney } from "./siri.ts";

const ENABLED = process.env.ARCHIVE_POSITIONS === "true";

let sql: SQL | null = null;
let lastPartitionDay = ""; // YYYY-MM-DD we last ensured a partition for

function getSql(): SQL | null {
  if (!ENABLED) return null;
  if (sql) return sql;
  // Reuse the same discrete PG env the API uses (PGHOST/PGPORT/... +
  // POSTGRES_PASSWORD/PGPASSWORD). bun:sql takes an options object so a
  // base64 password with URL-breaking chars is safe.
  const host = process.env.PGHOST;
  const password =
    process.env.POSTGRES_PASSWORD ?? process.env.PGPASSWORD ?? undefined;
  if (!host) return null;
  sql = new SQL({
    hostname: host,
    port: Number(process.env.PGPORT ?? 5432),
    database: process.env.PGDATABASE ?? "nativ",
    username: process.env.PGUSER ?? "nativ",
    password,
    max: 2,
  });
  return sql;
}

// Make sure today's (and tomorrow's) partition exists before inserting, so a
// poll that straddles midnight never fails on a missing partition. Cheap: only
// runs the ensure function once per local day.
async function ensurePartition(db: SQL): Promise<void> {
  const day = new Date().toLocaleDateString("en-CA", {
    timeZone: "Asia/Jerusalem",
  }); // YYYY-MM-DD
  if (day === lastPartitionDay) return;
  await db`SELECT veh_obs_ensure_partition(${day}::date)`;
  await db`SELECT veh_obs_ensure_partition((${day}::date + 1))`;
  lastPartitionDay = day;
}

/**
 * Insert the live, on-route vehicles from one snapshot. Only journeys with a
 * GPS position and a real trip (datedRef != "0") are archived — unscheduled /
 * finished-trip phantoms carry no useful travel-time signal. Best-effort.
 */
export async function archivePositions(journeys: SiriJourney[]): Promise<void> {
  const db = getSql();
  if (!db) return;
  try {
    await ensurePartition(db);
    const rows = journeys
      .filter(
        (j) =>
          j.lat != null &&
          j.lon != null &&
          j.vehicleRef != null &&
          j.recordedAt != null &&
          j.datedRef !== "0",
      )
      .map((j) => ({
        ts: j.recordedAt!,
        vehicle_ref: j.vehicleRef!,
        line_ref: j.lineRef ?? null,
        dated_ref: j.datedRef ?? null,
        origin_dep: j.originDeparture ?? null, // trip identity (route_id, origin_dep)
        lat: j.lat!,
        lon: j.lon!,
        bearing: j.bearing ?? null,
        velocity_kmh: j.velocityKmh ?? null,
      }));
    if (rows.length === 0) return;
    // ON CONFLICT keeps the poll idempotent if the same (ts, vehicle) recurs.
    await db`
      INSERT INTO veh_obs ${db(rows)}
      ON CONFLICT (ts, vehicle_ref) DO NOTHING
    `;
  } catch (err) {
    console.error(
      `[archive] position write failed (non-fatal): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
