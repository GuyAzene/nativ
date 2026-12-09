// Reads what Moovit and Google showed (captures/<date>.jsonl, from
// browser/moovit.js and browser/google.js) into cards with every detail the
// apps gave: when to leave, each walk (minutes, metres, to which stop), each
// ride (mode, every line offered with where it heads, the stop and its ID
// where you board and get off, minutes, stops, the next departures, fare),
// and turns each card into an Option for scoring (score.ts).
//
//   bun quality/src/refs.ts     writes reports/<date>.references.md: every
//                               card both apps showed, with all of it
//
// Older captures (2026-12-09) are one line of text per card; option.ts reads
// those (parseCaptured).

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadTrips } from "./trips";
import type { App, Mode, Option } from "./option";

export type Walk = { kind: "walk"; minutes?: number; meters?: number; to?: string; toCode?: string };
export type Ride = {
  kind: "ride";
  mode: Mode;
  lines: { name: string; headsign?: string }[]; // every line the app offers for this ride
  trainNumber?: string; // a train's run number, when shown
  from?: string;
  fromCode?: string; // the stop code in MoT's feed (the apps' "ID")
  to?: string;
  toCode?: string;
  depart?: string; // "10:30"
  arrive?: string;
  minutes?: number;
  stops?: number;
  next?: string[]; // the next departures the app lists ("10:30, 10:39, 10:50")
  fare?: string;
  notes?: string[]; // "Detour", "Alerts on lines", "Usually has available seats"
};
export type RefCard = {
  app: App;
  kind: "transit" | "walk" | "bike" | "other";
  leave?: string; // when you leave the start point
  board?: string; // when the first vehicle leaves
  arrive: string;
  minutes: number;
  fare?: string;
  walkMinutes?: number;
  operators?: string[];
  steps: (Walk | Ride)[];
};

// ── small readers ──────────────────────────────────────────────────────────

const TIME = /(\d{1,2}):(\d\d)\s*([AP]M)/;
export function to24h(t: string | undefined): string | undefined {
  const m = t?.match(TIME);
  if (!m) return undefined;
  let h = Number(m[1]) % 12;
  if (m[3] === "PM") h += 12;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}
const isTime = (t: string) => /^\d{1,2}:\d\d\s*[AP]M/.test(t);
export function toMinutes(d: string | undefined): number {
  const h = Number(d?.match(/(\d+) hr/)?.[1] ?? 0);
  const m = Number(d?.match(/(\d+) min/)?.[1] ?? 0);
  return h * 60 + m;
}
const isDuration = (t: string) => /^(\d+ hr)?\s*(\d+ min)?$/.test(t) && /\d/.test(t);
const meters = (t: string | undefined) => {
  const m = t?.match(/([\d.,]+)\s*(k?m)\b/);
  return m ? Math.round(Number(m[1].replace(",", "")) * (m[2] === "km" ? 1000 : 1)) : undefined;
};
// Right-to-left marks around Hebrew text in Google's page, and the icon
// glyphs it draws with a private-use font (the arrow, the warning sign).
const clean = (t: string) => t.replace(/[\u200e\u200f\u202a-\u202e\ue000-\uf8ff]/g, "").trim();

// ── Moovit ─────────────────────────────────────────────────────────────────

// Moovit draws trains, light rail and cable cars with an operator logo; the
// capture names each logo by a fingerprint. These are the ones identified
// (by the trips they appear on and the lines they carry).
export const MOOVIT_LOGOS: Record<string, Mode> = {
  axgqkm: "rail", // Israel Railways
  qotsz9: "lightrail", // Tel Aviv Red Line
  "1piuref": "lightrail", // Jerusalem light rail
  "1q3nas2": "lightrail", // Jerusalem light rail
  l53eiw: "lightrail", // Jerusalem light rail (towards הטורים)
  xl1vh6: "lightrail", // Tel Aviv light rail, the Kiryat Arye to Elifelet runs
  "9jcndj": "lightrail", // Haifa cable car (Rachbalit)
  xjle5l: "lightrail", // Haifa Carmelit
  "8mgwq6": "bus", // the Fast Lane Park and Ride shuttles (801, 802, 803)
  pwd152: "bus", // share taxi (sherut), line "16-שירות"
};
// Moovit also draws stops and stations with logos (lmck8w, nmhswm: bus stop;
// g684w: train station; fnosbj, 10i1nmp: light rail station; 187oti: cable
// car station; 1t610bj: bus terminal). They sit on the walk and ride steps,
// never on a line, so only the line logos above are read. (The Carmelit's
// logo is on both.)

