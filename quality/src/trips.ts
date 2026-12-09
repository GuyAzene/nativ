// The test trips live in quality/trips/<date>.json, one file per test date.
// This file loads one: the newest, or the one QUALITY_DATE names
// (QUALITY_DATE=2026-12-09 bun quality/src/report.ts baseline).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Trip = {
  id: string;
  name: string;
  focus?: string; // what the trip is there to test: "train", "light rail TLV", ...
  from: [number, number]; // [lat, lon]
  to: [number, number];
  time: string; // "HH:MM", Israel local time, on the date in the file
  date: string; // "YYYY-MM-DD"
};

const dir = join(import.meta.dir, "..", "trips");

export function testDate(): string {
  if (process.env.QUALITY_DATE) return process.env.QUALITY_DATE;
  const dates = readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f)).sort();
  return dates[dates.length - 1].slice(0, 10);
}

export function loadTrips(date = testDate()): Trip[] {
  const file = JSON.parse(readFileSync(join(dir, `${date}.json`), "utf8"));
  return file.trips.map((t: Omit<Trip, "date">) => ({ ...t, date: file.date }));
}

// The trip's departure moment as epoch milliseconds.
export function departureMs(trip: Trip): number {
  // Try both possible Israel offsets (+2 winter, +3 summer) and keep the one
  // that really is HH:MM in Jerusalem.
  for (const offset of ["+02:00", "+03:00"]) {
    const ms = Date.parse(`${trip.date}T${trip.time}:00${offset}`);
    const shown = new Date(ms).toLocaleTimeString("en-GB", {
      timeZone: "Asia/Jerusalem",
      hour: "2-digit",
      minute: "2-digit",
    });
    if (shown === trip.time) return ms;
  }
  throw new Error(`could not place ${trip.date} ${trip.time} in Israel time`);
}
