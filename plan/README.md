# plan: from two places to a few cards

Given a from, a to and a time, Nativ shows a few cards, each one way to go
("347, then 25/24/125/126, 10:08 to 10:41"). This folder makes them, in
four steps:

1. **Search** (`src/search.ts`). MOTIS finds the journeys: about 200 per
   trip, with the extra searches.
2. **One change stop** (`src/changes.ts`). Journeys on the same two buses
   change at the same stop.
3. **The pool of cards** (`src/cards.ts`). Journeys on the same stops are one
   card. Each ride names every line worth taking between its two stops
   (`src/lines.ts`), with each line's times.
4. **Choose** (`src/choose.ts`). Each card gets a cost; the cheapest ones
   that are really different are shown, at most 4.

There's no API yet: `bun plan/src/plan.ts` prints the cards for one trip
(`--pool` prints the whole pool), and `quality/src/cards.ts` runs it on the
test trips.

    bun plan/src/plan.ts 32.142688,34.836188 32.014688,34.774563 "2026-12-09 09:00"

Needs MOTIS and the database running (README.md at the root).

## Files

| File | What it does | Why |
|---|---|---|
| `src/search.ts` | Asks MOTIS twice (as is, and with 2 extra minutes at every change), then once more per main ride for other first rides to it. | MOTIS keeps only the journeys that are best on leaving later, arriving earlier or changing less. Routes riders want lose narrowly and vanish; these searches bring them back. |
| `src/changes.ts` | For each pair of runs, picks one stop to change at: no walking, then the stop where the most lines serve both rides, then the first. Every journey on those two runs changes there. | MOTIS picks the change stop by the accident of its search, so the same two buses could make two cards (24/25 changing at one stop, 125/126 at the next), or a card's stop could move from one departure to the next. |
| `src/timetable.ts` | Reads the timetable for one answer in a few batched queries (about 40 ms each): the runs between two stops, and the stops of a run. | The change stops, the lines and their times all come from the timetable. |
| `src/lines.ts` | The lines worth taking between two stops (Spiess and Florian's "attractive lines"). | A card names every line the rider can take there, like Moovit's "47/48", and leaves out the one that crawls the long way round. |
| `src/cards.ts` | Makes the pool: one card per chain of stops, the lines of each ride, every journey on those stops, and how a card reads (each line's times). | The choosing picks cards, not journeys: a later bus on the same stops is a later departure of a card, never a card of its own. |
| `src/choose.ts` | Drops changes that buy nothing, costs each journey, keeps the cheap ones, skips repeats and near repeats, stops at 4. | A rider wants a few different ways to go, not 20 cards. |
| `src/plan.ts` | The four steps together, and the command line. | |

## What a card is

Moovit's unit, as measured on its captures
(`quality/research/card-grouping-report.md`, section 3, not committed):

- **The exact stops.** A card is the stop where each ride boards and the
  stop where it lets off. Every line Moovit lists on a ride runs between
  that exact pair of stops; it never borrows a line from the pole across
  the road. Two change stops for the same first bus are two cards (Kiryat
  Gat to Tel Aviv: 369 then 74, and 369 then 126), and so are two platforms
  of one light rail station.
- **One list of lines per pair of stops, for the whole answer**: the lines
  worth taking between them from the first ride on that pair to an hour
  after the last. So two cards on the same stops always list the same
  lines, and a card never lists a line that only ran in another journey's
  hour. Each line under every sign it runs as (19 and 19א).
- **Each line's times.** For each ride, each line's departures from the
  boarding stop in the hour after the rider can be there: for the first
  ride, the asked time plus the walk; for the others, when the ride before
  arrives, plus the walk between. Moovit shows one merged "next" list; the
  times per line let the rider pick a line.

Reichman University to Jabotinsky at 10:00, as `plan.ts` prints it:

    10:01-10:41  347 > 25/24/125/126  (walk 12 min, cost 63)
        אוניברסיטת רייכמן/מנחם בגין > סמינר הקיבוצים/דרך נמיר
          347    10:08 10:20 10:32 10:44 10:56
        סמינר הקיבוצים/דרך נמיר > אבן גבירול/ז'בוטינסקי
          25     10:27 10:37 10:47 10:57 11:07 11:16 11:24
          24     10:36 10:56 11:21
          125    10:25 10:35 10:45 10:55 11:05 11:15
          126    10:29 10:44 10:59 11:14

347 and the four lines meet at two stops, Kibbutz Seminar and Yehuda
HaMaccabi. Before the change stop step, the card changed at Yehuda
HaMaccabi, where MOTIS put it, and at some times it also listed 9 and 26,
from journeys that change elsewhere. Moovit's card is the one above. Asked
every 20 minutes from 06:00 to 22:00 on 2026-12-14, Nativ now shows it at
all 49 times, changing at Kibbutz Seminar, always with all four lines.

Not done, on purpose: poles of one station as one stop. Tried, Moovit's
lists matched worse (they name only the lines of the exact pole), and a
route or two was lost.

## The choosing, step by step

1. **Journeys leaving in the next hour** (the pool holds only those). In
   Moovit's lists the first departure is rarely later.
2. **No change that buys nothing.** A journey is dropped when another one
   with fewer rides leaves no earlier, arrives no later and walks no more.
   A change that saves walking buys something (Moovit shows such routes),
   and the cost weighs it.
3. **Cost**, in minutes: ride time, plus 1.68 per minute of walking
   (Wardman 2004, a meta-analysis of UK studies), plus each minute waiting
   at a change (OpenTripPlanner's default weight, 1), plus 15 per change
   (García-Martínez et al. 2018 measured 15 to 18 minutes). The wait before
   the first ride doesn't count: the rider times leaving home.
4. **Cut**: a journey costing more than 15 min plus 1.5 times the best is
   dropped (the form of OpenTripPlanner's default limit).
5. **Pick**, cheapest first, up to 4 cards. Skipped: a journey on a route
   already picked, and a near repeat. The same route has as many rides,
   and each ride shares a line with the other card's (one its list names,
   or one its journeys ride): a later departure of a picked card, or the
   same lines from a pole nearby. A near
   repeat rides no run the other doesn't, like walking to the station
   versus a 1-minute bus to the same train. Two different buses to the same
   train are two choices, from different stops at different times, and
   Moovit shows both (Ramat Gan to Jerusalem: 63, 34 and 61/65 to one
   train). OpenTripPlanner's "group by similarity" (85% of the riding on
   the same runs) took them for one.
6. **Each card shows** its journey that arrives first, and on each ride
   every line worth taking between its stops, with their times.

The weights are published ones, kept as published. Tuning them to the 27
test trips gains a route or two, which is within the test's noise and would
prove nothing.

## On the test trips

Test date 2026-12-09, 27 trips at 09:00 (`quality/`). Reports:
`quality/reports/2026-12-09.plan.md`, and
`2026-12-09.compare.baseline-vs-plan.md` against the bar. The last two
columns keep the first two honest: a route matches on any one shared line,
so a card listing lines that don't run between its stops matches more, and
two cards for one route count twice.

| | Agreed routes found | Cards Moovit or Google also show | Nonsense cards | Lines Moovit lists too | Pairs of cards that are one route | Time per trip |
|---|---|---|---|---|---|---|
| The old system (the bar) | 42 of 57 | 70 of 100 (70%) | 4 of 100 | 111 of 125 (89%) | 7 | 0.4 s |
| MOTIS alone | 39 of 57 | 62 of 131 (47%) | 1 of 131 | one line a ride | 0 | |
| **plan/** | **42 of 57** | **70 of 99 (71%)** | **0 of 99** | **108 of 116 (93%)** | **0** | **0.3 s** (1.1 s at most) |

Against Moovit alone: plan/ shows 58 of Moovit's 90 cards (64%), and Moovit
shows 51 of plan/'s 99 cards (52%). For scale, Google's first 4 cards on
each trip: 52 of Moovit's 90 (58%), and Moovit shows 63 of Google's 100
(63%). The old system: 63% and 56%.

Test date 2026-12-14, 62 trips at 10:00, most of them for trains and light
rail (`quality/reports/2026-12-14.plan.md`, by what each trip tests). There
is no old-system run on this date.

| | Agreed routes found | Cards Moovit or Google also show | Nonsense cards | Lines Moovit lists too | Pairs of cards that are one route |
|---|---|---|---|---|---|
| MOTIS alone | 89 of 132 | 136 of 306 (44%) | 5 of 306 | one line a ride | 0 |
| **plan/** | **100 of 132** | **147 of 222 (66%)** | **1 of 222** | **222 of 240 (93%)** | **1** |

The one pair is a test artifact: the share taxi card matches any ride.
Weakest on trains: 41 of 64 agreed routes (light rail 25 of 28).

## What was tried

Measured on the test trips while building it. A piece stays only if it
helps.

| Tried | Effect | Kept? |
|---|---|---|
| MOTIS's own short list (about 5 journeys), then the choosing | 37 or 38 agreed routes | No: RAPTOR (all of them) |
| Both searches together (as is, and +2 min at changes) | 43, against 41 and 40 for each alone | Yes |
| Other first rides to each main ride | +1 route, +2% of cards shown, Moovit's cards found 58% to 61% | Yes |
| Searches through the 2 rail stations nearest each end | +1 route, but 3% fewer cards shown, 1 more nonsense card, 4 more searches | No |
| A deeper default search (20 journeys) | no change | No |
| Walks of up to 30 minutes | no change | No |
| Other last rides after each main ride | long waits at the change, many detours | No |
| Line lists from MOTIS's alternatives instead of the timetable | 41 instead of 43 | No |
| How often a line comes, in the cost (half the time between runs, the "guidebook" idea) | 2 routes fewer | No |
| Wait at changes in the cost: 0, 1, 1.84 per minute | same routes; 1 slightly more cards shown | 1 |
| A wider window on long trips (OpenTripPlanner's: 40 min plus half the trip) | no better | No |
| The cut | 1 nonsense card fewer | Yes |
| Skipping near repeats | +1 route, +5% of cards shown | Yes |
| A change that buys nothing must also walk no more | +1 route on 2026-12-09 (Reichman, 33 > 48), 1 more card shown on each date | Yes |
| A near repeat rides no run the other doesn't, instead of 85% of the riding on the same runs | 2 more cards shown on 2026-12-09, 4 on 2026-12-14, 1 nonsense card fewer on 2026-12-14 | Yes |
| 3 or 5 cards | 3: 40 routes, 76% shown. 5: 45 routes, 60% shown | 4 |
| Cards from a pool by stops: one change stop per pair of runs, one list of lines per pair of stops for the whole answer, every sign of a line | 2026-12-09: same routes and cards shown, nonsense 1 to 0, lines Moovit lists too 86% to 93%, repeated pairs 1 to 0. 2026-12-14: 101 to 100 routes, 150 to 147 cards shown, lines 82% to 93%, repeated pairs 5 to 1 | Yes |
| Poles within 100 m of each other as one stop (on the card grouping prototype) | lines Moovit lists too 93% to 88%, 1 or 2 routes fewer, 3 times slower | No |
| Lines with a run in the next 3 hours, or the whole gap between runs as the wait (same prototype) | one or two points on the line lists, within the noise | No |

## What's still missing

15 routes Moovit and Google both show:

- 10 that the searches never return. Most are another first bus to a train
  (Ramat Gan to Jerusalem, 63 and 61; Jabotinsky to Haifa, 56; Kfar Saba to
  Azrieli), which the feeder search doesn't reach either, or slower routes
  that lose on every count (Modiin 162 > 274, 68 min against the 46-min
  train; TLV to Haifa ending on line 51). Two are lines not found at all from
  there (2 at Dizengoff Center, 524 in Ramat HaSharon).
- Some that MOTIS returns, but cost more than the 4 picked (19/20 > 270 in
  Rishon).

Not done yet: walking-only answers (MOTIS returns them apart, as `direct`)
and fares.
