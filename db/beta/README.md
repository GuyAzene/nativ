# db/beta: MoT's future feed

MoT is moving to a new GTFS format (`Gtfs_10_days.zip`, with
`RouteNetworksByDate_10_Days.zip`). Its GTFS page says the new feed is for
development, testing and integration only, and must not be used to show
trips to the public until MoT says otherwise. Nativ uses the current feed
(`db/`, see `db/FEED.md`).

This folder keeps the work done on the new format on 2026-12-08, so Nativ
can switch when MoT announces it:

- `FEED.md`: the new format explained, and the problems found in it.
- `audit/`: MoT's V4 document checked page by page against the new feed.
- `load-raw.sh`, `clean.sql`, `build-clean.sh`, `check-clean.sql`,
  `test-clean.sh`: the same pipeline as `db/`, for the new format.
- `data/` (never committed): the new-format zips `load-raw.sh` downloads.

They work on their own database, `nativ_beta`, in the same Postgres, so
they can never touch the real data. `load-raw.sh` creates it the first time
it runs. Nothing is loaded now.

## Known to be wrong here (fix before switching)

- **Extra buses are not duplicates.** The rule `T4` deletes runs that leave
  at the same time as another of the same route. MoT's page 9 says these
  are separate vehicles on purpose (extra buses on busy days). They should
  be kept.
- **Rule ids are codes** (`N1`, `T4`, ...). The current pipeline names its
  rules in words; this one should too.
- **"Times are exact"** in `FEED.md` is wrong: MoT's page 14 says times
  after the first stop are estimated.
- **The new feed was stale** when checked: last published 2026-12-05, and
  its times have no seconds (99.88% are the current feed's times with the
  seconds cut off).
