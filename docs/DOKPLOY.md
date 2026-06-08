# Dokploy — the ops hub

Nativ's production VPS runs **Dokploy** (self-hosted PaaS: Docker Swarm + Traefik) as the single
hub for deploys, ingress, env, logs, and the nightly job. This is **VPS infrastructure, not part
of the app** — Dokploy consumes the repo's compose. Secrets stay in **Infisical** (you enter them
into Dokploy's env, off-chat).

## Access
- **Panel:** `https://dokploy.skate-bonito.ts.net` (Tailscale-only — Oracle's firewall blocks
  public :3000; the panel is a Tailscale **Service**, `svc:dokploy` → `:3000`).
- **API:** `https://dokploy.skate-bonito.ts.net/api/<router>.<method>` (tailnet) or
  `http://localhost:3000/api/...` on the host, with header `x-api-key: <token>`
  (token in `~/.dokploy-token`). This drives deploys + the CI workflow.
- **SSH:** `ssh guy-cloud` rides the tailnet (Tailscale SSH). Nothing is exposed publicly except
  the app via the Cloudflare tunnel.

## Architecture — TWO apps, split by lifecycle
```
Cloudflare edge ──tunnel──► cloudflared (Dokploy app) ──► nativ-api:3000   (direct, by container name)
                                                              │   dokploy-network (Swarm overlay)
                                                              ├─► nativ-pg     ┐  "nativ" Dokploy Compose app
                                                              └─► nativ-otp2   ┘  (the DATA layer)
Dokploy panel (:3000, Tailscale svc)   ·   nightly Scheduled Task ──► ops container ──► host docker
```
- **`nativ` — the DATA layer** (Compose app, project `compose-navigate-wireless-bus-z166ms`):
  `nativ-pg` + `nativ-otp2`, on the named volumes `…_pgdata` + `…_otp2-data`. Deployed from
  **`infra/dokploy/data.compose.yml`** (a thin `include` of the per-service bases). Stateful and
  rarely changes → **autoDeploy OFF** (deploy by hand). Composes the heavy stuff that must NOT
  restart on an API change.
- **`nativ-api` — the API** (its own Compose app, deployed from **`infra/dokploy/api.compose.yml`**,
  a thin wrapper around the `infra/api/compose.yml` base). Stateless, changes constantly →
  **redeploys independently** of the data layer (the CI target). Reaches the data layer by
  container name (`PGHOST=nativ-pg`, `OTP2_URL=http://nativ-otp2:8080`).
- **`nativ-cloudflared`** — a separate Dokploy Application (image `cloudflare/cloudflared`, args
  `tunnel run`, `TUNNEL_TOKEN` in its env). The Cloudflare dashboard public hostname
  `api.nativ-app.com` → `http://nativ-api:3000` (direct, NOT via Traefik). No Let's Encrypt
  (Cloudflare terminates SSL).
- **All three apps share `dokploy-network`** (the attachable Swarm overlay) — declared EXPLICITLY
  in `data.compose.yml` + `api.compose.yml` so cross-app name resolution + the tunnel survive
  every redeploy (see the gotcha below).

### Compose layout (one source of truth)
Each service body is defined ONCE in `infra/<svc>/compose.yml` (env-neutral base). Consumers:
- **Local dev:** repo-root `compose.yml` (`include` the three bases) + `compose.override.yml`
  (host ports + otp2 graph/jar bind-mounts) — `make up`, one project.
- **Dokploy data app:** `infra/dokploy/data.compose.yml` = `include` pg+otp2 bases + pin
  `dokploy-network`.
- **Dokploy api app:** `infra/dokploy/api.compose.yml` = `include` the api base + pin
  `dokploy-network`.

The `infra/dokploy/*.compose.yml` files are thin adapters (include + network), never duplicated
service bodies — change a service in its base and both local + prod pick it up.

## Secrets
Infisical stays the **source of record**. Dokploy needs the runtime values in its env, so you
enter them **in the Dokploy UI** (never in chat). Both apps carry what they need:
- **`nativ` (data):** `POSTGRES_PASSWORD`.
- **`nativ-api`:** `POSTGRES_PASSWORD`, `MOT_SIRI_BASE_URL`, `MOT_SIRI_KEY` (live realtime; the VPS
  IP is MoT-allowlisted, the TLS intermediate is baked into the image), plus the non-secret
  config (`PUBLIC_API_URL`, `ARCHIVE_POSITIONS`, `SIRI_POLL_INTERVAL_MS`, …).
After editing env, **redeploy that app** for it to take effect.

