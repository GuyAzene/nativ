// Compares one Nativ run with Moovit's and Google's answers for every test
// trip and writes a report a human can read.
//
//   bun quality/src/report.ts              scores captures/<date>.nativ.jsonl
//   bun quality/src/report.ts baseline     scores captures/<date>.baseline.jsonl
//
// Writes quality/reports/<date>.<label>.md. Scoring rules: see score.ts.

import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, transfers, type Option } from "./option";
import { pct, root, rulesOnReferences, sameRoute, scoreRun, uniqueRoutes } from "./score";

const label = process.argv[2] ?? "nativ";
const run = scoreRun(label);
const date = run.trips[0].trip.date;
const check = rulesOnReferences(date);

const summaryRows: string[] = [];
const details: string[] = [];
for (const t of run.trips) {
  const nonsenseHere = t.cards.filter((c) => c.nonsense.length).length;
  const shownHere = t.cards.filter((c) => c.inRefs).length;
  summaryRows.push(
    `| ${t.trip.name} | ${t.trip.time} | ${t.agreed.length - t.missed.length}/${t.agreed.length} | ${shownHere}/${t.cards.length} | ${nonsenseHere}/${t.cards.length} |`,
  );
  const nativLines = t.cards.map(({ option: o, nonsense, inRefs }) => {
    const tag = nonsense.length ? "✗" : inRefs ? "✓" : "·";
    const why = nonsense.map((p) => `**${p.rule}**: ${p.why}`).join("; ");
    return `- ${tag} ${fmt(o)}${o.walkMinutes ? `, walk ${o.walkMinutes} min` : ""}${why ? `. ${why}` : ""}`;
  });
  details.push(
    [
      `### ${t.trip.name} (${t.trip.time})`,
      "",
      `**Moovit:** ${t.moovit.map(fmt).join(" · ") || "(nothing)"}`,
      "",
      `**Google:** ${t.google.map(fmt).join(" · ") || "(nothing)"}`,
      "",
      `**Nativ (${label}):**`,
      ...(nativLines.length ? nativLines : ["- (no results)"]),
      "",
      t.missed.length
        ? `**Both apps show it, Nativ doesn't:** ${t.missed.map(describe).join(" · ")}`
        : "Nativ has every route both apps agree on.",
      "",
    ].join("\n"),
  );
}

// The same numbers by what each trip is there to test (trains, light rail,
// the cable cars...), plus how many of Moovit's own routes Nativ shows:
// Moovit is the standard, and on the rarer modes Google often has no answer.
const focusRows: string[] = [];
const focuses = [...new Set(run.trips.map((t) => t.trip.focus).filter(Boolean))] as string[];
for (const focus of focuses) {
  const ts = run.trips.filter((t) => t.trip.focus === focus);
  const sum = (f: (t: (typeof ts)[number]) => number) => ts.reduce((n, t) => n + f(t), 0);
  const agreed = sum((t) => t.agreed.length);
  const found = sum((t) => t.agreed.length - t.missed.length);
  const moovit = sum((t) => uniqueRoutes(t.moovit).length);
  const moovitFound = sum((t) => uniqueRoutes(t.moovit).filter((m) => t.cards.some((c) => sameRoute(c.option, m))).length);
  const cards = sum((t) => t.cards.length);
  const shown = sum((t) => t.cards.filter((c) => c.inRefs).length);
  const nonsense = sum((t) => t.cards.filter((c) => c.nonsense.length).length);
  focusRows.push(`| ${focus} | ${ts.length} | ${found}/${agreed} | ${moovitFound}/${moovit} | ${shown}/${cards} | ${nonsense}/${cards} |`);
}

const report = [
  `# Route quality report: ${date} (${label})`,
  "",
  `${run.trips.length} trips. Nativ compared with what Moovit and Google showed for the same trip and time.`,
  "",
  `- **Routes both apps agree on that Nativ also shows:** ${run.agreedFound} of ${run.agreedTotal} (${pct(run.agreedFound, run.agreedTotal)}%)`,
  `- **Nativ cards that Moovit or Google also show:** ${run.shownCards} of ${run.cardsTotal} (${pct(run.shownCards, run.cardsTotal)}%)`,
  `- **Nativ cards that make no sense:** ${run.nonsenseCards} of ${run.cardsTotal} (${pct(run.nonsenseCards, run.cardsTotal)}%)`,
  `- **Lines on Nativ's bus rides that Moovit lists too** (cards Moovit also shows): ${run.linesMoovitToo} of ${run.linesListed} (${pct(run.linesMoovitToo, run.linesListed)}%)`,
  `- **Pairs of Nativ cards that are one route:** ${run.repeats}`,
  "",
  `Check of the nonsense rules on the apps' own lists (should be about zero): Moovit ${check.moovit.flagged} of ${check.moovit.total} cards, Google ${check.google.flagged} of ${check.google.total}.`,
  "",
  ...(focusRows.length
    ? [
        "| What the trips test | Trips | Agreed routes Nativ has | Moovit's routes Nativ has | Cards the apps show too | Nonsense cards |",
        "|---|---|---|---|---|---|",
        ...focusRows,
        "",
      ]
    : []),
  "Legend for Nativ cards: ✓ also shown by Moovit or Google · · only Nativ shows it · ✗ breaks a common-sense rule",
  "",
  "| Trip | Time | Agreed routes Nativ has | Cards the apps show too | Nonsense cards |",
  "|---|---|---|---|---|",
  ...summaryRows,
  "",
  "## Trip by trip",
  "",
  ...details,
].join("\n");

mkdirSync(join(root, "reports"), { recursive: true });
const out = join(root, "reports", `${date}.${label}.md`);
writeFileSync(out, report);
console.log(report.split("## Trip by trip")[0]);
console.log(`full report: ${out}`);

function fmt(o: Option): string {
  return `${describe(o)} (${o.leave}→${o.arrive}, ${o.minutes} min, ${transfers(o)} transfer${transfers(o) === 1 ? "" : "s"})`;
}
