#!/usr/bin/env bash
# Optional secret injection, which keeps the project deployment-agnostic.
#
#   ./infra/secrets-run.sh <command> [args...]
#
# Out of the box this is a NO-OP pass-through: it just runs <command>,
# which reads its configuration from the per-service .env files. Nothing
# here is required to run the stack.
#
# If you prefer a secret manager, this wrapper supports Infisical: when
# an auth file is present AND the `infisical` CLI is installed, it
# authenticates a machine identity, fetches the project's secrets, and
# injects them into <command>'s environment (so the values never live in
# .env or git). To enable it, install the Infisical CLI and create
# infra/.infisical-auth.env (chmod 600, gitignored) from the .example.
#
# The wrapped command stays secret-manager-agnostic either way: it just
# reads environment variables (e.g. POSTGRES_PASSWORD).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AUTH_FILE="${INFISICAL_AUTH_FILE:-${SCRIPT_DIR}/.infisical-auth.env}"

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <command> [args...]" >&2
  exit 2
fi

# No secret manager configured -> pass straight through (use .env files).
if [ ! -f "$AUTH_FILE" ] || ! command -v infisical >/dev/null 2>&1; then
  exec "$@"
fi

# Infisical configured -> authenticate a machine identity and inject.
# Load creds without echoing them; the auth file supplies INFISICAL_*.
set -a
# shellcheck disable=SC1090
. "$AUTH_FILE"
set +a

ENV_SLUG="${INFISICAL_ENV:-prod}"
: "${INFISICAL_PROJECT_ID:?set INFISICAL_PROJECT_ID in $AUTH_FILE}"

INFISICAL_TOKEN="$(infisical login --method=universal-auth \
  --client-id="${INFISICAL_CLIENT_ID}" \
  --client-secret="${INFISICAL_CLIENT_SECRET}" \
  --plain --silent)"
export INFISICAL_TOKEN

exec infisical run \
  --projectId="$INFISICAL_PROJECT_ID" \
  --env="$ENV_SLUG" \
  --path=/ \
  -- "$@"
