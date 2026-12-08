# motis: the journey search

[MOTIS](https://github.com/motis-project/motis) finds the journeys between
two places on MoT's timetable. Nativ runs it as is (one pinned release, in
Docker) and decides on top of it which journeys to show.

## Why MOTIS

Checked on 2026-12-08 (details in `quality/reports/2026-12-09.motis-*.md`):

- On the 27 test trips it finds 38 of the 56 routes Moovit and Google both
  show, with no choosing layer of ours on top. The old system (OTP plus
  months of curation) found 42.
- Timetable only, in Docker on this Mac: built from MoT's feed in 6 s, a
  156 MB data folder, about 410 MB of memory, 23 ms per search (72 ms at
  most).
- Independent comparisons found it faster and much lighter than
  OpenTripPlanner, with as good or better journeys.

What it doesn't do for us: it keeps every journey that is best on leaving
later, arriving earlier or changing less, so it returns trade-offs a rider
doesn't want, and drops routes that lose narrowly on all three. Choosing the
cards is Nativ's job.

## Files

| File | What it does |
|---|---|
| `config.yml` | MOTIS's settings, each with its reason. |
| `build.sh` | Builds MOTIS's data from MoT's feed, checks it (at least 99% of the runs loaded, a week ahead), swaps it in, restarts the server. If a check fails, the old data stays. |

The two MOTIS services are in `compose.yml` at the root: `motis` (the
server) and `motis-build` (the import, which `build.sh` runs). Both use the
same pinned image, `ghcr.io/motis-project/motis`, MOTIS's own.

On disk (never committed), in `data/motis/`: `current/` (what the server
reads), `old/` (the previous build, to go back by hand), `import.log`.

`scripts/refresh.sh` runs it after the database, with each new feed.

## Use it

    docker compose up -d --wait db   # if the database isn't running
    db/load-raw.sh                   # if there's no feed yet
    motis/build.sh                   # builds the data, starts the server

    curl 'http://127.0.0.1:8090/api/v6/plan?fromPlace=32.0888,34.7793&toPlace=32.1759,34.8378&time=2026-12-09T07:00:00Z&radius=1000'

- The API is described in MOTIS's
  [openapi.yaml](https://github.com/motis-project/motis/blob/v2.11.4/openapi.yaml)
  for the pinned version. Times come back in UTC.
- There's no street map yet, so a search from a point needs `radius`
  (meters): stops within it are reached by a straight-line walk at 1.5 m/s.
- `bun quality/src/motis.ts <label> radius=1000` scores it on the test trips.
- `docker compose logs motis` shows what the server said.

To go back to the previous build: `rm -rf data/motis/current && mv
data/motis/old data/motis/current && docker compose up -d --force-recreate motis`.

To move to a new MOTIS release: find its digest with
`docker buildx imagetools inspect ghcr.io/motis-project/motis:<version>`,
put the version and digest in `compose.yml`, then run `motis/build.sh`
(each release builds its own data).
