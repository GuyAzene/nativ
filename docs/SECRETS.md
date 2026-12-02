# Secrets and config

| Kind | Lives in | Examples |
|---|---|---|
| Secrets | Infisical in production; the service's `.env` for local development | `POSTGRES_PASSWORD`, `MOT_SIRI_BASE_URL`, `MOT_SIRI_KEY`, `TUNNEL_TOKEN` |
| Config | always the service's `.env` (or the defaults in compose) | ports, memory sizes, `OTP2_URL`, poll intervals, feed URLs |

Only `*.env.example` files are committed. Never commit, print or paste a real
`.env`, `infra/.infisical-auth.env` or `*.env.bak`.

## How secrets reach a command

`infra/secrets-run.sh <command>` is the switch:

- No `infra/.infisical-auth.env`, or no `infisical` CLI: it just runs the
  command, which reads the `.env` files.
- Both present: it runs the command under `infisical run`, so the secrets
  arrive as environment variables. Those override the `.env`, so a secret
  not yet moved to Infisical still works from `.env`.

The `make` targets that need secrets (`up`, `api-deploy`, `tunnel-up`) go
through it.

To use Infisical on a machine: install the CLI, create
`infra/.infisical-auth.env` (mode 600) from `infra/.infisical-auth.env.example`
with the machine identity's client id, secret and project id, put the
secrets in that Infisical project and remove them from the `.env` files.

On Dokploy, secrets are entered in each app's environment in the UI
(OPERATIONS.md). CI uses three GitHub repository secrets:
`TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET` (Tailscale) and `DOKPLOY_API_KEY`.
