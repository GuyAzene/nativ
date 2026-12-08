# MoT's feed, in plain words

Everything Nativ knows about the timetable comes from the Ministry of
Transport (MoT). This page explains which feed Nativ uses, how its files fit
together, and what's wrong in the data, checked against the real files.

## Which feed, and why

MoT is moving to a new GTFS format. Until it's done, it publishes two feeds
at https://gtfs.mot.gov.il/gtfsfiles/, and its GTFS page
(https://www.gov.il/he/pages/gtfs_general_transit_feed_specifications) says
which one to use:

| File | What MoT says | Nativ |
|---|---|---|
| `israel-public-transportation.zip` | The current feed: the official, reliable and complete source. Use only this one for production and public apps, until further notice. Republished every night. | **`db/`** |
| `Gtfs_10_days.zip` (with `RouteNetworksByDate_10_Days.zip`) | The future feed, in the new format, still in a run-in phase: for development, testing and integration only. Not final; don't use it to show trips to the public. | `db/beta/`, ready for the switch |

We checked the difference on Wednesday Dec 9. For 99.88% of stop times, the
future feed is the current one with the seconds cut off (07:26:59 becomes
07:26), and it was last published Dec 5, so 48 routes still had their old
timetable.

MoT's only document, "GTFS - Developer Information V4" (on that page),
describes the future format. Where it covers what both feeds share (stops,
routes, modes, boarding, how times are estimated), the clean layer's rules
cite it. For the rest they follow the GTFS standard.

Other files on the server, not loaded: `TripIdToDate.zip` and
`ClusterToLine.zip` (companions for live data), `tariff_2022.zip`,
`Tariff.zip` and `zones_2022.zip` (fares, for later), `ChargingRavKav.zip`
(where to top up a Rav-Kav).

## How the files fit together

```
agency ── routes ── trips ── stop_times ── stops
                      │                      │
                      ├── calendar           └── stops (station, for platforms)
                      └── shapes
```

One run of line 952 in Jerusalem, followed through the files:

```
agency.txt     3,אגד,http://www.egged.co.il,Asia/Jerusalem,he,2800,
routes.txt     19142,3,952,ז'בוטינסקי/שלום עליכם-ירושלים<->מכללה לבנות ירושלים/דובדבני-ירושלים-1#,11952-1-#,3,FF9933
trips.txt      19142,5852,24680439_121226,מכללה לבנות,0,126124,1
calendar.txt   5852,1,1,1,1,1,0,0,20261212,20270107
stop_times.txt 24680439_121226,07:25:00,07:25:00,9422,1,0,1,0
               24680439_121226,07:26:29,07:26:29,9419,2,0,0,345
               ...
stops.txt      9422,1075,ז'בוטינסקי/שלום עליכם,רחוב: זאב ז'בוטינסקי 4 עיר: ירושלים ...,31.771351,35.222141,0,,1075
```

Read it as: Egged (operator 3) runs route 19142, sign "952", catalog code
11952, direction 1, main alternative (`11952-1-#`). Run `24680439_121226`
goes to מכללה לבנות. It runs on service 5852: Sunday to Thursday, from
Dec 12 to Jan 7. It leaves stop 9422 (code 1075 on the sign) at 07:25:00,
where riders can board but not get off (pickup 0, drop-off 1).

- **agency**: the 36 operators.
- **routes**: 7,790 routes. For buses, a route is one line, in one
  direction, in one alternative. For trains, it's every train that stops at
  exactly the same stations (1,083 of them).
- **trips**: 359,296 runs. A run is listed once, with the service that says
  on which days it runs.
- **calendar**: 38,354 services. Each is a date range plus the weekdays it
  runs in that range.
- **stop_times**: every stop of every run, with its time. 13.6M rows.
- **stops**: 35,392 places to board. 238 are stations (central bus
  stations, terminals); 1,090 are platforms inside a station.
- **shapes**: the path a vehicle draws on the map, 7.3M points.
- **translations**: English and Arabic names, keyed by the Hebrew text.
- **fare_rules**, **fare_attributes**: fares, for later.

## Rules worth knowing

- **A line is not its number.** route_short_name is the sign on the bus
  ("952", "35א"), and the same sign belongs to many unrelated routes. A
  route is identified by route_id. Routes of one line share a catalog code
  (מק"ט), which is in route_desc: `11952-1-#` is catalog code 11952,
  direction 1 (there; 2 is back, 3 circular), alternative `#` (the main
  one). Trains have no sign and no catalog code.
- **The day is the calendar day.** Every run starts between 00:00 and
  23:59 of the day it runs. A run that crosses midnight goes past 24:00
  (`24:20:00`) on the same run. (The future feed uses a 04:00 to 03:59 bus
  day instead.)
- **Times are to the second, and estimated.** Only the first stop's time is
  planned; the rest are estimated from it (MoT doc p14). So two stops can
  be a few seconds out of order.
- **trip_id ends in a date**: `24680439_121226` belongs to a service that
  starts Dec 12, 2026 (true for 99.4% of runs). Nativ doesn't rely on it.
- **Modes** (route_type): 0 light rail, 2 train, 3 bus, 5 cable car and
  Carmelit, 8 shared taxi, 715 bus on demand.
- **Not every stop lets you on or off.** pickup_type and drop_off_type are
  0 (yes) or 1 (no) in this feed. First stops are board-only, last stops
  get-off-only.

## How the files are written

- Commas between fields, CRLF line endings, UTF-8 with a byte-order mark.
- No field is ever quoted, and no field contains a comma. A quote mark is
  part of the name (ראשל"צ), so it must be read as text, not as CSV quoting.

## Problems in the data (as of 2026-12-08)

`raw` keeps them exactly as shipped. The clean layer (`clean.sql`) doesn't
fix them one by one: it applies general rules, listed by name in the table
`clean.rules`, and counts what each rule touched in every build.

| Problem | Rule | What the clean layer does |
|---|---|---|
| **The abbreviation mark is written two ways.** Stop names write `בי''ח` (two apostrophes, 2,653 stops), headsigns mostly `ראשל"צ` (a quote mark). Riders searching for one won't find the other. | `names_tidy` | Writes it with a quote mark everywhere. 4,756 names, with the extra spaces the same rule removes. |
| **Stops a few seconds out of order.** On 7 routes (189, 619, 134 and 133 around Jerusalem, 2 at Sheba, 952), a stop's estimated time is up to 40 seconds before the vehicle left the previous stop. | `early_by_seconds` | Moves it to the previous departure. 739 stop times. A stop a minute or more early would drop the run (`early_by_minutes`); none are. |
| **Services that never run.** 2,229 services have no running day inside their date range (288 have no weekday at all). | `service_runs` | Reported only. Their runs are kept but never run. |
| **Buses that stop at a whole station.** 58 stations are used directly as a stop (28,857 stop times) instead of one of their platforms. | none | Nothing to fix: a station is boardable like any stop. |
| **The two feeds disagree on an operator.** Lines 19 and 38 are Dan through Jan 7 here; the future feed moves them to Superbus on Dec 11. | none | Nativ shows what the official feed says (Dan). Watch it after Dec 11. |
