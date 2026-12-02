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
import { pct, root, scoreRun } from "./score";

const label = process.argv[2] ?? "nativ";
const run = scoreRun(label);
const date = run.trips[0].trip.date;

const summaryRows: string[] = [];
const details: string[] = [];
for (const t of run.trips) {
  const nonsenseHere = t.cards.filter((c) => c.nonsense.length).length;
  summaryRows.push(
    `| ${t.trip.name} | ${t.trip.time} | ${t.agreed.length - t.missed.length}/${t.agreed.length} | ${nonsenseHere}/${t.cards.length} |`,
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

const report = [
  `# Route quality report: ${date} (${label})`,
  "",
  `${run.trips.length} trips. Nativ compared with what Moovit and Google showed for the same trip and time.`,
  "",
  `- **Routes both apps agree on that Nativ also shows:** ${run.agreedFound} of ${run.agreedTotal} (${pct(run.agreedFound, run.agreedTotal)}%)`,
  `- **Nativ cards that make no sense:** ${run.nonsenseCards} of ${run.cardsTotal} (${pct(run.nonsenseCards, run.cardsTotal)}%)`,
  "",
  "Legend for Nativ cards: ✓ also shown by Moovit or Google · · only Nativ shows it · ✗ breaks a common-sense rule",
  "",
  "| Trip | Time | Agreed routes Nativ has | Nonsense cards |",
  "|---|---|---|---|",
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
