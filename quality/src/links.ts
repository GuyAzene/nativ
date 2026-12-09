// Prints the Moovit and Google Maps links for every test trip, so the same
// trip + time can be opened in a browser and read off the page.
//
//   bun quality/src/links.ts            all trips
//   bun quality/src/links.ts rg-holon   one trip

import { loadTrips, departureMs } from "./trips";

if (import.meta.main) {
  const only = process.argv[2];
  for (const trip of loadTrips().filter((t) => !only || t.id === only)) {
    console.log(trip.id);
    console.log("  moovit " + moovitLink(trip.from, trip.to, departureMs(trip)));
    console.log("  google " + googleLink(trip.from, trip.to, departureMs(trip)));
  }
}

// Moovit's web trip planner. Note it takes TO before FROM in the path.
export function moovitLink(from: number[], to: number[], ms: number): string {
  const [fLat, fLon] = from;
  const [tLat, tLon] = to;
  return (
    `https://moovitapp.com/tripplan/israel-1/poi/${tLat}%2C${tLon}/${fLat}%2C${fLon}/en` +
    `?customerId=4908&ref=16&fll=${fLat}_${fLon}&tll=${tLat}_${tLon}` +
    `&metroSeoName=Israel&timeType=depart&time=${ms}`
  );
}

// Google Maps transit directions, "depart at" a fixed time.
// Google's !8j value is the LOCAL wall-clock time written as if it were UTC.
export function googleLink(from: number[], to: number[], ms: number): string {
  const localAsUtcSec = Math.round(ms / 1000) + israelOffsetSec(ms);
  return (
    `https://www.google.com/maps/dir/${from.join(",")}/${to.join(",")}` +
    `/data=!4m6!4m5!2m3!6e0!7e2!8j${localAsUtcSec}!3e3?hl=en`
  );
}

function israelOffsetSec(ms: number): number {
  const local = new Date(new Date(ms).toLocaleString("en-US", { timeZone: "Asia/Jerusalem" }));
  const utc = new Date(new Date(ms).toLocaleString("en-US", { timeZone: "UTC" }));
  return Math.round((local.getTime() - utc.getTime()) / 1000);
}
