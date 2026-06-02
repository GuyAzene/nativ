#!/usr/bin/env bash
# Rebuild the OTP2 graph against the current feed. setup.sh is fully
# idempotent (re-fetches + re-sanitizes the GTFS, copies the fresh OSM,
# rebuilds the graph with MOTIS briefly stopped, restarts serve), so a
# refresh is just a re-run. Chained non-fatally from the Postgres refresh
# where OTP2 is deployed.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "${SCRIPT_DIR}/setup.sh"
