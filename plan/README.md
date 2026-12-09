# plan: from two places to a few cards

Given a from, a to and a time, Nativ shows a few cards, each one way to go
("47/48 > 178, 09:05 to 10:02"). This folder makes them, in three steps:

1. **Search** (`src/search.ts`). MOTIS finds the journeys: about 30 per trip.
2. **Lines** (`src/lines.ts`). For each ride, the timetable says which other
   lines also work for it, like Moovit's "47/48".
3. **Choose** (`src/choose.ts`). Each journey gets a cost; the cheapest ones
   that are really different become the cards, at most 4.

There's no API yet: `bun plan/src/plan.ts` prints the cards for one trip,
and `quality/src/cards.ts` runs it on the test trips.

    bun plan/src/plan.ts 32.142688,34.836188 32.014688,34.774563 "2026-12-09 09:00"

Needs MOTIS and the database running (README.md at the root).

## Files

| File | What it does | Why |
|---|---|---|
| `src/search.ts` | Asks MOTIS twice (as is, and with 2 extra minutes at every change), then once more per main ride for other first rides to it. | MOTIS keeps only the journeys that are best on leaving later, arriving earlier or changing less. Routes riders want lose narrowly and vanish; these searches bring them back. |
| `src/lines.ts` | For each ride, the lines that also go from its stop to its stop in the next hour and are worth taking (Spiess and Florian's "attractive lines"). | A card names every line the rider can take, and two journeys on "47" and on "48" are the same route. |
| `src/choose.ts` | Drops changes that buy nothing, costs each journey, keeps the cheap ones, skips repeats and near repeats, stops at 4. | A rider wants a few different ways to go, not 30 journeys. |
| `src/plan.ts` | The three steps together, and the command line. | |

## The choosing, step by step

1. **Journeys leaving in the next hour.** In Moovit's lists the first
   departure is rarely later.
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
5. **Pick**, cheapest first, up to 4 cards. Skipped: a later departure of a
   route already picked (it goes on that card), and a near repeat. A near
   repeat rides no run the other doesn't, like walking to the station
   versus a 1-minute bus to the same train. Two different buses to the same
   train are two choices, from different stops at different times, and
   Moovit shows both (Ramat Gan to Jerusalem: 63, 34 and 61/65 to one
   train). OpenTripPlanner's "group by similarity" (85% of the riding on
   the same runs) took them for one.
6. **Each card shows** its route's journey that arrives first, and every
   line seen on that route.

The weights are published ones, kept as published. Tuning them to the 27
test trips gains a route or two, which is within the test's noise and would
prove nothing.

## On the test trips

Test date 2026-12-09, 27 trips at 09:00 (`quality/`). Reports:
`quality/reports/2026-12-09.plan.md`, and
`2026-12-09.compare.baseline-vs-plan.md` against the bar.

| | Agreed routes found | Cards Moovit or Google also show | Nonsense cards | Time per trip |
|---|---|---|---|---|
| The old system (the bar) | 42 of 57 | 70 of 100 (70%) | 4 of 100 | 0.4 s |
| MOTIS alone | 39 of 57 | 62 of 131 (47%) | 1 of 131 | |
| **plan/** | **42 of 57** | **70 of 99 (71%)** | **1 of 99** | **0.33 s** (1.4 s at most) |

Against Moovit alone: plan/ shows 59 of Moovit's 90 cards (66%), and Moovit
shows 53 of plan/'s 99 cards (54%). For scale, Google's first 4 cards on
each trip: 52 of Moovit's 90 (58%), and Moovit shows 63 of Google's 100
(63%). The old system: 63% and 56%.

Test date 2026-12-14, 62 trips at 10:00, most of them for trains and light
rail (`quality/reports/2026-12-14.plan.md`, by what each trip tests). There
is no old-system run on this date.

| | Agreed routes found | Cards Moovit or Google also show | Nonsense cards |
|---|---|---|---|
| MOTIS alone | 89 of 132 | 136 of 306 (44%) | 5 of 306 |
| **plan/** | **101 of 132** | **150 of 222 (68%)** | **1 of 222** |

Weakest on trains: 43 of 64 agreed routes (light rail 25 of 28).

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
