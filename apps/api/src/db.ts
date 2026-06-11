import { SQL } from 'bun';

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

// Prefer POSTGRES_PASSWORD (the Infisical secret name, the source of
// truth) and fall back to PGPASSWORD for compatibility. The API
// container is launched via `infisical run`, which injects
// POSTGRES_PASSWORD; the value no longer lives in any .env file.
const requiredAny = (...names: string[]) => {
  for (const name of names) {
    const value = process.env[name];
    if (value) return value;
  }
  throw new Error(`none of ${names.join(', ')} is set`);
};

export const sql = new SQL({
  hostname: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  database: required('PGDATABASE'),
  username: required('PGUSER'),
  password: requiredAny('POSTGRES_PASSWORD', 'PGPASSWORD'),

  // Bounded pool so a /plan burst (build_bundle_trip / recover_corridor_bundles fan-out) can't
  // open unbounded backends. Times are SECONDS; don't set idle/lifetime too low (Bun can cut
  // in-flight queries). max stays well under pg's max_connections.
  max: Number(process.env.PG_POOL_MAX ?? 12),
  idleTimeout: 30,
  maxLifetime: 1800,
  connectionTimeout: 10,

  // Per-connection runtime params. statement_timeout is the RESOURCE backstop: the in-handler
  // Promise.race only ABANDONS a slow query (plan-otp.ts) — the pg backend keeps scanning + holding
  // memory until cancelled server-side. idle_in_transaction guards a leaked open transaction.
  connection: {
    statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS ?? 15000),
    idle_in_transaction_session_timeout: 30000,
  },
});
