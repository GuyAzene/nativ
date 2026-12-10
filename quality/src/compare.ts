// Before/after comparison of two Nativ runs, trip by trip.
//
//   bun quality/src/compare.ts baseline nativ
//
// For every trip: both scores side by side, which cards appeared and which
// disappeared (by their rides, e.g. "47/48 > 178"), and which agreed routes
// were gained or lost. Writes quality/reports/<date>.compare.<before>-vs-<after>.md
// and prints the summary.

import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, type Option } from "./option";
import { pct, root, sameRoute, scoreRun, type TripScore } from "./score";

const [before = "baseline", after = "nativ"] = process.argv.slice(2);
const a = scoreRun(before);
const b = scoreRun(after);
const date = a.trips[0].trip.date;

// Cards are matched by what the rider sees: the rides and their lines.
const key = (o: Option) => describe(o);
const nonsenseCount = (t: TripScore) => t.cards.filter((c) => c.nonsense.length).length;
// Cards neither Moovit nor Google shows: fewer is better.
const unshown = (t: TripScore) => t.cards.filter((c) => !c.inRefs).length;
const shown = (t: TripScore) => t.cards.length - unshown(t);
const found = (t: TripScore) => t.agreed.length - t.missed.length;

const rows: string[] = [];
const details: string[] = [];
let tripsBetter = 0, tripsWorse = 0;

for (let i = 0; i < a.trips.length; i++) {
  const ta = a.trips[i];
  const tb = b.trips[i];
  const keysA = new Set(ta.cards.map((c) => key(c.option)));
  const keysB = new Set(tb.cards.map((c) => key(c.option)));
  const appeared = tb.cards.filter((c) => !keysA.has(key(c.option)));
  const disappeared = ta.cards.filter((c) => !keysB.has(key(c.option)));
  const gained = tb.agreed.filter((r) => !tb.missed.includes(r) && ta.missed.some((m) => sameRoute(m, r)));
  const lost = tb.missed.filter((r) => !ta.missed.some((m) => sameRoute(m, r)));

  const dFound = found(tb) - found(ta);
  const dNonsense = nonsenseCount(tb) - nonsenseCount(ta);
  const dUnshown = unshown(tb) - unshown(ta);
  const gains = dFound > 0 || dNonsense < 0 || dUnshown < 0;
  const losses = dFound < 0 || dNonsense > 0 || dUnshown > 0;
  const verdict = gains ? (losses ? "mixed" : "better") : losses ? "worse" : "same";
  if (verdict === "better") tripsBetter++;
  if (verdict === "worse") tripsWorse++;

  rows.push(
    `| ${ta.trip.name} | ${found(ta)}/${ta.agreed.length} → ${found(tb)}/${tb.agreed.length} | ${shown(ta)}/${ta.cards.length} → ${shown(tb)}/${tb.cards.length} | ${nonsenseCount(ta)}/${ta.cards.length} → ${nonsenseCount(tb)}/${tb.cards.length} | ${secs(ta)} → ${secs(tb)} | ${verdict} |`,
  );
  if (appeared.length || disappeared.length || gained.length || lost.length) {
    const tag = (c: { nonsense: unknown[]; inRefs: boolean }) => (c.nonsense.length ? "✗" : c.inRefs ? "✓" : "·");
    details.push(
      [
        `### ${ta.trip.name} (${ta.trip.time}): ${verdict}`,
        "",
        ...disappeared.map((c) => `- removed ${tag(c)} ${key(c.option)} (${c.option.leave}→${c.option.arrive})${c.nonsense.length ? `, was nonsense: ${c.nonsense.map((n) => n.rule).join(", ")}` : ""}`),
        ...appeared.map((c) => `- added ${tag(c)} ${key(c.option)} (${c.option.leave}→${c.option.arrive})${c.nonsense.length ? `, nonsense: ${c.nonsense.map((n) => `${n.rule} (${n.why})`).join("; ")}` : ""}`),
        ...gained.map((r) => `- now has agreed route ${describe(r)}`),
        ...lost.map((r) => `- lost agreed route ${describe(r)}`),
        "",
      ].join("\n"),
    );
  }
}

const p50 = (s: typeof a) => {
  const xs = s.trips.map((t) => t.seconds).filter((x): x is number => x != null).sort((x, y) => x - y);
  return xs.length ? `${xs[Math.floor(xs.length / 2)].toFixed(1)}s` : "n/a";
};

const report = [
  `# ${before} vs ${after}: ${date}`,
  "",
  "| | " + before + " | " + after + " |",
  "|---|---|---|",
  `| Agreed routes found | ${a.agreedFound} of ${a.agreedTotal} (${pct(a.agreedFound, a.agreedTotal)}%) | ${b.agreedFound} of ${b.agreedTotal} (${pct(b.agreedFound, b.agreedTotal)}%) |`,
  `| Cards Moovit or Google also show | ${a.shownCards} of ${a.cardsTotal} (${pct(a.shownCards, a.cardsTotal)}%) | ${b.shownCards} of ${b.cardsTotal} (${pct(b.shownCards, b.cardsTotal)}%) |`,
  `| Nonsense cards | ${a.nonsenseCards} of ${a.cardsTotal} (${pct(a.nonsenseCards, a.cardsTotal)}%) | ${b.nonsenseCards} of ${b.cardsTotal} (${pct(b.nonsenseCards, b.cardsTotal)}%) |`,
  `| Lines Moovit lists too | ${a.linesMoovitToo} of ${a.linesListed} (${pct(a.linesMoovitToo, a.linesListed)}%) | ${b.linesMoovitToo} of ${b.linesListed} (${pct(b.linesMoovitToo, b.linesListed)}%) |`,
  `| Pairs of cards that are one route | ${a.repeats} | ${b.repeats} |`,
  `| Response time p50 | ${p50(a)} | ${p50(b)} |`,
  "",
  `Trips better: ${tripsBetter}, worse: ${tripsWorse}, the rest same or mixed.`,
  "",
  "| Trip | Agreed found | Cards the apps show too | Nonsense cards | Seconds | |",
  "|---|---|---|---|---|---|",
  ...rows,
  "",
  "## What changed, trip by trip",
  "",
  "✓ also shown by Moovit or Google · · only Nativ · ✗ nonsense",
  "",
  ...(details.length ? details : ["Same route choices and quality counts on every trip."]),
].join("\n");

mkdirSync(join(root, "reports"), { recursive: true });
const out = join(root, "reports", `${date}.compare.${before}-vs-${after}.md`);
writeFileSync(out, report);
console.log(report.split("## What changed")[0]);
console.log(`full comparison: ${out}`);

function secs(t: TripScore) {
  return t.seconds != null ? `${t.seconds.toFixed(1)}s` : "n/a";
}
