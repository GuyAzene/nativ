# Dokploy — the ops hub

Nativ's production VPS runs **Dokploy** (self-hosted PaaS: Docker Swarm + Traefik)
as the single hub for deploys, ingress, env, logs, and the nightly job. This is
**VPS infrastructure, not part of the app** — Dokploy consumes the repo's compose;
the repo barely changed. Secrets stay in **Infisical** (you enter them into Dokploy's
env, off-chat).

## Access
- **Panel:** `https://dokploy.skate-bonito.ts.net` (Tailscale-only — Oracle's firewall
  blocks public :3000; the panel is a Tailscale **Service**, `svc:dokploy` → `:3000`).
- **API:** `http://localhost:3000/api/<router>.<method>` with header `x-api-key: <token>`
  (token in `~/.dokploy-token` on the host). This is how the migration was driven.
- **SSH:** `ssh guy-cloud` rides the tailnet (Tailscale SSH). Nothing is exposed publicly
  except the app via the Cloudflare tunnel.

## Architecture
```
Cloudflare edge ── tunnel ──► cloudflared (Dokploy app) ──► dokploy-traefik:80 ──► nativ-api
                                                                          ├─► nativ-pg
                                                                          └─► nativ-otp2
Dokploy panel (:3000, Tailscale svc)   ·   nightly Scheduled Task ──► ops container ──► host docker
```
- **Compose app `nativ`** (Dokploy project `nativ`): services `nativ-pg`, `nativ-otp2`,
  `nativ-api`, on named volumes `…_pgdata` + `…_otp2-data`. Deployed from
  `infra/dokploy/compose.deploy.yml` (buildless — references the images
  `nativ/postgres:current` + `nativ/api:current` already built on the host, so deploys
  need no rebuild). `compose.yml` is the build-from-git variant for later.
- **`nativ-cloudflared`** — a separate Dokploy Application (image `cloudflare/cloudflared`,
  args `tunnel run`, `TUNNEL_TOKEN` in its env). The Cloudflare dashboard public hostname
  `nativ.azene.co` → `http://dokploy-traefik:80`; Traefik routes by Host to the API.
  No Let's Encrypt (Cloudflare terminates SSL).
- **Data** was migrated by physically copying the old bind-mounts into the new named
  volumes (no rebuild). The `pre-dokploy` git tag + `~/pre-dokploy-backup/` (a `pg_dump`
  + the OTP graph) are the rollback.

## Secrets
Infisical stays the **source of record**. Dokploy needs the runtime values in its env,
so you enter them **in the Dokploy UI** (never in chat). Per the **`nativ` compose →
Environment** tab:
- `POSTGRES_PASSWORD` — the prod DB password (the migrated DB already uses it).
- `MOT_SIRI_BASE_URL`, `MOT_SIRI_KEY` — enable live realtime (the API queries MoT SIRI
  directly; the VPS IP is MoT-allowlisted, the TLS intermediate is baked into the image).
After editing env, **redeploy** the compose app for it to take effect.

## The nightly (Dokploy Scheduled Task)
`nativ-nightly-refresh` — `scheduleType: dokploy-server`, cron `30 23 * * *`,
timezone `Asia/Jerusalem`, **enabled**. Run history + logs + "Run Now" in the UI.

It runs an **ephemeral ops container** (no SSH, no registered server). The Dokploy
container has the docker socket, so the task's **`script`** is a one-line launcher:
```
docker rm -f nativ-nightly-ops >/dev/null 2>&1; \
docker run --rm --name nativ-nightly-ops --network dokploy-network \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /home/guy/nativ:/repo -v /home/guy/nativ-backups:/backups \
  -e BACKUP_DIR=/backups -e TRAEFIK_HOST=dokploy-traefik -e HOST_REPO=/home/guy/nativ \
  -w /repo nativ-ops:latest bash infra/dokploy/nightly.sh
```
- **`nativ-ops:latest`** — toolbox image (`infra/dokploy/ops.Dockerfile`: docker-cli +
  compose + curl/python3/make/unzip/bash + tzdata). The repo is bind-mounted, the host
  socket passed through, so `docker exec nativ-pg …` / `docker run …` reach the real
  host containers + volumes (bind `-v` SOURCE paths resolve on the **host** daemon).
- **`infra/dokploy/nightly.sh`** chains `nativ-ops.sh` ops with the validate gate:
  `backup → refresh-db → validate (abort if bad) → rebuild-otp → health`.
- **`infra/dokploy/rebuild-otp.sh`** builds the OTP graph **directly in the otp2 named
  volume** (host-managed mount → no bind-path trap; the volume holds the valid jar),
  using `setup.sh OTP_PREP_ONLY=1` for download+sanitize, then `docker run … --build`,
  then restarts `nativ-otp2`. Build containers: `nativ-otp-sync`, `nativ-otp-build`.

### Gotchas baked into this (don't relearn them)
- **`script`, not `command`.** A `dokploy-server` task runs the `script` field; `command`
  is ignored (it's only for application/compose `docker exec` jobs). Put the launcher in
  `script`, set `command: "true"` (it's NOT NULL). A schedule that logs only
  `Initializing schedule / PID: …` = empty `script`.
- **`schedule.update` needs the FULL object** (all NOT-NULL fields + `scheduleId`), not a
  partial — else 400. Easiest: delete + recreate, or send the whole body.
- **`HOST_REPO`** must be the host path (`/home/guy/nativ`), used for `docker -v` SOURCEs
  because the daemon resolves them on the host, not inside the ops container.
- **`setup.sh` is bash** (BASH_SOURCE-based dir). Invoke it with `bash`, never `sh`.
- **Timezone is honored** (node-schedule `tz`) — the old #2935 UTC-drift bug doesn't apply.
- Container clocks: `TZ=Asia/Jerusalem` is set on pg/otp2/api; the API (alpine) needed
  `tzdata` added to its Dockerfile.

## Operating
- **Deploy / rollback / logs / env:** the Dokploy UI (or the API).
- **Run the nightly now:** Dokploy → `nativ-nightly-refresh` → **Run Now**, or any op
  by hand from the host: `docker run --rm -v /var/run/docker.sock:/var/run/docker.sock
  -v /home/guy/nativ:/repo -e HOST_REPO=/home/guy/nativ -w /repo nativ-ops:latest
  sh infra/dokploy/<nightly|rebuild-otp>.sh` (or `sh infra/dokploy/nativ-ops.sh <op>`).
- **Backups:** `~/nativ-backups/` (14-day prune).
- **Code changes:** push to GitHub → `ssh guy-cloud "cd /home/guy/nativ && git pull"`.
  The ops scripts are read live from the bind-mounted repo (no image rebuild). For API
  code, rebuild `nativ/api:current` + redeploy the compose app.

## Rollback
Stop the Dokploy `nativ` app, `git checkout pre-dokploy`, `make up` on the old
bind-mounts (still intact on disk), repoint the Cloudflare hostname to `nativ-api:3000`.
The DB dump + graph are in `~/pre-dokploy-backup/`.
