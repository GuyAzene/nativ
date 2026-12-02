# Operations

## Local stack

```sh
make up          # Postgres, OTP and the API (ports 5432, 8082, 3000 on loopback)
make refresh     # load the newest feed, then build the routing graph
make status      # what is running
make logs        # follow all logs
make api-deploy  # rebuild and restart the API, then warm it up
make psql        # SQL shell
make down
```

First time: copy `infra/postgres/.env.example` and `infra/api/.env.example`
to `.env` next to them and set the same `POSTGRES_PASSWORD` in both.

Scripts write their downloads, build files and logs under `data/` (gitignored):
`data/downloads/` (feed zips, OSM, OTP jar), `data/otp-build/`, `data/logs/`.
`SKIP_DOWNLOAD=1 make load-feed` reuses the last download.

On a Mac whose Docker VM is too small for the graph build, build with the
host's Java (21 or newer): `OTP_BUILD_NATIVE=1 make build-graph`.

## Script logging

The ops scripts (`load-feed.sh`, `build-graph.sh`, `nativ-ops.sh`) source
`infra/lib.sh` and run their work as named steps. A
run prints one line per step with its duration, ends with a summary, and
writes the same to `data/logs/<script>.log`. A failing step stops the run
with a non-zero exit, prints the step's last 25 lines of output, and says
when the cause was memory (exit 137 or Java's OutOfMemoryError). SQL
`WARNING`s are repeated in the summary.

## Memory

Measured December 2026, Israel feed (17M stop_times) and OSM:

| | Limit | Measured |
|---|---|---|
| Postgres | 6 GB (`shared_buffers` 2.5 GB) | the full feed load ran fine under a 3 GB limit |
| OTP serving | 4 GB container, 3 GB heap | a 3 GB heap serves the Israel graph |
| API | 1.5 GB | 0.1 to 0.4 GB in production |
| OTP graph build | 10 GB heap, container limit 12 GB | 11.2 GB peak for about 150 s |

On the 12 GB production host the build and the OTP server don't fit
together, so `build-graph.sh` checks free memory first and, if needed, stops
OTP for the build and always starts it again (routing is down for a few
minutes at 23:30). An 8 GB heap runs out of memory building the graph.

## Production (Dokploy)

The server runs Dokploy. Its panel is reachable only over Tailscale.
Three Dokploy apps share the `dokploy-network` Docker network:

- **`nativ`** (data): `nativ-pg` and `nativ-otp2`, from
  `infra/dokploy/data.compose.yml`. Stateful, deployed by hand.
- **`nativ-api`**: from `infra/dokploy/api.compose.yml`. Redeployed by CI
  (`.github/workflows/deploy-api.yml`) on every push to `main` that touches
  the API: the job joins the tailnet as an ephemeral node, calls Dokploy's
  deploy API, then checks the public `/health`.
- **`nativ-cloudflared`**: the tunnel (`api.nativ-app.com` to
  `http://nativ-api:3000`, mapped in the Cloudflare dashboard).

Secrets go into each app's environment in the Dokploy UI (values from
Infisical): `POSTGRES_PASSWORD` for both, plus `MOT_SIRI_BASE_URL` and
`MOT_SIRI_KEY` for the API. Redeploy an app after changing its environment.

### The nightly job

A Dokploy Scheduled Task, `nativ-nightly-refresh`, cron `30 23 * * *`,
timezone Asia/Jerusalem, type `dokploy-server`. Its `script` field (not
`command`, which Dokploy ignores for this type) is:

```sh
docker rm -f nativ-nightly-ops >/dev/null 2>&1; \
docker run --rm --name nativ-nightly-ops --network dokploy-network \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /home/guy/nativ:/repo -v /home/guy/nativ-backups:/backups \
  -e BACKUP_DIR=/backups -w /repo nativ-ops:latest bash infra/dokploy/nightly.sh
```

`nativ-ops:latest` is built from `infra/dokploy/ops.Dockerfile` (Docker CLI,
bash, curl, python3). The scripts are read from the server's checkout, so
`git pull` there is how a script change ships. They reach the real
containers through the Docker socket and never mount host paths, so they
work the same from inside this container.

`infra/dokploy/nativ-ops.sh <op>` is the list of operations allowed on the
server (`backup`, `load-feed`, `build-graph`, `warmup`, `health`,
`memory`); anything else is refused. The API is deployed by Dokploy only.
Run one by hand the same way, e.g.
`... nativ-ops:latest bash infra/dokploy/nativ-ops.sh health`.

### Gotchas (each one cost an outage once)

- Apps must list `dokploy-network` explicitly in their compose file. Dokploy
  only attaches an app to it automatically when the app has a Dokploy
  domain, and ours don't (traffic comes through the tunnel). Without it a
  redeploy drops the API off the network and the tunnel returns 502.
- A Scheduled Task that only logs `Initializing schedule / PID:` has an
  empty `script`.
- Containers run with `TZ=Asia/Jerusalem`; the Alpine API image needs
  `tzdata` for that to work.

### Backups and rollback

- Nightly `pg_dump` to `/home/guy/nativ-backups/`, kept 14 days.
- API: redeploy an older commit from the Dokploy UI.
- Data: restore a dump; the next nightly rebuilds everything derived.

## Public API and the allowlist

Requests that arrive through Cloudflare (they carry `cf-ray` /
`cf-connecting-ip`) may only use the path prefixes in
`PUBLIC_ROUTE_ALLOWLIST` (default `/health,/stops,/plan,/lines`); anything
else gets 403. Direct and tailnet requests are not restricted, so `/docs`
(the API explorer) is private. A new route is private until it is added to
the allowlist. Rate limits are set in the Cloudflare dashboard.

## When something fails

- Nightly red: the task's log in Dokploy shows which step failed and its
  last output. The previous graph keeps serving; the database may hold the
  half-loaded feed, so rerun `load-feed` once the cause is fixed.
- `/plan` slow after a deploy: caches are cold; `nativ-ops.sh warmup`.
- `/plan` empty for every trip: the feed's calendar ran out (the nightly has
  been failing for about a week).