// "801 - הנתיב המהיר קריה ת\"א", "400 - הנגשה בהזמנה מראש ♿", "21 ♿": the
// line is the number before the dash; the rest is Moovit's description, and
// ♿ marks an accessible bus.
const lineName = (name: string) => name.split(" - ")[0].replace(/♿/g, "").trim();

function moovitMode(icon: string): Mode {
  if (icon.startsWith("logo#")) return MOOVIT_LOGOS[icon.slice(5)] ?? "other";
  if (/light|tram|metro|subway|carmelit|cable|funicular|gondola/i.test(icon)) return "lightrail";
  if (/rail|train/i.test(icon)) return "rail";
  if (/bus|shuttle|taxi|sherut/i.test(icon)) return "bus";
  return "other";
}

export function moovitCard(c: any): RefCard {
  const lines = (c.text as string).split("\n");
  const card: RefCard = {
    app: "moovit",
    kind: "transit",
    arrive: to24h(c.text.match(/Arrive at ([\d:]+ [AP]M)/)?.[1]) ?? "??:??",
    minutes: toMinutes(lines[0]),
    fare: c.text.match(/₪[\d.]+/)?.[0],
    board: to24h(c.text.match(/Leaves at ([\d:]+ [AP]M)/)?.[1]),
    leave: to24h(c.header?.match(/([\d:]+ [AP]M)\s*-/)?.[1]),
    steps: [],
  };
  if (c.legs.some((l: any) => /bicycle|bike|scooter/i.test(l.icon))) card.kind = "bike";
  // Listed under "Combined Transit & ... Bike Routes" (captures made
  // after 2026-12-09 keep the heading): a shared bike's icon isn't a route
  // type, so the legs alone miss it.
  if (/bike/i.test(c.section ?? "")) card.kind = "bike";

  let ride: Ride | null = null;
  let lastStop: { name?: string; code?: string } = {};
  for (const s of c.steps ?? []) {
    const [what, ...rest] = (s.text as string).split("\n").map((x) => x.trim());
    const code = s.text.match(/\bID (\d+)/)?.[1];
    if (what === "Start from") {
      card.leave = to24h(s.text.match(/Leave at ([\d:]+ [AP]M)/)?.[1]) ?? card.leave;
    } else if (what === "Walk to") {
      const dist = s.text.match(/([\d.,]+ k?m)\s*•\s*([^\n]+)/);
      card.steps.push({ kind: "walk", to: rest[0], toCode: code, meters: meters(dist?.[1]), minutes: toMinutes(dist?.[2]) });
      lastStop = { name: rest[0], code };
    } else if (what === "Wait for") {
      const times = [...s.text.matchAll(/(\d{1,2}:\d\d [AP]M)/g)].map((m: RegExpMatchArray) => to24h(m[1])!);
      ride = {
        kind: "ride",
        mode: moovitMode(s.lines[0]?.icon ?? ""),
        // A share taxi's line has no number of its own in the capture; its
        // name ("16-שירות") is the step's first line, before the headsign.
        lines: s.lines.map((l: any) => ({
          name: moovitMode(l.icon) === "bus" ? lineName(l.line || (rest[0] !== l.headsign ? rest[0] : "")) : l.line,
          headsign: l.headsign || undefined,
        })),
        from: lastStop.name,
        fromCode: lastStop.code,
        depart: times[0],
        next: times,
        notes: rest.filter((x) => /Detour|Alert|effect|seats|crowd/i.test(x)),
      };
      card.steps.push(ride);
    } else if (what === "Ride to" && ride) {
      const stopName = rest.find((x) => !x.startsWith("₪"));
      const count = s.text.match(/(\d+) stops?\s*•\s*([^\n]+)/);
      Object.assign(ride, {
        to: stopName,
        toCode: code,
        stops: count ? Number(count[1]) : undefined,
        minutes: toMinutes(count?.[2]),
        fare: rest.find((x) => x.startsWith("₪")),
      });
      lastStop = { name: stopName, code };
      ride = null;
    } else if (/^(Bike|Ride a|Scoot)/.test(what)) {
      card.kind = "bike";
      if (rest[0] && !/\d/.test(rest[0])) lastStop = { name: rest[0] };
    } else if (/^(Drive|Take a taxi)/.test(what)) {
      card.kind = "other";
    }
  }
  // A card that starts at a stop has no walk to it; the card names the stop.
  const first = card.steps.find((x): x is Ride => x.kind === "ride");
  if (first && !first.from) first.from = c.text.match(/Leaves at [\d:]+ [AP]M from ([^\n]+)/)?.[1];
  // A card that never opened: its rides from the listed legs.
  if (!c.steps) {
    for (const l of c.legs) {
      if (/walk/.test(l.icon)) card.steps.push({ kind: "walk", minutes: Number(l.text) || undefined });
      else card.steps.push({ kind: "ride", mode: moovitMode(l.icon), lines: l.text.split("/").map((x: string) => ({ name: x.trim() })).filter((x: any) => x.name && x.name !== "...") });
    }
  }
  // The train's run number shows on the listed card ("733").
  const listedRides = c.legs.filter((l: any) => !/walk|bicycle|bike|scooter|car/.test(l.icon));
  card.steps.filter((s): s is Ride => s.kind === "ride").forEach((r, i) => {
    if (r.mode === "rail" && /^\d+$/.test(listedRides[i]?.text ?? "")) r.trainNumber = listedRides[i].text;
  });
  if (card.kind === "transit" && !card.steps.some((s) => s.kind === "ride")) card.kind = "walk";
  card.walkMinutes = card.steps.reduce((sum, s) => sum + (s.kind === "walk" ? (s.minutes ?? 0) : 0), 0);
  return card;
}

