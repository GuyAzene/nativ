# Nativ

A public transport app for Israel: a cleaner, faster Moovit.

It is being rebuilt from scratch (December 2026), one piece at a time, so
that every piece is understood and has a reason to exist. The old design
(OTP as the router, a curation layer on top, Dokploy hosting) is at the tag
`old-design`, kept only as a source of ideas.

## What's here

| Folder | What | Status |
|---|---|---|
| `compose.yml` | What runs, in Docker: the database and MOTIS (the API later). | Working |
| `db/` | The database: MoT's timetable in Postgres, loaded as is, then cleaned by named rules. Start with `db/README.md` and `db/FEED.md`. | Working |
| `motis/` | The journey search: MOTIS, one pinned build in Docker, built from MoT's feed and OpenStreetMap's streets. Start with `motis/README.md`. | Working |
| `plan/` | From two places and a time to a few cards: MOTIS's journeys, one change stop for each pair of buses, a pool of cards (each ride with every line that works and its times), then the choosing. Start with `plan/README.md`. | Working, no API yet |
| `scripts/refresh.sh` | The refresh: MoT's new feed, into the database, then into MOTIS. A bad feed leaves yesterday's data. | Working, run by hand |
| `quality/` | The route test: real trips compared with what Moovit and Google show (27 on 2026-12-09, 62 on 2026-12-14 with trains and light rail). | Working |
| `api/` | The API on guy-cloud, deployed by Dokploy. Today only live arrivals from MoT's SIRI service, which answers only from guy-cloud. Start with `api/README.md`. | Running on guy-cloud, at https://api.nativ-app.com |
| `apps/ios/` | The iPhone app (SwiftUI). | Unchanged |

## What comes next

The first milestone is routes that match Moovit and Google, measured with
`quality/`. MOTIS finds the journeys, walking on OpenStreetMap's streets,
and `plan/` makes the cards and chooses a few: on the test trips it is
level with the old system on routes (42 of 57 against 42) and better on the
rest (71% of cards also shown by Moovit or Google against 70%, no nonsense
card against 4, 93% of the lines on its cards listed by Moovit too against
89%, no route shown twice against 7). Next: an API for the app.

Routes use the static timetable only for now. The one live piece is
arrivals at a stop, passed through from MoT by `api/`. The Tel Aviv weekend
buses and fares come later.

## Run it

Needs Docker (OrbStack on Guy's Mac).

```sh
docker compose up -d --wait db   # start the database
db/load-raw.sh                   # download MoT's current feed and load it
db/build-clean.sh                # build the clean layer and check it (~1 min)
db/test-clean.sh                 # prove every cleaning rule works (~10 s)
motis/download-osm.sh            # download the street map (122 MB, once)
motis/build.sh                   # build MOTIS's data and start it, on 127.0.0.1:8090 (~15 s)

scripts/refresh.sh               # all of it again, with tomorrow's feed (~1.5 min)
docker compose ps                # what's running
```

The database and MOTIS restart on their own with OrbStack, so after the
first run there's nothing to start by hand.
