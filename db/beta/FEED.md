# MoT's future feed, in plain words

**Beta.** This describes MoT's new format, which MoT says is for testing
only. Nativ uses the current feed: see `db/FEED.md` and `db/beta/README.md`.
Parts below about which feed to load were written before MoT's statement
was read, and no longer hold.

Everything Nativ knows about the timetable comes from the Ministry of
Transport (MoT). This page explains what they publish and how the pieces fit,
based on their document "GTFS - Developer Information V4" (updated
2026-09-09, 33 pages) and checked against the real data. The page-by-page
check is in `audit/2026-12-08-mot-doc-v4.md`.

## What MoT publishes

Everything is at https://gtfs.mot.gov.il/gtfsfiles/.

| File | What it is | Do we load it? |
|---|---|---|
| `Gtfs_10_days.zip` | The timetable, in MoT's **new** format: 13 files, 10 days. | Yes |
| `RouteNetworksByDate_10_Days.zip` | For each bus route: its line number, direction, alternative, network and whether it's urban, regional or intercity. | Yes |
| `israel-public-transportation.zip` | The same timetable in the **old** format. MoT will retire it, then reuse its name for the new format (with notice). | No |
| `TripIdToDate.zip`, `ClusterToLine.zip` | Companions of the old format. | No |
| `tariff_2022.zip`, `Tariff.zip`, `zones_2022.zip` | Fares and fare zones. | Not yet. Nothing needs fares yet. |
| `ChargingRavKav.zip` | Where to top up a Rav-Kav. | No |

Why the new format: it's the one MoT documents, and the old one is going
away. It's also simpler to understand, because each trip is listed once per
day it runs.

## How the files fit together

```
agency ── routes ── trips ── stop_times ── stops
             │        │                      │
             │        ├── calendar_dates     └── stops (station, for platforms)
             │        └── shapes
             └── route_networks_by_date ── networks
```

- **agency**: the 36 operators (Egged, Dan, Israel Railways, ...).
- **routes**: one row per route. For buses, a route is one line, in one
  direction, in one variant ("alternative"). Line 92 in Haifa, going one
  way, is one route_id. For trains, a route is every train that stops at
  exactly the same stations.
- **trips**: one row per vehicle run, **per day**. The same 08:00 bus on
  Monday and Tuesday has two different trip_ids. 1.07M trips over 10 days.
- **calendar_dates**: just the 10 dates. A trip's service_id **is** its
  date (`20261208`).
- **stop_times**: every stop of every trip, with its time. 38.9M rows,
  the bulk of the feed.
- **stops**: 31,003 places to board. 224 of them are stations (central bus
  stations, terminals). 772 stops are platforms inside a station and point
  to it (`parent_station`).
- **shapes**: the path a bus draws on the map. Trains have none.
- **route_networks_by_date**: the line catalog. Gives each bus route its
  catalog code (מק"ט, 5 digits: line 92 in Haifa is 12092, in Netanya
  23092), its MoT direction (1 there, 2 back, 3 circular), its alternative,
  and its type: urban, regional or intercity. Trains aren't in it.
- **translations**: English and Arabic names for stops, routes, trips and
  operators.
- **fare_rules**, **fare_attributes**, **networks**, **levels**,
  **feed_info**: fares, network names, station floors, and the feed's own
  dates.

## Rules worth knowing

- **A line is not its number.** route_short_name is the sign on the bus
  ("92", "35א"). The same sign belongs to many unrelated routes. A route is
  identified by route_id. Routes of the same line share a catalog code.
- **The service day runs 04:00 to 03:59.** A bus at 01:30 on Tuesday night
  belongs to Tuesday and is written `25:30:00`. Buses start between 04:00
  and 27:59. Light rail, the cable car and the Carmelit work the same way.
- **Trains are different:** their day is the calendar day. A train at 00:30
  belongs to that date and is written `00:30:00`. Only a train that crosses
  midnight goes past 24:00.
- **Direction:** direction_id 0 means MoT direction 1 (there) or 3
  (circular), and 1 means MoT direction 2 (back).
- **Not every stop lets you on or off.** pickup_type and drop_off_type
  say when you can't board (1), can't get off (1), have to call (2), or
  have to tell the driver (3).
- **Times after the first stop are estimated** from the first (MoT doc
  p14), and written in whole minutes.

## How the files are written

- Commas between fields, CRLF line endings, UTF-8.
- No field is ever quoted, and no field contains a comma. A quote mark is
  part of the name (ראשל"צ, "Yes Planet"), so it must be read as text, not
  as CSV quoting.
- The document says files start with a byte-order mark. The GTFS files
  don't; the fare and Rav-Kav files do.

## Problems in the data (as of 2026-12-08)

These are places where MoT's data is wrong or breaks its own document, and
that matter to Nativ. `raw` keeps them exactly as shipped. The clean layer
(`clean.sql`) doesn't fix them one by one: it applies general rules, listed
in the table `clean.rules`, and each problem below falls under one of them.
Each build counts how many rows every rule touched, so a new problem of a
known kind is handled and counted without new code.

| # | Problem | Rule | How the clean layer handles it |
|---|---|---|---|
| 1 | **Trains say you can get off anywhere.** All 127 train routes have `continuous_drop_off = 0`, "get off at any point along the track". The document reserves that for taxis. | T8 | Continuous pickup and drop-off are left out. Nativ boards and alights only at stops. |
| 2 | **Duplicate trips.** About 900 bus trips a day (1,253 on Friday) are exact copies of another trip: same route, date, headsign, stops and times. Route 28509 has 119 trips on Dec 8 but only 74 departures. | T4 | One copy is kept (the lowest trip_id). 7,239 copies dropped. |
| 3 | **Doubled quote marks** in route names and headsigns: `א""ת` means `א"ת`. 37,832 headsigns and 807 route names. | N1 | Replaced with single ones. |
| 4 | **Buses that stop at a whole station.** 58 stations are used as a stop directly (72,544 stop times) instead of one of their platforms. GTFS doesn't allow it. | none | Nothing to fix: a station is boardable like any stop. |
| 5 | **Time going backwards.** In 220 runs of two routes (952 in Jerusalem, 2 at Sheba hospital), the bus reaches a stop 1 to 3 minutes before it left the previous one. | T6 | The time is moved forward to the previous departure (259 stop times). The runs are kept. |
| 6 | **The operator changes inside the feed, but routes.txt doesn't say.** Lines 19 and 38 move from Dan to Superbus on Dec 11; routes.txt says Dan for all 10 days. Only the line catalog has the change, with dates. | T5 | Each trip gets the operator from the catalog for its date. |
| 7 | **Freshness.** The new-format file was last published 2026-12-05, while the old one is published every night. | none | Not a clean-layer fix. `load-raw.sh` prints the publish time and the feed's dates. Watch it. |