// ── Google ─────────────────────────────────────────────────────────────────

const GOOGLE_MODES: Record<string, Mode> = {
  Bus: "bus",
  "Share taxi": "bus",
  Trolleybus: "bus",
  Train: "rail",
  "Heavy rail": "rail",
  "Commuter train": "rail",
  "Light rail": "lightrail",
  Tram: "lightrail",
  Subway: "lightrail",
  Metro: "lightrail",
  Funicular: "lightrail",
  "Cable car": "lightrail",
  Gondola: "lightrail",
  "Gondola lift": "lightrail",
  "Aerial tramway": "lightrail",
};
// A vehicle icon ("[Bus]"); not "[Walk]" or "[Warning]".
const modeIcon = (t: string) => {
  const m = t.match(/^\[(.+)\]$/);
  return m && GOOGLE_MODES[m[1]] ? m[1] : null;
};

export function googleCard(c: any): RefCard {
  const L: string[] = c.listed;
  const dash = L.indexOf("—");
  const card: RefCard = {
    app: "google",
    kind: "transit",
    leave: to24h(L[dash - 1]),
    arrive: to24h(L[dash + 1]) ?? "??:??",
    minutes: toMinutes(L.slice(0, dash).find(isDuration)),
    fare: L.find((t) => /₪/.test(t)),
    steps: [],
  };
  const walking = L.indexOf("[Walking]");
  if (walking >= 0) card.walkMinutes = toMinutes(L.slice(walking + 1).find(isDuration));

  const D: string[] = (c.details ?? []).map(clean);
  for (let i = 0; i < D.length; i++) {
    const icon = modeIcon(D[i]);
    if (D[i] === "[Walk]") {
      const about = D.indexOf("About", i);
      const next = D.findIndex((t, j) => j > i && (modeIcon(t) || t === "[Walk]"));
      if (about > i && (next < 0 || about < next)) {
        card.steps.push({ kind: "walk", minutes: toMinutes(D[about + 1]), meters: D[about + 2] === "," ? meters(D[about + 3]) : undefined });
      }
      continue;
    }
    if (!icon) continue;
    const ride: Ride = { kind: "ride", mode: GOOGLE_MODES[icon] ?? "other", lines: [{ name: D[i + 1] }] };
    let j = i + 2;
    if (ride.mode === "rail" && /^\d+$/.test(D[j] ?? "")) ride.trainNumber = D[j++];
    while (j < D.length && D[j] === "") j++;
    if (D[j] && !isDuration(D[j]) && !modeIcon(D[j])) ride.lines[0].headsign = D[j];
    // The block ends where the next stop starts: its time ("10:30 AM").
    const end = D.findIndex((t, k) => k > i + 1 && (modeIcon(t) || t === "[Walk]" || t === "Tickets and information" || isTime(t)));
    const block = D.slice(i, end < 0 ? D.length : end);
    ride.minutes = toMinutes(block.find(isDuration));
    const stops = block.findIndex((t) => /^stops?\)$/.test(t));
    if (stops > 0) ride.stops = Number(block[stops - 1]);
    if (block.includes("(non-stop)")) ride.stops = 1; // Google counts the stop you get off at
    const id = block.indexOf("Stop ID:");
    if (id >= 0) ride.fromCode = block[id + 1];
    const notes = block.flatMap((t, n) => (t === "[Warning]" ? [block.slice(n + 1).find((x) => x) ?? ""] : []));
    if (notes.length) ride.notes = notes;
    // Before the icon: [depart time] [stop] [arrive time]?
    let k = i - 1;
    if (isTime(D[k] ?? "")) ride.arrive = to24h(D[k--]);
    ride.from = D[k];
    if (isTime(D[k - 1] ?? "")) ride.depart = to24h(D[k - 1]);
    // After the block: [time] [the stop you get off at]
    const after = block.length + i;
    const t = D.findIndex((x, n) => n >= after && isTime(x));
    if (t >= 0) {
      ride.to = D[t + 1];
      ride.arrive ??= to24h(D[t]);
    }
    card.steps.push(ride);
  }
  // A card that never opened: its rides from the listed chips.
  if (!c.details) {
    for (let i = 0; i < L.length; i++) {
      const icon = modeIcon(L[i]);
      if (icon && GOOGLE_MODES[icon]) card.steps.push({ kind: "ride", mode: GOOGLE_MODES[icon], lines: [{ name: L[i + 1] }] });
    }
  }
  // Operators: after "Tickets and information" at the end, or, on routes
  // Google sells tickets for, between "More info on" and the first time.
  const info = D.indexOf("Tickets and information");
  if (info >= 0) card.operators = D.slice(info + 1).filter((t) => t && t !== "-" && !/^[\d-]+$/.test(t));
  const more = D.indexOf("More info on");
  if (more >= 0) card.operators = D.slice(more + 1, D.findIndex(isTime)).filter(Boolean);
  if (!card.steps.some((s) => s.kind === "ride")) card.kind = "walk";
  // Google lists the walking total on the first card only; add up the walks.
  if (c.details) card.walkMinutes = card.steps.reduce((sum, s) => sum + (s.kind === "walk" ? (s.minutes ?? 0) : 0), 0);
  return card;
}

