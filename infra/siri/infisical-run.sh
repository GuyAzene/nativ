#!/usr/bin/env bash
# Launch a command with Infisical-resolved secrets injected as env vars.
#
#   ./infra/siri/infisical-run.sh <command> [args...]
#
# Authenticates a 1-project machine identity (Universal Auth) using
# creds from a per-machine, gitignored auth file, fetches the project's
# secrets for the chosen environment, and execs the command with them
# in its environment. The app reads them by name (e.g. process.env.
# MOT_SIRI_KEY) and stays Infisical-agnostic.
#
# Auth file (default: infra/siri/.infisical-auth.env) — NEVER committed,
# NEVER read by the assistant — must define:
#   INFISICAL_CLIENT_ID=...
#   INFISICAL_CLIENT_SECRET=...
# Optional overrides (env or in the auth file):
#   INFISICAL_ENV         default "prod" (use "dev" on the Mac)
#   INFISICAL_PROJECT_ID  default below
#   INFISICAL_AUTH_FILE   path to the auth file
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AUTH_FILE="${INFISICAL_AUTH_FILE:-${SCRIPT_DIR}/.infisical-auth.env}"

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <command> [args...]" >&2
  exit 2
fi
if [ ! -f "$AUTH_FILE" ]; then
  echo "ERROR: missing machine-identity auth file: $AUTH_FILE" >&2
  echo "       create it with INFISICAL_CLIENT_ID + INFISICAL_CLIENT_SECRET (chmod 600)" >&2
  exit 1
fi

# Load the machine-identity creds without echoing them. Sourced BEFORE
# resolving ENV_SLUG / PROJECT_ID so the auth file can set INFISICAL_ENV
# (e.g. dev on the Mac, prod on guy-cloud) and override the defaults.
set -a
# shellcheck disable=SC1090
. "$AUTH_FILE"
set +a

PROJECT_ID="${INFISICAL_PROJECT_ID:-268d5389-9fc3-4104-b3af-ffa09878a7f2}"
ENV_SLUG="${INFISICAL_ENV:-prod}"

# Universal Auth login -> short-lived token (--plain prints only the token).
INFISICAL_TOKEN="$(infisical login --method=universal-auth \
  --client-id="${INFISICAL_CLIENT_ID}" \
  --client-secret="${INFISICAL_CLIENT_SECRET}" \
  --plain --silent)"
export INFISICAL_TOKEN

exec infisical run \
  --projectId="$PROJECT_ID" \
  --env="$ENV_SLUG" \
  --path=/ \
  -- "$@"
