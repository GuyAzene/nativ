// Logging: one line per event, "logfmt" style, so it reads well in
// `docker logs` and is still easy to grep or parse:
//
//   2026-12-02T18:31:05.123Z info request method=POST path=/plan status=200 ms=812 cards=6
//   2026-12-02T18:31:05.120Z warn plan.step_failed req=k3f9 step=bundles error="timeout after 2500ms"
//
// Every HTTP request produces exactly one "request" line (see index.ts) with
// its timing and outcome. Anything that goes wrong inside a request is logged
// with the request id (req=...) so the two can be matched up.

import { config } from "./config";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
export type Fields = Record<string, unknown>;

function format(value: unknown): string {
  if (value instanceof Error) value = value.message;
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(1);
  if (typeof value !== "string") value = JSON.stringify(value);
  const s = String(value);
  return /^[\w.:/+@-]+$/.test(s) ? s : JSON.stringify(s);
}

function write(level: Level, event: string, fields: Fields = {}) {
  if (ORDER[level] < ORDER[config.logLevel]) return;
  let line = `${new Date().toISOString()} ${level} ${event}`;
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === "") continue;
    line += ` ${k}=${format(v)}`;
  }
  (level === "error" || level === "warn" ? console.error : console.log)(line);
}

export const log = {
  debug: (event: string, fields?: Fields) => write("debug", event, fields),
  info: (event: string, fields?: Fields) => write("info", event, fields),
  warn: (event: string, fields?: Fields) => write("warn", event, fields),
  error: (event: string, fields?: Fields) => write("error", event, fields),
};

export const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
