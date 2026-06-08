# Kestra — ops orchestration for Nativ

Run-history UI + scheduler for the nightly refresh, backups, deploys, and health
checks. Turns the `make` targets into named, observable, gated workflows.

> Status: **deployed.** Validate flow YAML on first deploy
> (Kestra plugin syntax is version-sensitive). Nothing here touches the running
> stack until you `make kestra-up`.

## How it fits the box
- **Standalone single-node** Kestra + its **own** small Postgres (`nativ-kestra-pg`)
  — deliberately NOT the app DB, because Kestra orchestrates app-DB rebuilds, so
  its run history must survive a DB wipe. No Kafka / Elasticsearch.
- Joins the external `nativ-network`, so flows reach `nativ-api:3000`, `otp2:8080`,
  `postgres:5432` by name.
- **THIN — stock image, no docker socket.** Kestra carries no toolchain. Flows use
  `io.kestra.plugin.fs.ssh.Command` to **SSH to the host** (`host.docker.internal`)
  and run a whitelisted op via `infra/kestra/nativ-ops.sh` — the host has
  docker/make/unzip/psql. A restricted key (forced-command) means Kestra can only
  trigger the whitelisted ops, never an arbitrary host command. Kestra orchestrates
  + records; the host executes.
- **Security:** the socket = root-level control of the box, so the UI binds to
  `127.0.0.1` only (reach over Tailscale or `ssh -L 8088:localhost:8088 $DEPLOY_HOST`)
  AND has basic-auth. Don't expose it publicly without an auth proxy.
- JVM capped at `-Xmx1g` so it never competes with OTP.

## Deploy (set `DEPLOY_HOST` to your SSH host/alias)
```bash
cp infra/kestra/.env.example infra/kestra/.env   # fill in passwords + repo path
make kestra-up                                    # starts Kestra + its metadata DB
ssh -L 8088:localhost:8088 $DEPLOY_HOST              # tunnel, then open http://localhost:8088
```

## Load the flows
Flow YAML lives in `infra/kestra/flows/` (repo = source of truth). Until Git Sync
is wired, import them once via the UI: **Flows → Create →** paste each file, or per
namespace with the CLI in the container:
```bash
docker exec nativ-kestra kestra flow namespace update nativ        $NATIV_REPO_PATH/infra/kestra/flows
```
(Re-run after editing a flow file. A `make kestra-sync` target will be added once
verified on the live instance.)

## The flows (starter set)
| Namespace / flow | What it does |
|---|---|
| `nativ.db / backup-postgres` | `pg_dump` → gzip → verify → prune >14d |
| `nativ.gtfs / refresh-gtfs-db` | GTFS download+import+sidecars, **no** OTP rebuild (`SKIP_OTP_REBUILD=1`) |
| `nativ.otp / rebuild-otp` | OTP2 graph rebuild + warmup |
| `nativ.health / health-check` | API /health, OTP router, real /plan, stop board |
| `nativ / nightly-full-refresh` | **schedule 23:30 Asia/Jerusalem** — chains: backup → refresh_db → **VALIDATE gate** → rebuild_otp → health |

### The validation gate (the important one)
`nightly-full-refresh` runs a SQL sanity check between the DB refresh and the OTP
rebuild. If the freshly-imported feed is broken (e.g. `stop_times` collapses
12M → 2M, or the calendar window no longer covers tomorrow), the run **stops
before OTP is rebuilt** — the old graph keeps serving, and the run shows red.
This is why the GTFS refresh and OTP rebuild are split into separate flows (the OS
cron chained them atomically; here the gate sits in between). `refresh.sh` gained a
`SKIP_OTP_REBUILD=1` env hook for exactly this.

## Cut over from cron
The OS cron is retired (Kestra owns the 23:30 nightly). On a fresh host, comment out any OS
cron line so it doesn't double-run:
```
# 30 23 * * * $NATIV_REPO_PATH/infra/postgres/refresh.sh >> .../refresh-cron.log 2>&1
```

## Next phases
- Deploy flows (`make api-deploy`, deploy-all), Rollback (needs image tags), SIRI
  cleanup (`veh_obs` retention), Data-Quality report.
- Notifications on failure (Telegram/Discord/etc.) — `errors:` blocks are stubbed
  in the flows.
