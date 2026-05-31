#!/usr/bin/env bash
# MOTIS setup: download OSM, generate config, fix paths, import, start server.
# Idempotent — safe to re-run. Cross-platform (macOS BSD + Linux GNU).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${SCRIPT_DIR}/data"
LOG="${SCRIPT_DIR}/setup.log"

OSM_URL="https://download.geofabrik.de/asia/israel-and-palestine-latest.osm.pbf"
OSM_FILE="israel-and-palestine-latest.osm.pbf"
GTFS_FILE="israel-public-transportation.zip"
GTFS_SOURCE="${SCRIPT_DIR}/../postgres/data/${GTFS_FILE}"
# Second dataset: the TLV Busofash weekend feed, built by
# build-tlv-feed.sh from the reconciled Postgres data. Added to the
# MOTIS config so it routes jointly with national.
TLV_FEED="tlv-busofash.zip"

log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }

# Cross-platform helpers
file_size() {
  stat -c%s "$1" 2>/dev/null || stat -f%z "$1"
}

sed_inplace() {
  if sed --version >/dev/null 2>&1; then
    sed -i "$@"
  else
    sed -i '' "$@"
  fi
}

cd "$SCRIPT_DIR"

# 1. Verify .env exists with UID/GID for Linux hosts
if [ ! -f .env ]; then
  log "Creating .env with current UID:GID"
  cat > .env <<EOF
MOTIS_UID=$(id -u)
MOTIS_GID=$(id -g)
EOF
fi

# 2. Ensure data folder exists
mkdir -p "$DATA_DIR"

# 3. Download OSM extract if missing
if [ ! -f "${DATA_DIR}/${OSM_FILE}" ]; then
  log "Downloading OSM extract..."
  cd "$DATA_DIR"
  curl -fLo "$OSM_FILE" "$OSM_URL"
  SIZE=$(file_size "$OSM_FILE")
  if [ "$SIZE" -lt 50000000 ]; then
    log "ERROR: OSM download is suspiciously small ($SIZE bytes)"
    rm -f "$OSM_FILE"
    exit 1
  fi
  log "Downloaded OSM: $SIZE bytes"
  cd "$SCRIPT_DIR"
else
  log "OSM extract already present, skipping download"
fi

# 4. Copy GTFS from infra/postgres/data if missing
if [ ! -f "${DATA_DIR}/${GTFS_FILE}" ]; then
  if [ ! -f "$GTFS_SOURCE" ]; then
    log "ERROR: GTFS not found at $GTFS_SOURCE"
    log "Run infra/postgres/refresh.sh first to populate the GTFS feed"
    exit 1
  fi
  log "Copying GTFS feed from infra/postgres/data/"
  cp "$GTFS_SOURCE" "${DATA_DIR}/${GTFS_FILE}"
else
  log "GTFS feed already present, skipping copy"
fi

