# Mission Control

One static page that is the **front door to everything** — containers, API, ops,
metrics, architecture, secrets, tunnels, the app. A tiny nginx serving
`index.html` + the rendered D2 diagrams (`infra/diagrams/*.svg`).

## Access (tailnet)
- **Mission Control:** https://guy-cloud.skate-bonito.ts.net:8089
- It links the rest: API `/docs` (https://guy-cloud.skate-bonito.ts.net:8443/docs),
  Kestra/Grafana/Portainer (their `*.skate-bonito.ts.net` services), the Cloudflare
  dashboard, the four architecture diagrams, and a where-things-live reference.

The `:8089` and `:8443` endpoints are **node-level Tailscale serves** (no console
approval needed, unlike the `svc:` services):
```bash
tailscale serve status                              # show them
tailscale serve --bg --https=8089 127.0.0.1:8089    # Mission Control
tailscale serve --bg --https=8443 127.0.0.1:3000    # the API (for /docs)
tailscale serve --https=8089 off                    # remove one
```

## Bring up / update
```bash
make missioncontrol-up
```
**Editing `index.html`:** it's a single-file bind mount, so after `git pull` (which
replaces the file's inode) nginx still serves the old one —
`docker restart nativ-missioncontrol` to pick up changes. The `diagrams/` subdir is
a directory mount, so `make diagrams` refreshes those live with no restart.

## Layers it ties together
| Layer | Tool |
|---|---|
| Containers | ContainerFlow (live canvas) · Portainer (manage) |
| API surface | Scalar `/docs` |
| Ops | Kestra |
| Metrics | Grafana |
| Architecture / data flow / pipeline / secrets | the four D2 diagrams |
| Edge / tunnel | Cloudflare dashboard |
| Data sources + app | the where-things-live reference |
