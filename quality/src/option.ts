// One way of making a trip ("an option"), in a shape that Moovit, Google and
// Nativ results can all be turned into, so they can be compared.

export type Mode = "bus" | "rail" | "lightrail" | "other";
export type App = "nativ" | "moovit" | "google";

export type Stop = { name: string; lat: number; lon: number };

// One vehicle you ride. `lines` lists every line that works for this ride
// ("47 / 48"). Trains are compared by mode only, so their lines stay empty.
export type Ride = {
  mode: Mode;
  lines: string[];
  // Only Nativ results have these details:
  minutes?: number;
  from?: Stop;
  to?: Stop;
  everyMinutes?: number; // how often the most frequent of these lines comes
};

export type Option = {
  app: App;
  leave: string; // "08:42", Israel time. (Moovit gives the time you board.)
  arrive: string; // "09:31"
  minutes: number; // door to door
  rides: Ride[];
  walkMinutes?: number; // Nativ only
};

export const transfers = (o: Option) => Math.max(0, o.rides.length - 1);

// "09:31" -> minutes since midnight, for comparing arrival times.
export const clock = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

// How an option reads in the report: "47/48 > 178".
export function describe(o: Option): string {
  return o.rides
    .map((r) => (r.mode === "rail" ? "train" : r.mode === "lightrail" ? "light rail" : r.lines.slice(0, 4).join("/") || r.mode))
    .join(" > ");
}

// ── Reading the lines captured from Moovit / Google ─────────────────────────
// Format (see quality/browser/*.js): "1 hr 21 min | 8:52 AM-10:11 AM | bus:33 > bus:416"

// Moovit draws trains and light rail with operator logos; the capture script
// records unknown logos as "logo#<fingerprint>". These are the ones identified.
const MOOVIT_LOGOS: Record<string, Mode> = {
  qotsz9: "lightrail", // Tel Aviv Red Line
  "1piuref": "lightrail", // Jerusalem light rail
  "1q3nas2": "lightrail", // Jerusalem light rail
};

export function parseCaptured(app: App, line: string): Option | null {
  const [dur, times, ridesText] = line.split(" | ");
  const [leave, arrive] = times.split("-").map(to24h);
  const rides: Ride[] = [];
  for (const part of ridesText.split(" > ")) {
    const [kind, linesText = ""] = part.split(/:(.*)/s);
    if (kind === "car") return null; // "drive, then ride" options aren't transit-only
    const mode: Mode =
      kind === "bus" || kind === "rail" || kind === "lightrail"
        ? kind
        : kind.startsWith("logo#")
          ? (MOOVIT_LOGOS[kind.slice(5)] ?? "other")
          : "other";
    rides.push({ mode, lines: mode === "bus" ? cleanLines(linesText) : [] });
  }
  return { app, leave, arrive, minutes: toMinutes(dur), rides };
}

function to24h(t: string): string {
  const m = t.trim().match(/(\d+):(\d\d)\s*([AP]M)/);
  if (!m) return "??:??";
  let h = Number(m[1]) % 12;
  if (m[3] === "PM") h += 12;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

function toMinutes(d: string): number {
  const h = Number(d.match(/(\d+) hr/)?.[1] ?? 0);
  const m = Number(d.match(/(\d+) min/)?.[1] ?? 0);
  return h * 60 + m;
}

// "21 ♿/8/2/..." -> ["21","8","2"];  "790 - בהז.." -> ["790"]
function cleanLines(text: string): string[] {
  return text
    .split("/")
    .map((s) => s.split(" - ")[0].replace(/[♿\s]|\.\.+/g, ""))
    .filter((s) => s && s !== "?");
}
