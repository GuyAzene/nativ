// Israel-time helpers. GTFS times are seconds after the service day's local
// midnight (and may pass 24:00), so the pipeline converts the query time into
// that frame once (context.ts) and works in it.

import type { DayType } from "./types";

const parts = (d: Date, opts: Intl.DateTimeFormatOptions) =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Jerusalem", hour12: false, ...opts })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>;

// "2026-12-03": the Israel calendar date at this moment.
export function israelDate(d: Date): string {
  const p = parts(d, { year: "numeric", month: "2-digit", day: "2-digit" });
  return `${p.year}-${p.month}-${p.day}`;
}

// Seconds since Israel midnight of the same day.
export function israelSecondsOfDay(d: Date): number {
  const p = parts(d, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return (Number(p.hour) % 24) * 3600 + Number(p.minute) * 60 + Number(p.second);
}

export function israelHour(d: Date): number {
  return Number(parts(d, { hour: "2-digit" }).hour) % 24;
}

// Headway bucket used by route_headway / line_reliability.
export function dayTypeOf(d: Date): DayType {
  const wd = parts(d, { weekday: "short" }).weekday;
  return wd === "Fri" ? "fri" : wd === "Sat" ? "sat" : "weekday";
}

// Seconds after service midnight -> ISO time.
export const serviceSecToIso = (serviceMidnightMs: number, sec: number) =>
  new Date(serviceMidnightMs + sec * 1000).toISOString();