# 5. Generate config if missing
if [ ! -f "${DATA_DIR}/config.yml" ]; then
  log "Generating MOTIS config..."
  docker compose run --rm motis config "$OSM_FILE" "$GTFS_FILE"

  # Apply fixes for container layout
  log "Fixing tile profile path to absolute"
  sed_inplace 's|profile: tiles-profiles/full.lua|profile: /tiles-profiles/full.lua|' "${DATA_DIR}/config.yml"

  log "Enabling osr_footpath for realistic walking transfers"
  sed_inplace 's/osr_footpath: false/osr_footpath: true/' "${DATA_DIR}/config.yml"

  log "Enabling extend_missing_footpaths + use_osm_stop_coordinates"
  # extend_missing_footpaths: synthesizes walk edges between nearby
  # stops up to 100m (capped by motis #1525, Aug 2025). Pairs with our
  # gtfs-enrich preprocessing to give MOTIS a richer transfer graph.
  # use_osm_stop_coordinates: snap GTFS stop coords to OSM ways for
  # better matching when MoT feed coords are slightly off-network.
  sed_inplace 's/extend_missing_footpaths: false/extend_missing_footpaths: true/' "${DATA_DIR}/config.yml"
  sed_inplace 's/use_osm_stop_coordinates: false/use_osm_stop_coordinates: true/' "${DATA_DIR}/config.yml"

  # Add the TLV Busofash feed as a SECOND dataset so MOTIS routes it
  # jointly with national. merge_dupes_inter_src lets MOTIS treat
  # co-located stops across the two feeds as one physical station, so a
  # rider can transfer between a national line and a Busofash line at
  # the same stop. The TLV feed uses canonical (national) stop ids from
  # the Postgres reconciliation, so MOTIS-returned ids stay consistent
  # with public.stops for the API's lookups. Only added if the feed zip
  # has been built (build-tlv-feed.sh); otherwise a single-dataset
  # config is generated unchanged.
  if [ -f "${DATA_DIR}/${TLV_FEED}" ]; then
    log "Adding TLV Busofash as a second MOTIS dataset (merge_dupes_inter_src)"
    sed_inplace 's/merge_dupes_inter_src: false/merge_dupes_inter_src: true/' "${DATA_DIR}/config.yml"
    awk -v zip="$TLV_FEED" '
      { print }
      /extend_calendar: false/ && !done {
        print "    tlv-busofash:"
        print "      path: " zip
        print "      default_bikes_allowed: false"
        print "      default_cars_allowed: false"
        print "      extend_calendar: false"
        done=1
      }
    ' "${DATA_DIR}/config.yml" > "${DATA_DIR}/config.yml.tmp" \
      && mv "${DATA_DIR}/config.yml.tmp" "${DATA_DIR}/config.yml"
  else
    log "TLV feed ${TLV_FEED} not present; generating single-dataset config"
  fi

  # Optionally wire a GTFS-RT realtime feed into the national dataset.
  # Only when SIRI_RT_URL is set (e.g. the SIRI->GTFS-RT bridge at
  # http://siri-bridge:8090/gtfsrt.pb); otherwise routing stays static.
  # MOTIS polls the feed every `update_interval` seconds and applies the
  # TripUpdates, so a delayed trip's transfers re-evaluate against the
  # live prediction.
  if [ -n "${SIRI_RT_URL:-}" ]; then
    log "Wiring GTFS-RT feed into the national dataset: ${SIRI_RT_URL}"
    awk -v url="$SIRI_RT_URL" '
      { print }
      /path: israel-public-transportation.zip/ && !done {
        print "      rt:"
        print "        - url: " url
        done=1
      }
    ' "${DATA_DIR}/config.yml" > "${DATA_DIR}/config.yml.tmp" \
      && mv "${DATA_DIR}/config.yml.tmp" "${DATA_DIR}/config.yml"
    # Poll a bit faster than the default 60s (the snapshot regenerates
    # every ~30s).
    sed_inplace 's/^  update_interval: .*/  update_interval: 30/' "${DATA_DIR}/config.yml"
  fi

  log "Adding server stanza for UI"
  cat >> "${DATA_DIR}/config.yml" <<EOF

server:
  web_folder: ui
  port: 8080
EOF
else
  log "Config already present, skipping generation"
fi

# 6. Run import if not already done (check for index marker)
if [ ! -d "${DATA_DIR}/data" ]; then
  log "Running MOTIS import (this is the slow step)..."
  docker compose run --rm motis import
  log "Import complete"
else
  log "Index already built, skipping import"
fi

# 7. Start the server
log "Starting MOTIS server..."
docker compose up -d

# 8. Symlink UI assets so web_folder: ui resolves
sleep 2
docker exec nativ-motis ln -sfn /ui /data/ui 2>/dev/null || true
docker compose restart > /dev/null 2>&1 || true

# 9. Wait for server, then health-check
log "Waiting for server to come up..."
for i in 1 2 3 4 5 6 7 8 9 10; do
  sleep 1
  if curl -sf "http://localhost:8080/api/v1/geocode?text=Tel%20Aviv" > /dev/null; then
    log "=== Setup complete — MOTIS responding at http://localhost:8080/ ==="
    exit 0
  fi
done

log "ERROR: server did not respond within 10 seconds"
log "Check logs with: docker compose logs motis"
exit 1
