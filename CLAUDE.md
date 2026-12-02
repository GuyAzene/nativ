# Nativ: notes for Claude Code

A public transport app for Israel (a cleaner, faster Moovit). Solo project.
Read README.md for the map of the repo; this file is the rules.

## The system in one breath

The iOS app (`apps/ios`, SwiftUI) calls the API (`apps/api`, Bun + Hono + Zod).
`POST /plan` asks OTP (OpenTripPlanner 2, the only router) for itineraries,
then curates them into at most 6 cards (explained in `docs/ROUTING.md`).
Stops and lines come from Postgres + PostGIS. Live departures and vehicle
positions come straight from MoT SIRI (`src/siri.ts`).
Every night `infra/dokploy/nightly.sh` reloads the feed
(`infra/postgres/load-feed.sh`) and rebuilds OTP's graph from the same feed
(`infra/otp2/build-graph.sh`).

## Rules

- **Secrets.** Never read, print or copy a real `.env`, `infra/.infisical-auth.env`
  or `*.env.bak`. Only `*.env.example` files are committed. See docs/SECRETS.md.
- **Never commit** `.env`, `data/`, `pgdata/`, feed zips, graph files, jars or logs.
- **One router.** OTP2 only. MOTIS was removed (June 2026); don't bring back a
  second engine, a server-side geocoder (the app uses MapKit search) or the old
  SIRI to GTFS-RT bridge (the API reads SIRI directly).
- **Keep the JSON stable.** The iOS app decodes `/plan`, `/stops` and `/lines`
  (`apps/ios/NativCore/Sources/NativCore/Models/`). If you change a response,
  change NativCore in the same commit and run `swift run NativCoreCheck`.
- **Lines are identified by route_id, never by the number on the bus.** The
  same short name ("32") belongs to dozens of unrelated routes.
- **SQL**: hand-written, parameterized (`bun:sql` tagged templates). No ORM.
  Time any new query with `EXPLAIN (ANALYZE, BUFFERS)`: a bad plan once made
  `/plan` take 36 s. With `bun:sql`, pass lists as `IN ${sql(array)}`; JS
  arrays do not bind reliably as Postgres arrays.
- **No `DATABASE_URL`.** Random passwords break URL parsing; the API takes
  `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER` and `POSTGRES_PASSWORD`.
- **No new infrastructure** (services, databases, tooling) without asking Guy.
- **No em dashes in user-facing text and docs.** Use commas, periods or
  parentheses. Hebrew stop and line names stay verbatim.
- **Ops scripts** (`load-feed.sh`, `build-graph.sh`, `nativ-ops.sh`, and any
  new one) source `infra/lib.sh` and run their work as named `step`s, so
  every run logs timings and fails loudly. Keep them idempotent.
- **Don't edit Postgres data directories or OTP config on a running host.**
  Change the files here and rebuild.

## Changing routing

Routing quality is measured, not eyeballed. After any change to `/plan`:

```sh
make api-deploy                               # or run the API locally
bun quality/src/nativ.ts mychange             # ask the API every test trip
bun quality/src/report.ts mychange            # nonsense + agreed-route counts
bun quality/src/compare.ts baseline mychange  # what changed, trip by trip
```

A change must not raise the nonsense count or lower the agreed-route count
(see `quality/README.md`), and `/plan` p50 stays well under 5 s. Real-device
checks still matter: a change once passed every metric and collapsed the
visible list on Guy's own trips.

## Things decided before (don't re-open without new evidence)

- OTP's `filterItinerariesWithSameFirstOrLastTrip` stays off: it drops the
  "any of these buses" cards on purpose. Entur and HSL keep it off too.
- The official `postgres` image plus apt PostGIS, because `postgis/postgis`
  has no ARM64 build.
- Bun 1.2 or newer is required (`bun:sql`).
- The feed is valid for about 10 days, which is why the nightly job exists.

## Operating

`make` lists the targets (`up`, `refresh`, `api-deploy`, `psql`, ...).
Production runs on Dokploy; see docs/OPERATIONS.md. Code reaches production
by git only: push to `main`, CI redeploys the API. Never edit files on the
server.
