// The Postgres client (bun:sql). Queries are tagged templates, so every value
// is sent as a parameter: sql`SELECT * FROM stops WHERE stop_id = ${id}`.
// For an IN list pass an array through sql(): sql`... IN ${sql(ids)}`.

import { SQL } from "bun";
import { config } from "./config";

export const sql = new SQL({
  hostname: config.pg.host,
  port: config.pg.port,
  database: config.pg.database,
  username: config.pg.user,
  password: config.pg.password,
  // A bounded pool, so a burst of /plan requests can't open unbounded
  // connections. Times are in seconds.
  max: config.pg.poolMax,
  idleTimeout: 30,
  maxLifetime: 1800,
  connectionTimeout: 10,
  connection: {
    // Server-side backstop: a query the API stopped waiting for is cancelled
    // by Postgres instead of running on.
    statement_timeout: config.pg.statementTimeoutMs,
    idle_in_transaction_session_timeout: 30_000,
  },
});
