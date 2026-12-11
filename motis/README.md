# motis: the journey search

[MOTIS](https://github.com/motis-project/motis) finds the journeys between
two places on MoT's timetable. Nativ runs it as is (one pinned build, in
Docker) and decides on top of it which journeys to show.

## Why MOTIS

Checked on 2026-12-08 (details in `quality/reports/2026-12-09.motis-*.md`):

- On the 27 test trips it finds 38 of the 56 routes Moovit and Google both
  show, with no choosing layer of ours on top. The old system (OTP plus
  months of curation) found 42.
- In Docker on this Mac, with the street map: built in 9 s, a 319 MB data
  folder, about 505 MB of memory while serving, 20 ms per search (52 ms at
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
| `download-osm.sh` | Downloads the street map, OpenStreetMap's Israel and Palestine extract (122 MB), checked against its checksum. Run by hand when we want a newer map. |
| `build.sh` | Builds MOTIS's data from MoT's feed, checks it (at least 99% of the runs loaded, a week ahead), swaps it in, restarts the server. If a check fails, the old data stays. |

The two MOTIS services are in `compose.yml` at the root: `motis` (the
server) and `motis-build` (the import, which `build.sh` runs). Both use the
same pinned image, `ghcr.io/motis-project/motis`, MOTIS's own.

The image is not a release but MOTIS's main branch as built on 2026-12-07
(commit `35b4b09`). The last release, 2.11.4, never lets a walk use a trunk
road, and many city main roads in Israel are mapped as trunk (Derech
HaAtzmaut by Haifa Center station, HaHagana in Tel Aviv). A crosswalk
across one then leads nowhere: from Haifa Center's platform to the city
side was 4.9 km (69 min) instead of 741 m (11 min). The main branch walks
trunk roads with a sidewalk normally, and trunk roads without one at double
cost, so only when there's no other way. Freeways stay closed. That moved
the test from 36 to 37 of 56 agreed routes
(`quality/reports/2026-12-09.compare.motis-osm-vs-motis-edge.md`). On the
2026-12-14 set (62 trips) it is 86 of 132 against 2.11.4's 84, the gain
again on Jabotinsky to Haifa port
(`quality/reports/2026-12-14.compare.motis-2.11.4-osm-vs-motis-edge.md`).

On disk, in `motis/data/` (never committed): `osm/` (the street map),
`current/` (what the server reads), `old/` (the previous build, to go back
by hand), `import.log`, and `test/` (builds tried in the route research).
The feed comes from `db/data/current/`, where `db/load-raw.sh` puts it.

`scripts/refresh.sh` runs it after the database, with each new feed.

## Use it

    docker compose up -d --wait db   # if the database isn't running
    db/load-raw.sh                   # if there's no feed yet
    motis/download-osm.sh            # if there's no street map yet
    motis/build.sh                   # builds the data, starts the server

    curl 'http://127.0.0.1:8090/api/v6/plan?fromPlace=32.0888,34.7793&toPlace=32.1759,34.8378&time=2026-12-09T07:00:00Z&useRoutedTransfers=true&maxPreTransitTime=1200&maxPostTransitTime=1200'

- The API is described in MOTIS's
  [openapi.yaml](https://github.com/motis-project/motis/blob/35b4b090aa/openapi.yaml)
  for the pinned build. Times come back in UTC.
- Nativ's searches, each option with its reason, are in
  `plan/src/search.ts`. Two options matter most:
  `useRoutedTransfers=true` (without it, changes between stops are straight
  lines of at most 100 m, and real ones disappear, like a bus on Namir to Tel
  Aviv Center station), and 20-minute walks at both ends.
- `bun quality/src/motis.ts <label>` scores MOTIS alone on the test trips,
  `bun quality/src/cards.ts <label>` scores Nativ's cards (`plan/`).
- `docker compose logs motis` shows what the server said.

Walking limits. A change between two stops can be a walk of up to 15
minutes (`max_footpath_length` in `config.yml`, MOTIS's default). The walk
to the first stop and from the last one is set per search: MOTIS's default
is 15 minutes, and Nativ asks for 20 (`maxPreTransitTime` and
`maxPostTransitTime`, in seconds). At 15, buses 605 and 611 from Netanya
dropped out, because the walk from the Sira interchange stop to Herzliya
Pituah is 18 minutes, though Moovit and Google show them. At 20 the test
finds 38 of 56 agreed routes instead of 37
(`quality/reports/2026-12-09.compare.motis-edge-vs-motis-edge-walk20.md`).
On the 2026-12-14 set it finds 89 of 132 instead of 86, Netanya to Herzliya
Pituah again among them
(`quality/reports/2026-12-14.compare.motis-edge-vs-motis-edge-walk20.md`).

To go back to the previous build (only while the image is the same, since
each MOTIS version reads only its own data): `rm -rf motis/data/current &&
mv motis/data/old motis/data/current && docker compose up -d --force-recreate motis`.

To move to a MOTIS release: find its digest with
`docker buildx imagetools inspect ghcr.io/motis-project/motis:<version>`,
put the version and digest in `compose.yml`, then run `motis/build.sh` and
the test trips. Move as soon as a release after 2.11.4 has the trunk road
fix, and drop this note.
