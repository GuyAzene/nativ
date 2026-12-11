# db: the new Nativ database

Built from scratch, one piece at a time. Every table here needs a reason
that fits in one sentence. The old database code (`infra/postgres` at the
tag `old-design`) is only a source of ideas.

It runs as the `db` service in `compose.yml` at the root: one plain
Postgres 18 called `nativ-db`, on port 5433, reachable from this Mac only.
The old stack uses port 5432, so the two never meet.

## Files

- `load-raw.sh`: downloads MoT's current feed (`israel-public-transportation.zip`,
  republished every night) into `data/current/` and loads every file into the
  `raw` schema, exactly as shipped. About 20 seconds after the download.
- `data/` (never committed): the feed `load-raw.sh` downloads, unpacked in
  `current/feed/`; MOTIS builds from the same zip. Also `next/`, the feed
  published 2026-12-10, downloaded but not loaded, and MoT's other files from
  2026-12-08 (fares, zones, Rav-Kav charging points, line clusters, the
  dates of each trip).
- `clean.sql`: builds the `clean` schema from `raw` by a list of named rules,
  each from the GTFS standard or MoT's document. One transaction, about a
  minute.
- `build-clean.sh`: runs `clean.sql`, then `check-clean.sql`.
- `check-clean.sql`: prints what every rule touched and checks the result
  (the numbers that must be 0 are 0).
- `test-clean.sh`: breaks a small copy of the feed on purpose, one fault per
  rule, and checks that each rule catches its fault. About 10 seconds.
- `FEED.md`: which of MoT's two feeds Nativ uses and why, how the files fit
  together, and what's wrong in the data. Read this first.
- `beta/`: the same pipeline for MoT's future feed, which MoT says is for
  testing only. Kept for the switch; see `beta/README.md`.

## Use it

    docker compose up -d --wait db
    db/load-raw.sh
    db/build-clean.sh
    docker exec -it nativ-db psql -U nativ -d nativ

## What's in it

| Tables | What they are | Why they're here |
|---|---|---|
| `raw.*` (10 tables) | MoT's current GTFS feed, one table per file, every column text. | So we can see exactly what MoT gives us before deciding anything. |
| `clean.rules` | The rules the clean layer follows, by name, where each comes from, and how many rows each touched in the last build. | So every change to MoT's data is written down and counted, not hidden in code. |
| `clean.agencies` | Operators (Egged, Dan, Israel Railways). | Cards show who runs the ride. |
| `clean.stops` | Every place to board: stops, stations and their platforms, with coordinates. | Routing starts and ends at stops, and walking is measured between them. |
| `clean.routes` | One row per route: its sign, mode, and its line (catalog code, direction, alternative). | The router and the cards name lines by route, never by the number on the bus. |
| `clean.service_days` | Every day each service runs, worked out from MoT's date ranges and weekdays. | The router loads one day's runs at a time. |
| `clean.trips` | One row per run of a vehicle, with its route and service. | Which runs exist, and through the service, on which days. |
| `clean.stop_times` | Each run's stops in order, times in seconds after midnight of the day the run starts, and whether riders may board or get off there. Indexed by stop and departure time. | This is the timetable the router searches. The cards read from it which lines work for each ride, their times, and where two buses can change (`plan/src/timetable.ts`). |
