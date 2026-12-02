// Every setting the API reads from the environment, in one place.
// Secrets (the Postgres password, the SIRI key) come from the secret manager in
// production and from a local .env in development; see docs/SECRETS.md.

const env = process.env;

function required(...names: string[]): string {
  for (const name of names) {
    const value = env[name];
    if (value) return value;
  }
  throw new Error(`missing setting: set ${names.join(" or ")}`);
}

const int = (name: string, fallback: number) => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`setting ${name} must be a number, got "${raw}"`);
  return n;
};

export const config = {
  port: int("PORT", 3000),

  // Postgres. Discrete settings, never a DATABASE_URL: generated passwords
  // contain characters that break URL parsing.
  pg: {
    host: env.PGHOST ?? "localhost",
    port: int("PGPORT", 5432),
    database: required("PGDATABASE"),
    user: required("PGUSER"),
    // POSTGRES_PASSWORD is the secret manager's name for it; PGPASSWORD works too.
    password: required("POSTGRES_PASSWORD", "PGPASSWORD"),
    poolMax: int("PG_POOL_MAX", 12),
    statementTimeoutMs: int("PG_STATEMENT_TIMEOUT_MS", 15_000),
  },

  otpUrl: env.OTP2_URL ?? "http://localhost:8082",

  // Realtime (MoT SIRI). Without a base URL and key the API serves schedules only.
  siri: {
    baseUrl: env.MOT_SIRI_BASE_URL,
    key: env.MOT_SIRI_KEY,
    // Background refresh of the whole-country vehicle snapshot; 0 = fetch on demand.
    pollIntervalMs: int("SIRI_POLL_INTERVAL_MS", 0),
    // Save every polled vehicle position to veh_obs (feeds the ETA model).
    archivePositions: env.ARCHIVE_POSITIONS === "true",
    // A live departure older than this is treated as schedule-only.
    staleMs: int("SIRI_STALE_MS", 120_000),
    debug: env.SIRI_DEBUG === "1",
  },

  // Paths reachable through the public tunnel (everything else answers 403 there).
  publicRoutes: (env.PUBLIC_ROUTE_ALLOWLIST ?? "/health,/stops,/plan,/lines")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean),
  publicApiUrl: env.PUBLIC_API_URL ?? "https://api.nativ-app.com",
  debugHeap: env.DEBUG_HEAP === "1",
  logLevel: (env.LOG_LEVEL ?? "info") as "debug" | "info" | "warn" | "error",
};
