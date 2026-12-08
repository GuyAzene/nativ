# Route quality test

Are Nativ's routes any good? This folder answers that with a fixed list of
real trips, checked two ways:

1. **Nonsense** (objective bad): a card that makes no sense on its face. For
   example, a transfer when a direct bus arrives just as early, three buses
   when a train does it, or a route far longer than the best one. Rules live in
   `src/nonsense.ts`, one small function each.
2. **Missing routes** (subjective bad): a route that both Moovit and Google
   show, but Nativ doesn't. If both apps agree on it, a rider expects to see it.

## Files

| Path | What it is |
|---|---|
| `trips.json` | The test trips: from, to, time of day, and the test date |
| `src/links.ts` | Prints the Moovit and Google links for each trip |
| `browser/moovit.js`, `browser/google.js` | Paste into the browser on those links; they read the suggested routes off the page |
| `captures/<date>.jsonl` | What Moovit and Google showed (one line per trip per app) |
| `src/nativ.ts` | Asks a running Nativ API for every trip, saves `captures/<date>.<label>.jsonl` |
| `src/motis.ts` | Asks MOTIS (Nativ's own on this Mac, or Transitous) for every trip, saves `captures/<date>.<label>.jsonl`, so MOTIS is scored the same way |
| `src/score.ts` | The scoring shared by the report and the comparison |
| `src/report.ts` | Scores one run against Moovit and Google, writes `reports/<date>.<label>.md` |
| `src/compare.ts` | Two runs side by side, trip by trip, writes `reports/<date>.compare.<a>-vs-<b>.md` |

The test date is Wednesday 2026-12-09, every trip at 09:00. It has to fall
inside the dates of MoT's feed (about a month ahead), so it moves forward
when the feed does, and Moovit and Google are captured again.

`captures/2026-12-09.baseline.jsonl` is the old system (OTP plus curation,
the `main` branch) on that date. It is the bar: 42 of 56 agreed routes shown,
30 of 100 cards nonsense.

## Running it

```sh
# 1. Reference answers (once per test date). Open each link in a browser,
#    run the matching browser/*.js, save the result into captures/<date>.jsonl.
bun quality/src/links.ts

# 2. Nativ's answers (any time; needs a running API)
NATIV_API=http://localhost:3000 bun quality/src/nativ.ts mychange
#    or MOTIS's journeys as they come (needs the MOTIS server, see motis/README.md)
bun quality/src/motis.ts mychange     # with Nativ's search options; name=value changes one

# 3. Score it, and compare it with the baseline
bun quality/src/report.ts mychange
bun quality/src/compare.ts baseline mychange
```

Step 1 is the slow one, and only needs redoing when the test date changes.
Steps 2 and 3 take seconds, so run them after every routing change.

## Known limits

- Two routes "match" when they use the same kinds of vehicle in the same order
  and share a line on every bus ride. Trains and light rail match by mode
  only. So when Moovit and Google pick different feeder buses to the same
  train, they don't count as agreeing (TLV to Haifa has no agreed route for
  this reason).
- Moovit draws some light rail and train operators as logos. The ones we
  recognise are in `src/option.ts`. Unknown ones count as "other", which
  matches anything.
- Not checked yet: a pointless switch (getting off one line to catch another
  to the same place) and a needless walk (a far stop when a nearer one has the
  same line). Both need the database to know which stops a line serves.
