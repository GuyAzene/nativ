# Backlog

Known problems and deferred work, one line each. The December 2026 rebuild
only removed dead weight and kept the cards `/plan` shows the same as before
(exceptions in REBUILD.md), so everything below still behaves as it did on
main.

## Routing (`/plan`)

- Guy's decision: later departures of a route already shown belong on the same card (headway, variants, the live board), never as their own card; curation and the floor must follow it.
- Weekends get no headway and no bundles: `route_headway` names its rows `fri`/`sat`, the API asks for `friday`/`saturday`. Pick one vocabulary.
- `headway.sql` needs 3 departures in an hour bucket, so lines every 30 min or rarer have no headway and fall back to the 15 min default.
- Headways mix every calendar service running in the bucket, so they come out too short (line 18: 120 s).
- A change of trains is dropped as "same line twice" because every train is named "רכבת"; compare by route_id instead.
- Bundles see single poles, not stations: `route_stop_seq` is built before poles are grouped. Grouping first would merge more feeders (19/31/33/531 at Reichman) but changes the cards, so measure it first.
- The floor can drop real choices: a removed card should come back when its main ride offers a route_id or mode the shown cards lack and it arrives within about 15 min of the best one (Be'er Sheva 370 beside the 08:34 train, Petah Tikva 50 > 42, Eilat 10:24).
- Petah Tikva: the direct light rail (OTP returns it arriving 09:51, both reference apps show it) is removed somewhere in curation; find where with a per-card replay.
- Record, per removed card, the rule that removed it and the surviving card it was compared with (opt-in, under the request id).
- `mergeLastRides` merges two cards whose final stops differ and can drop a feeder line; merge only when the final stops match and every feeder route_id stays.
- Card dedupe compares the lowest badge only; compare the full line set of every ride (24/25 > 347 and 24/126 > 347 are two cards).
- Keep every route_id under a badge (the app uses them for live departures).
- `rideDirectThenTransfer` compares against the best direct of any line; compare only with directs that carry one of this card's own boarding lines.
- Arrive-by is honoured by OTP only: put `arriveBy` on the plan context, enforce the deadline (final walk included) on every candidate, skip forward-only recovery until it supports it.
- The phone re-sorts by score and picks Best and Recommended by lowest score, undoing the server's order; follow server order. The score sent is the pre-enrichment cost; name it so.
- Direct and bundle cards send "any trip of the route" as their trip id; send the matched trip ids (the app anchors the stop list on them), or omit when unknown.
- Bundle queries: `Promise.race` does not cancel them and up to 16 can share a pool of 12; bound them and count timeouts apart from "no service".
- Use route_id instead of the line number in `direct.ts` and `directLinesOf`; say in `types.ts` where the display number is used on purpose.
- Tel Aviv weekend lines are in Postgres but not in OTP's graph (main's loader loaded none; this one loads 36 routes). Putting them in the graph needs feed-aware id translation for stops and routes (21 of 36 route ids collide with national ones).
- Direct cards now get the short-ride penalty like every other card (main's direct cost lacked it); it only matters for rides of 3 min or less.
- Readability left over: name the remaining bare thresholds (250 m, `>= 6`, the shared `MIN_ACCESS_SEC`), explain what each transfer value answers, break up `bundles.ts`, simplify the `rank.ts` promotion loop, replace the synthetic "Destination" labels.
- `index.ts`: list the real step order in the header and make line tidying one named step after the rules.
- `/plan` request line: add from, to, time and arriveBy; give field-level reasons on a 400; validate `LOG_LEVEL`.

## Infra (nightly, hosting, the other endpoints, the app)

- `/stops/:id/upcoming` (`routes/stops.ts`) is one 440-line handler; split it into named steps like `/plan`.
- iOS: `PlanLeg` decodes `intermediate_stops`, `realtime`, `scheduled_start_time` and `scheduled_end_time`, which the server never sends, so the live plan-leg row in `TripCardView` never runs; prune it with its fixture-only checks (needs an Xcode build).
- `shape_geom` has two GiST indexes; drop them only after EXPLAIN shows no query uses them.

- A failed nightly has no way back: record the last good database dump and the serving graph, jar and configs under one recovery id, keep `graph.obj.prev`, and add one restore command (with a drill) to OPERATIONS.md.
- Validate the national feed on its own, before the Tel Aviv merge (today the weekend calendar can hide the national expiry warning).
- Check free memory before `load-feed.sh`, and measure the 12 GB host figures under a real nightly.
- The OTP 2.6 graph build needs a 10 GB heap (11.2 GB peak; 8 GB runs out), which only fits on the 12 GB host with OTP stopped.
- Load into a side schema and promote after validation, so a bad feed never replaces a good one.
- Stream step output to the log while a step runs (today it prints when the step ends).
- Settings: `API_HOST_BIND`, `API_HOST_PORT`, `PG_HOST_PORT`, `OTP2_HOST_PORT` are read by the root `compose.override.yml`, not by `infra/api/.env`; document them in one place.
- `il_holidays` is never filled, so holidays are labelled by day of the week in the ETA model.
- `make refresh`: run load and build in sequence inside the recipe so `make -j` cannot overlap them.
- `gtfs_load.sql` hides a byte-order mark inside a string literal; write `chr(65279)`.
- Split `bundles.sql` into the lookup and the trip builder.
- `nativ-ops.sh`: one case block; give backup and health a log file. Keep or delete the SSH forced-command support (asked Guy).
- Docs: the command that builds `nativ-ops:latest`, where logs live on the server, which old server folders are safe to delete, one "how to rotate a secret" list.
- Rotate `data/logs`; pass `OTP_VOLUME` explicitly instead of guessing; one shared checksum helper in `build-graph.sh`.

## Quality harness (`quality/`)

- Record HTTP and GraphQL errors and missing rows as errors, not empty results, and refuse incomplete comparisons.
- "Agreed route": intersect the Moovit and Google line sets on each bus leg (Haifa to Nahariya credits 136 > 272 when Google shows only 271).
- Count cards per trip and flag every trip that lost cards or distinct choices; `compare.ts` calls fewer cards "better". Don't count a missing later departure as lost while its route is shown.
- Penalize a choice both reference apps show that Nativ lacks.
- Until the above land, the nonsense count is not evidence for any rule (the old `extraTransferNotEarned` copied the nonsense test).
- `trips.json` is one Thursday; add Friday and Saturday trips, one with a real headway and a bundle.
- Document how long a capture stays comparable and how to keep one alive (frozen feed and graph, or recapture old API, new API and references together).
- `bun test` for the rules and merges, one case per rule plus the reproductions in this list; one NativCoreCheck fixture for server order.
- Tidy: name the rule thresholds in `nonsense.ts`, one logo table, one mode table, no nested ternary in `compare.ts`, run outputs outside committed folders.

## Versions

- Upgrades are on branch `GuyAzene/nativ-upgrades`: Postgres 19 + PostGIS 3.7, OTP 2.10 (`otp-shaded`, builds with a 7 GB heap). Verify the queries and the quality corpus before merging.
- Refresh `docker:27-cli` in `ops.Dockerfile` and pin `cloudflared` (it is `:latest`).
