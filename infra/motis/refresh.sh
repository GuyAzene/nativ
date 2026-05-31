#!/usr/bin/env bash
# MOTIS nightly refresh: re-import GTFS, rebuild index, restart server.
# Assumes setup.sh has already been run at least once.
# Designed for cron after infra/postgres/refresh.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${SCRIPT_DIR}/data"
LOG="${SCRIPT_DIR}/refresh.log"

GTFS_FILE="israel-public-transportation.zip"
GTFS_SOURCE="${SCRIPT_DIR}/../postgres/data/${GTFS_FILE}"

log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }

cd "$SCRIPT_DIR"

log "=== MOTIS refresh start ==="

# Verify prerequisites — setup.sh must have run before
if [ ! -f "${DATA_DIR}/config.yml" ]; then
  log "ERROR: ${DATA_DIR}/config.yml missing — run setup.sh first"
  exit 1
fi
if [ ! -f "${DATA_DIR}/israel-and-palestine-latest.osm.pbf" ]; then
  log "ERROR: OSM extract missing — run setup.sh first"
  exit 1
fi
if [ ! -f "$GTFS_SOURCE" ]; then
  log "ERROR: source GTFS missing at $GTFS_SOURCE — Postgres refresh may have failed"
  exit 1
fi

# Copy the freshest GTFS from Postgres infra
log "Copying fresh GTFS from infra/postgres/data/"
cp "$GTFS_SOURCE" "${DATA_DIR}/${GTFS_FILE}"

# Rebuild the TLV Busofash second-dataset feed from the reconciled
# Postgres data (canonical stop ids). Non-fatal: if it fails or the
# reconciliation map is absent, MOTIS rebuilds national-only. The
# config references tlv-busofash.zip only if setup.sh added it; a
# missing zip there would fail the import, so we keep the previous zip
# on failure rather than deleting it.
TLV_BUILD="${SCRIPT_DIR}/build-tlv-feed.sh"
if [ -x "$TLV_BUILD" ]; then
  log "Rebuilding TLV Busofash second-dataset feed..."
  if "$TLV_BUILD"; then
    log "TLV feed rebuilt"
  else
    log "WARNING: TLV feed rebuild failed — keeping previous tlv-busofash.zip if present"
  fi
fi

# Remove stale index marker so MOTIS rebuilds
log "Removing old MOTIS index"
rm -rf "${DATA_DIR}/data"

# Re-import (rebuilds the routing index from current GTFS + OSM)
log "Running MOTIS import (5-10 min on A1 ARM)..."
docker compose run --rm motis import

# Restart server to pick up the new index
log "Restarting MOTIS server"
docker compose restart

# Re-symlink UI (the restart may not preserve container state)
sleep 2
docker exec nativ-motis ln -sfn /ui /data/ui 2>/dev/null || true

# Health check
log "Waiting for server to come up..."
for i in 1 2 3 4 5 6 7 8 9 10; do
  sleep 1
  if curl -sf "http://localhost:8080/api/v1/geocode?text=Tel%20Aviv" > /dev/null 2>&1; then
    log "=== MOTIS refresh complete — server responding ==="
    exit 0
  fi
done

log "ERROR: server did not respond within 10 seconds after restart"
log "Check: docker compose logs motis"
exit 1