// ── loading ────────────────────────────────────────────────────────────────

export type TripRefs = { moovit: RefCard[]; google: RefCard[] };

export function readRefCards(file: string): Map<string, TripRefs> {
  const out = new Map<string, TripRefs>();
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const { trip, app, cards } = JSON.parse(line);
    const entry = out.get(trip) ?? { moovit: [], google: [] };
    if (app === "moovit") entry.moovit = cards.map(moovitCard);
    if (app === "google") entry.google = cards.map(googleCard);
    out.set(trip, entry);
  }
  return out;
}

// A card as the scoring sees it. Walking-only and bike cards are left out,
// as Nativ only plans transit. Trains and light rail match by mode, so only
// bus rides keep their lines.
export function toOption(card: RefCard): Option | null {
  if (card.kind !== "transit") return null;
  const rides = card.steps
    .filter((s): s is Ride => s.kind === "ride")
    .map((r) => ({ mode: r.mode, lines: r.mode === "bus" ? r.lines.map((l) => l.name).filter(Boolean) : [] }));
  return { app: card.app, leave: card.leave ?? card.board ?? "??:??", arrive: card.arrive, minutes: card.minutes, rides };
}

// ── the readable list: every card, all of it ───────────────────────────────

const modeName = (m: Mode) => (m === "rail" ? "train" : m === "lightrail" ? "light rail" : m);