## CI auto-deploy (API)
`.github/workflows/deploy-api.yml` — on a push to `main` touching `apps/api/**` or the api
compose, a GitHub Action joins the tailnet as an ephemeral **`tag:ci`** node (the panel is
tailnet-only, so a plain webhook can't reach it) and POSTs `compose.deploy` for the `nativ-api`
app, then gates on the public `/health`. Only the API redeploys; the data layer is untouched.
- **Repo secrets:** `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET` (Tailscale OAuth client scoped to
  `tag:ci`), `DOKPLOY_API_KEY` (the `x-api-key`).
- **Tailscale ACL:** grant `tag:ci` access to the Dokploy host `:3000` only; use an ephemeral,
  preauthorized OAuth client so each run's node self-cleans.
- The `nativ-api` Dokploy app id is in the workflow (`COMPOSE_ID`); update it if the app is recreated.

## The nightly (Dokploy Scheduled Task)
`nativ-nightly-refresh` — `scheduleType: dokploy-server`, cron `30 23 * * *`, timezone
`Asia/Jerusalem`, **enabled**. Run history + logs + "Run Now" in the UI.

It runs an **ephemeral ops container** (no SSH, no registered server). The Dokploy container has
the docker socket, so the task's **`script`** is a one-line launcher:
```
docker rm -f nativ-nightly-ops >/dev/null 2>&1; \
docker run --rm --name nativ-nightly-ops --network dokploy-network \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /home/guy/nativ:/repo -v /home/guy/nativ-backups:/backups \
  -e BACKUP_DIR=/backups -e TRAEFIK_HOST=dokploy-traefik -e HOST_REPO=/home/guy/nativ \
  -w /repo nativ-ops:latest bash infra/dokploy/nightly.sh
```
- **`nativ-ops:latest`** — toolbox image (`infra/dokploy/ops.Dockerfile`). The repo is bind-mounted,
  the host socket passed through, so `docker exec nativ-pg …` / `docker run …` reach the real host
  containers + volumes (bind `-v` SOURCE paths resolve on the **host** daemon).
- **`infra/dokploy/nightly.sh`** chains `nativ-ops.sh` ops: `backup → refresh-db → validate (abort
  if bad) → rebuild-otp → health`.
- **`infra/dokploy/rebuild-otp.sh`** builds the OTP graph **directly in the otp2 named volume**,
  then restarts `nativ-otp2`.

### Gotchas baked in (don't relearn them)
- **Apps need `dokploy-network` declared explicitly.** Dokploy only auto-attaches an app to the
  overlay when it has a **Domain**. We route via the cloudflared tunnel (no Dokploy domain), so a
  redeploy used to silently drop the API off `dokploy-network` → cloudflared couldn't reach it →
  502. Fixed by pinning `dokploy-network` (external) in `data.compose.yml` + `api.compose.yml`.
- **`script`, not `command`** for a `dokploy-server` Scheduled Task (`command` is ignored; set it to
  a placeholder `"true"`). A schedule that only logs `Initializing schedule / PID:` = empty `script`.
- **`HOST_REPO`** must be the host path (`/home/guy/nativ`) for `docker -v` SOURCEs (the daemon
  resolves them on the host, not inside the ops container).
- **`setup.sh` is bash** (BASH_SOURCE). Invoke it with `bash`, never `sh`.
- Container clocks: `TZ=Asia/Jerusalem` is set on pg/otp2/api; the API (alpine) needed `tzdata` in
  its Dockerfile.

## Operating
- **Deploy the API:** push to `main` (CI), or Dokploy UI `nativ-api` → Deploy, or
  `POST /api/compose.deploy {composeId: <nativ-api>}`.
- **Deploy the data layer** (rare — schema/tuning/OTP image change): Dokploy UI `nativ` → Deploy.
  Reuses the named volumes; recreates pg/otp2 (brief).
- **Run the nightly now:** Dokploy → `nativ-nightly-refresh` → **Run Now**.
- **Backups:** `~/nativ-backups/` (14-day prune) + `~/pre-dokploy-backup/`.
- **Code changes** for the ops scripts (read live from the bind-mounted repo):
  `ssh guy-cloud "cd /home/guy/nativ && git pull"`.

## Rollback
- **API only:** Dokploy `nativ-api` → redeploy a previous commit (it builds from git).
- **The app split:** re-point the `nativ` Compose app's `composePath` back to the pre-split
  all-in-one compose (`git checkout pre-app-split`, redeploy) — `nativ-api` returns to the shared
  app; restore the cloudflared target if changed. Named volumes are untouched throughout.
- **Last resort (data):** the `pre-dokploy` tag + `~/pre-dokploy-backup/` (a `pg_dump` + the OTP
  graph).
