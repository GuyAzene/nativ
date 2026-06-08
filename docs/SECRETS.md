# Secrets &amp; config

Two kinds of values, two homes:

| | Where it lives | Examples |
|---|---|---|
| **Secrets** (passwords, tokens, keys) | **Infisical** in production; a per-machine `.env` is the **local-dev fallback** | `POSTGRES_PASSWORD`, `MOT_SIRI_BASE_URL`/`_KEY`, `TUNNEL_TOKEN`, `KESTRA_PG_PASSWORD`, `KESTRA_ADMIN_PASSWORD`, `SECRET_HOST_SSH_KEY`, `GF_ADMIN_PASSWORD`, `NATIV_PG_RO_PASSWORD` |
| **Config** (non-secret per-machine settings) | always the per-service `.env` | `PGHOST/PORT/DB/USER`, `API_HOST_BIND/PORT`, `OTP2_URL`, ports, heap sizes, poll intervals, `*_URL` |

The public hostname (`nativ.azene.co`) is **not** a repo secret — it's mapped in the
Cloudflare dashboard.

## How injection works

`infra/secrets-run.sh` is the switch:
- **No Infisical** (no `infra/.infisical-auth.env`, or the `infisical` CLI isn't installed)
  → it's a **no-op pass-through**; services read their `.env`.
- **Infisical configured** → it runs the command under `infisical run`, injecting the project's
  secrets as env vars at launch. Compose reads them from the shell env (which **overrides** the
  `.env`), so the `.env` only fills any secret you haven't migrated yet — no breakage mid-migration.

Every secret-bearing `make` target is wrapped in `$(SECRETS)`: `up`, `restart`, `api-deploy`,
`cloudflared-up`, `kestra-up`, `grafana-up`.

## Set up Infisical (production)

1. Install the `infisical` CLI on the host.
2. Create `infra/.infisical-auth.env` (gitignored; template: `infra/.infisical-auth.env.example`)
   with the machine-identity `INFISICAL_CLIENT_ID` / `INFISICAL_CLIENT_SECRET` /
   `INFISICAL_PROJECT_ID` (+ optional `INFISICAL_ENV`, default `prod`).
3. Put the **secrets** above into that Infisical project. Leave them out of the `.env` files
   (keep only the **config** there).
4. `make up` (etc.) now injects them at launch.

For **local dev**, skip Infisical: just fill the secrets into each `infra/*/.env`.

> Never commit a real `.env`, `infra/.infisical-auth.env`, or any `*.env.bak` — only the
> `*.env.example` templates are committed.
