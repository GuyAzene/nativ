# How /plan picks trips

`POST /plan {from, to, time?}` returns up to 6 cards. A card is one way of
making the trip as the rider sees it: "24/25/125 > 347" means take whichever
of 24, 25 or 125 comes first, then change to 347. The code is
`apps/api/src/plan/`; `index.ts` there runs the steps below in order.

## 1. Ask OTP (`otp.ts`, `itinerary.ts`)

OTP plans on a graph built from the same feed as the database, plus
OpenStreetMap for walking (`infra/otp2/build-graph.sh`). We ask for 24
itineraries. Its settings are in `infra/otp2/config/router-config.json`:
2 h search window, walking at 1.25 m/s with reluctance 2, a 5 min transfer
penalty, trains preferred over buses (reluctance 0.8 vs 1.1), and OTP's
`filterItinerariesWithSameFirstOrLastTrip` off (it would drop the "any of
these buses" options).

The answer is completed from Postgres: our stop names, the station each
pole belongs to, operator and vehicle type, and a "רכבת" label for trains
(Israel Railways routes have no number).

One known street-map gap is repaired: next to a few train stations a
missing footpath makes OTP add a 1-stop bus (Haifa Center: 454 m in a
straight line is a 67 min walk in the graph). A short bus right after or
before a train, within 750 m of the trip's end, becomes a walk.

An itinerary that changes to the same line number again is dropped (a
number clash in the feed, or a pointless change), unless that leaves
nothing. Every train is labelled "רכבת", so a change of trains is dropped
too.

## 2. Group into cards (`cards.ts`)

Itineraries that ride the same way fold into one card. Rides are matched by
boarding **station** and alighting **stop**: lines from the same corner add
up on one card, lines that drop you at different stops stay separate. The
card shows the soonest departure.

Transfers must be earned: every card with the fewest transfers stays, and a
card with more stays only if it arrives 5+ min earlier than the simpler
cards or costs no more by a quick measure (riding + 1.75 x walking + waiting
+ 300 s per transfer). With fewer than 3 cards, the next level of transfers
comes in too. This lets in a fast train with two changes and keeps out slow
chains of buses.

## 3. Add what OTP pruned (`candidates/`)

OTP keeps only trips nothing beats on every criterion, which hides two
things riders want:

- **Bundles** (`bundles.ts`): several frequent lines to the same transfer
  ("24/25/125/126 > 347"). For each last-ride line OTP used, Postgres finds
  the lines near the origin that feed it, keeps the ones worth waiting for
  (the common-lines rule below), and builds the real next journey from the
  timetable.
- **Direct rides** (`direct.ts`): a one-seat ride OTP dropped for a transfer
  that arrives a few minutes earlier ("where is 24 by itself?"). Boarding
  within 350 m of the origin, getting off within 400 m of the destination,
  leaving in the next 45 min, at most 25 min after the best arrival.

These steps only add cards. Bundles run first; direct rides then judge
"competitive" against OTP's and the bundles' arrivals. Bundle and direct
cards carry no stations, so they get no parallel lines (step 8) and form
no family in the rules.

## 4. Cost (`cost.ts`, `common-lines.ts`)

One generalized cost for every card, in seconds of riding, lower is better:
expected wait for the first ride, riding time, walking x 1.75, a growing
penalty for a long walk to the first stop, waits between rides, and a
transfer penalty that grows with each transfer (350, 550, 800, 900 s).

The expected wait for "whichever of several lines comes first" is the
common-lines formula (Spiess and Florian 1989): with headways h_i and their
variability, E[W] = 0.5 (1 + CV^2) / sum(1/h_i). Four lines every 10 min
mean a short wait; one line every 10 min does not. Headways come from the
timetable (`route_headway`) for the lines OTP and the bundle lookup named;
a line without one counts as every 15 min. The variability CV is 0.4 for
every line.

## 5. Merge (`merge.ts`)

- Cards that board at the same station and change at the same stop merge
  their last-ride lines ("347 > 24" + "347 > 608" = "347 > 24/608") when
  they arrive within 12 min of each other.
- A line is offered as a first ride on only one card per destination line
  (the cheaper one).

## 6. Remove (`rules.ts`)

Each rule asks one question about one card against the other cards. The
rules run in passes, in this order; a pass judges only the cards the earlier
passes kept. "Redundant" cards are only set aside: they still count as
other cards, and the floor below may bring them back.

| Pass | Rule | Removes a card that |
|---|---|---|
| 1 | unnamedRide | has a ride OTP couldn't match to the feed |
| 1 | longWalkDirect | is a direct line with a 25+ min walk (40+ in total), when anything else exists |
| 2 | pointlessMiddleRide | rides 3 min or less (under 600 m) between two other rides |
| 3 | absurdAccessWalk | walks 15+ min to the first stop, 12+ min more than the best |
| 4 | leavesTooLate | leaves 60-120 min after the soonest option (more slack when choice is thin) |
| 5 | walksFarMoreForNothing | is a direct line with a 15+ min walk, when another arrives 15 min earlier walking 8 min less |
| 5 | absurdWalk | has a 22+ min walk, when another arrives within 5 min with a 15 min shorter walk |
| 5 | slowerTwinInFamily (redundant) | arrives 12+ min after a sibling (same stations and main line) leaving within 20 min |
| 5 | farBehindBest (redundant) | arrives 35-50 min after another with no more transfers (not on intercity trips) |
| 6 | rideDirectThenTransfer (redundant) | boards only lines that go to the destination anyway, to save under 10 min |

Then a line that goes to the destination by itself is removed from transfer
cards' first ride. If fewer than 4 cards are left (6 on intercity trips,
40+ km), the best redundant ones come back unless a shown card beats them
outright. Finally the train routes collapse to one "רכבת" badge.

## 7. Rank (`rank.ts`)

By cost, then a nudge: a card with fewer transfers moves above a busier one
if it arrives at most 11 min later (14 min for a direct ride) and doesn't
walk much more. Cards that would look identical on screen are deduplicated.

## 8. Parallel lines (`parallel-lines.ts`)

OTP names one line per ride. For each bus ride on the remaining cards,
other lines that leave from the same pole (within 50 m), get off at the same
station, and run in the next hour are added (marked `source: "enriched"`).
Then the top 6 are sent.

## 9. Response (`response.ts`)

The JSON the iOS app decodes (`Plan.swift`). Only the shown cards'
itineraries are sent. Timetable-built rides get a real trip id and a map
line cut from the route's shape.

## Measuring a change

`quality/` checks 27 real trips against Moovit and Google (see its
README). December 2026: 46 nonsense cards of 108 and 39 of 52 routes both
apps agree on (raw OTP alone: 78 of 160 and 41 of 52). On those 27 trips the
rebuild shows the same cards as before it, in the same order, with the same
lines, stops and minute timings. Not the same: 9 of 202 per-line headways
(the rebuild looks one up for every shown line), the score of direct cards
of 3 min or less, and a few JSON fields (REBUILD.md). Every request logs one line with each step's time
and which rules removed how many cards.
