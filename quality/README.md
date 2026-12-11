# Route quality test

Are Nativ's routes any good? This folder answers that with a fixed list of
real trips, checked three ways:

1. **Missing routes**: a route that both Moovit and Google show, but Nativ
   doesn't. If both apps agree on it, a rider expects to see it.
2. **Cards the apps show too**: how many of Nativ's cards Moovit or Google
   also show. The first check asks whether we have what they have; this one
   asks whether we show what they would. For scale, Google shows 63 of
   Moovit's 95 cards on the test date.
3. **Nonsense** (objective bad): a card that makes no sense on its face. For
   example, riding a bus for a distance you could walk in a few minutes,
   three buses when a train gets there no later, or a route far longer than
   the best one. A card is compared only with options that leave home no
   earlier: one that leaves earlier isn't a rival, since this card is the
   backup for whoever misses it. Rules live in `src/nonsense.ts`, one small
   function each. Every report also runs the rules on Moovit's and Google's
   own lists: a rule that flags what they choose to show measures taste, not
   nonsense.

Two more numbers keep the first two honest. Two routes match when they
share any one line on each bus ride, so a card that lists lines which don't
run between its stops matches more, and two cards for one route count
twice:

4. **Lines Moovit lists too**: on Nativ's cards that Moovit also shows, the
   lines of each bus ride that Moovit's card lists too.
5. **Repeated cards**: pairs of Nativ's cards on one trip that are one
   route.

## Files

| Path | What it is |
|---|---|
| `trips/<date>.json` | The test trips for one test date: from, to, time of day, and what each trip is there to test |
| `src/trips.ts` | Loads the trips of the newest test date, or the one `QUALITY_DATE` names |
| `src/links.ts` | Prints the Moovit and Google links for each trip |
| `browser/moovit.js`, `browser/google.js` | Run in the browser on those links; they open every card the app suggests and keep all it shows |
| `captures/<date>.jsonl` | What Moovit and Google showed (one line per trip per app) |
| `src/refs.ts` | Reads those cards (every walk, every ride with all its lines, stops and stop IDs, times, fares, alerts); writes `reports/<date>.references.md`, every card both apps showed |
| `src/nativ.ts` | Asks a running Nativ API for every trip, saves `captures/<date>.<label>.jsonl` |
| `src/cards.ts` | Runs Nativ's routing (`plan/`) on every trip, saves `captures/<date>.<label>.jsonl` |
| `src/motis.ts` | Asks MOTIS (Nativ's own on this Mac, or Transitous) for every trip, saves `captures/<date>.<label>.jsonl`, so MOTIS alone is scored the same way |
| `src/score.ts` | The scoring shared by the report and the comparison |
| `src/report.ts` | Scores one run against Moovit and Google, writes `reports/<date>.<label>.md` |
| `src/compare.ts` | Two runs side by side, trip by trip, writes `reports/<date>.compare.<a>-vs-<b>.md` |

A test date has to fall inside the dates of MoT's feed (about a month ahead)
and lie in the future when Moovit and Google are captured, so it moves
forward from time to time, and both apps are captured again.

- **2026-12-14** (Monday), every trip at 10:00: the current set. 62 trips,
  with more on the rarer modes: 31 by train, 6 on the Tel Aviv light rail,
  7 on the Jerusalem light rail, the Carmelit, both Haifa cable car trips,
  one share taxi, 5 intercity bus and 9 city bus trips. The captures keep
  every card each app showed, in full.
- **2026-12-09** (Wednesday), every trip at 09:00: the first set, 27 trips.
  Its captures are one line per card (duration, times, lines).
  `captures/2026-12-09.baseline.jsonl` is the old system (OTP plus curation,
  the tag `old-design`) on that date. It is the bar: 42 of 57 agreed routes
  shown, 70 of 100 cards that Moovit or Google also show, 4 of 100 cards
  nonsense. Score against it with `QUALITY_DATE=2026-12-09`.
  Corrected on 2026-12-09 (evening): that first capture script read 5 of Moovit's
  "transit and shared bike" cards as transit (a shared bike has a station
  icon, which it didn't see), all on the two trips to Jerusalem center, so
  "490, then 14 minutes by bike" was stored as "490". They were checked on
  Moovit for the same trips on 2026-12-10 (same times) and removed. One Tel
  Aviv light rail ride drawn with two Red Line logos (two services) was
  stored as two rides; it is one. Moovit's cards went from 95 to 90, the
  agreed routes from 56 to 57 (that light rail card is one Google shows too).

## Running it

```sh
# 1. Reference answers (once per test date). Open each link in a browser,
#    run the matching browser/*.js, save the result into captures/<date>.jsonl,
#    then write the readable list of every card.
bun quality/src/links.ts
bun quality/src/refs.ts

# 2. Nativ's answers (any time; needs MOTIS and the database running)
bun quality/src/cards.ts mychange
#    or through a running API (none yet)
NATIV_API=http://localhost:3000 bun quality/src/nativ.ts mychange
#    or MOTIS's journeys as they come, with no choosing
bun quality/src/motis.ts mychange     # name=value changes one search option

# 3. Score it, and compare it with the baseline
bun quality/src/report.ts mychange
bun quality/src/compare.ts baseline mychange
```

Step 1 is the slow one, and only needs redoing when the test date changes.
Go slowly with Moovit: after 17 to 20 trips at under a minute each it
answered 403 for a while (twice). With a minute's pause between trips, 27
trips in a row went through.
Steps 2 and 3 take seconds, so run them after every routing change.

The report gives the five numbers, then the first three by what the trips
test (trains, light rail, the cable cars), with one more column: how many of
Moovit's own routes Nativ shows. Moovit is the standard, and on the rarer
modes Google often has no answer, so "agreed" routes are few there.

## Known limits

- Two routes "match" when they use the same kinds of vehicle in the same order
  and share a line on every bus ride. Trains and light rail match by mode
  only. So when Moovit and Google pick different feeder buses to the same
  train, they don't count as agreeing (TLV to Haifa has no agreed route for
  this reason).
- Moovit draws trains, light rail, the cable car and some shuttles as
  operator logos. The ones we recognise are in `src/refs.ts` (`src/option.ts`
  for the 2026-12-09 captures). Unknown ones count as "other", which matches
  anything.
- Google's route details come in two layouts: most routes list the steps
  after "Add to Calendar" and the operators after "Tickets and information";
  routes Google sells tickets for (Israel Railways, some intercity buses)
  start with "Buy tickets" and the operator, then the steps. `browser/google.js`
  and `src/refs.ts` read both.
- Google shows the Carmelit and the Haifa cable car as "Cable car"; both
  count as light rail. Moovit shows a share taxi (sherut, line 16 from Ramat
  Gan) as its own kind of line; it counts as a bus. Google doesn't show it.
- Not checked yet: a pointless switch (getting off one line to catch another
  to the same place) and a needless walk (a far stop when a nearer one has the
  same line). Both need the database to know which stops a line serves.
