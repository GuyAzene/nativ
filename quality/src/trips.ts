// The list of test trips lives in quality/trips.json. This file just loads it.

import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Trip = {
  id: string;
  name: string;
  from: [number, number]; // [lat, lon]
  to: [number, number];
  time: string; // "HH:MM", Israel local time, on the date in trips.json
  date: string; // "YYYY-MM-DD"
};

export function loadTrips(): Trip[] {
  const file = JSON.parse(readFileSync(join(import.meta.dir, "..", "trips.json"), "utf8"));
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
