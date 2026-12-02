# Architecture

What the pieces are and why they are that way. For running them, see
OPERATIONS.md; for how `/plan` chooses trips, ROUTING.md.

## The pieces

| Piece | Runs as | Holds |
|---|---|---|
| Postgres + PostGIS | container `nativ-pg` | The MoT feed (national + Tel Aviv weekend), shapes, headways, bundles, the archive of live vehicle positions |
| OTP (OpenTripPlanner 2) | container `nativ-otp2` | A routing graph built from the same feed plus OpenStreetMap |
| API (Bun + Hono + Zod) | container `nativ-api` | Nothing; stateless |
| iOS app (SwiftUI, MapKit) | phones | Nothing on the server; place search runs on the device |
| Cloudflare tunnel | Dokploy app `nativ-cloudflared` | Makes the API public without an open port |

The API talks to Postgres and OTP by container name. Locally all three are
one compose project (`make up`); in production they are two Dokploy apps
(data and API) on a shared Docker network.

## Data flow

**Nightly**, 23:30 Israel time (`infra/dokploy/nightly.sh`):

1. back up the database
2. `load-feed.sh`: download the national feed and the Tel Aviv weekend
   (Busofash) feed, load them, merge Tel Aviv into the national tables,
   rebuild the derived tables, validate. A broken feed stops the run here.
3. `build-graph.sh`: build OTP's graph from the same national zip, swap it
   in, wait until OTP answers. The Tel Aviv weekend lines are in Postgres
   only: departure boards and line pages show them, and `/plan` can find a
   one-seat ride on one, but OTP never routes on them (docs/BACKLOG.md).
4. warm the caches, check `/plan` end to end

The feed and the graph always come from the same download. A graph built
from an older feed would hand out trip ids the database no longer has. The
MoT feed is only valid about 10 days ahead, so a stalled nightly shows up as
empty results about a week later.

**Per request:**

- `POST /plan`: OTP itineraries, then the curation pass in the API
  (ROUTING.md), then stop and line details from Postgres.
- `GET /stops/:id/upcoming`: the schedule from Postgres, overlaid with a
  live SIRI StopMonitoring query for that stop (cached about 10 s). For buses
  with a GPS fix, the arrival time is computed from the vehicle's position on
  its route shape (`rt_board_eta` in Postgres), not taken from MoT's own
  estimate, which lags.
- `GET /lines/vehicles`: filtered from a full-system SIRI snapshot that a
  background poller keeps warm (every 15 s; MoT refreshes about every 30 s).
  Each snapshot is also archived (`veh_obs`); the nightly turns that into
  observed travel times per road segment, which sharpen the position ETAs.

## Decisions and why

- **OTP2 is the only router.** MOTIS ran beside it for a while and was
  removed in June 2026: one engine, one graph, and the curation is tuned
  against OTP. Navitia was rejected early (five services to run).
- **The API reads SIRI directly.** An earlier bridge turned SIRI into
  GTFS-Realtime for a routing engine; it added a hop and a service and was
  retired. SIRI access is IP-locked to the production host, so realtime can
  only be tested there. MoT's TLS chain is incomplete; the missing
  intermediate certificate is vendored in `apps/api/certs/`.
- **Postgres image**: the official `postgres` image plus PostGIS from apt,
  because `postgis/postgis` has no ARM64 build and both hosts are ARM64.
- **Named volumes, not bind mounts**, for database and graph: no host user id
  mismatches, and Dokploy manages them.
- **The feed is replaced wholesale each night** (drop, create, bulk load). It
  takes about a minute and nothing depends on row identity across nights.
- **Hand-written SQL, no ORM.** The queries are spatial and time-window
  heavy; an ORM would hide exactly the part that needs tuning.
- **No monorepo tool.** The API has its own Bun lockfile and the iOS code is
  a SwiftPM package; there is nothing for a workspace tool to link.
- **Secrets in Infisical, config in `.env`** (SECRETS.md).
- **User accounts** (Better Auth + Convex) are planned but not built; the app
  has no login in v1. An unused Convex scaffold was removed in the December
  2026 rebuild and can be recovered from git.

## Known gaps

- **Nightly downtime.** The database is reloaded in place (about a minute of
  slow or failing queries) and, on a 12 GB host, OTP is stopped while the
  graph builds (a few minutes) because both don't fit in memory at once.
  Fixes, when real users notice: load into a side schema and rename; build
  the graph on another machine.
- **English and Arabic names**: MoT ships `translations.txt` in an old
  format; not loaded yet.
- **Walking network**: plain OpenStreetMap. Missing crossings make OTP send
  people on detours; the API patches the worst ones (ROUTING.md).
