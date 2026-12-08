# Nativ

A public transport app for Israel: a cleaner, faster Moovit.

It is being rebuilt from scratch (December 2026), one piece at a time, so
that every piece is understood and has a reason to exist. The old design
(OTP as the router, a curation layer on top, Dokploy hosting) is on the
`main` branch, kept only as a source of ideas.

## What's here

| Folder | What | Status |
|---|---|---|
| `compose.yml` | What runs, in Docker: the database and MOTIS (the API later). | Working |
| `db/` | The database: MoT's timetable in Postgres, loaded as is, then cleaned by named rules. Start with `db/README.md` and `db/FEED.md`. | Working |
| `motis/` | The journey search: MOTIS, one pinned release in Docker, built from MoT's feed. Start with `motis/README.md`. | Working, timetable only |
| `scripts/refresh.sh` | The refresh: MoT's new feed, into the database, then into MOTIS. A bad feed leaves yesterday's data. | Working, run by hand |
| `scripts/launchd.sh` | Runs the refresh every night at 04:00 on this Mac. | Written, not installed |
| `quality/` | The route test: 27 real trips compared with what Moovit and Google show. | Working |
| `apps/ios/` | The iPhone app (SwiftUI). | Unchanged |
| `data/` | Downloads and built data. Never committed. | |

## What comes next

The first milestone is routes that match Moovit and Google, measured with
`quality/`. MOTIS finds the journeys; next it gets a street map for walking,
and then Nativ decides which journeys become cards.

Static timetable only for now. Live data, the Tel Aviv weekend buses and
fares come later.

## Run it

Needs Docker (OrbStack on Guy's Mac).

```sh
docker compose up -d --wait db   # start the database
db/load-raw.sh                   # download MoT's current feed and load it
db/build-clean.sh                # build the clean layer and check it (~1 min)
db/test-clean.sh                 # prove every cleaning rule works (~10 s)
motis/build.sh                   # build MOTIS's data and start it, on 127.0.0.1:8090 (~10 s)

scripts/refresh.sh               # all of it again, with tomorrow's feed (~1.5 min)
docker compose ps                # what's running
```

The database and MOTIS restart on their own with OrbStack, so after the
first run there's nothing to start by hand.