export function describeCard(c: RefCard): string {
  const head = `${c.leave ?? "?"}→${c.arrive}, ${c.minutes} min${c.fare ? `, ${c.fare}` : ""}${c.walkMinutes ? `, walk ${c.walkMinutes} min` : ""}${c.kind !== "transit" ? ` (${c.kind})` : ""}`;
  const steps = c.steps.map((s) => {
    if (s.kind === "walk") return `walk ${s.minutes ?? "?"} min${s.meters ? ` (${s.meters} m)` : ""}${s.to ? ` to ${s.to}${s.toCode ? ` [${s.toCode}]` : ""}` : ""}`;
    const lines = s.lines.map((l) => [l.name, l.headsign && `(${l.headsign})`].filter(Boolean).join(" ")).join(" / ");
    return (
      `${modeName(s.mode)} ${lines}${s.trainNumber ? ` #${s.trainNumber}` : ""}` +
      `${s.from ? ` from ${s.from}${s.fromCode ? ` [${s.fromCode}]` : ""}` : ""}${s.depart ? ` at ${s.depart}` : ""}` +
      `${s.to ? ` to ${s.to}${s.toCode ? ` [${s.toCode}]` : ""}` : ""}${s.arrive ? ` at ${s.arrive}` : ""}` +
      `${s.minutes ? `, ${s.minutes} min` : ""}${s.stops ? `, ${s.stops} stops` : ""}` +
      `${s.next && s.next.length > 1 ? `, next ${s.next.join(" ")}` : ""}${s.fare ? `, ${s.fare}` : ""}${s.notes?.length ? `, ${s.notes.join("; ")}` : ""}`
    );
  });
  return `${head}${c.operators?.length ? `; ${c.operators.join(", ")}` : ""}\n    ${steps.join("\n    ")}`;
}

if (import.meta.main) {
  const trips = loadTrips();
  const date = trips[0].date;
  const root = join(import.meta.dir, "..");
  const refs = readRefCards(join(root, "captures", `${date}.jsonl`));
  const out: string[] = [
    `# What Moovit and Google showed: ${date}`,
    "",
    `${trips.length} trips, each at ${trips[0].time} Israel time. Every card each app showed, in its order, with all it gave: when to leave and arrive, fare, each walk (minutes, metres, to which stop) and each ride (every line offered and where it heads, the stop and its ID where you board and get off, minutes, stops, the next departures the app lists, alerts). Stop IDs are the stop codes in MoT's feed. Captured with \`quality/browser/moovit.js\` and \`google.js\`.`,
    "",
  ];
  for (const t of trips) {
    const r = refs.get(t.id);
    out.push(`## ${t.name} (${t.id}, ${t.focus ?? ""})`, "");
    for (const app of ["moovit", "google"] as const) {
      const cards = r?.[app] ?? [];
      out.push(`**${app === "moovit" ? "Moovit" : "Google"}** (${cards.length} cards)`, "");
      cards.forEach((c, i) => out.push(`${i + 1}. ${describeCard(c)}`));
      out.push("");
    }
  }
  mkdirSync(join(root, "reports"), { recursive: true });
  const file = join(root, "reports", `${date}.references.md`);
  writeFileSync(file, out.join("\n"));
  console.log(`wrote ${file}`);
}
