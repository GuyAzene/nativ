#!/usr/bin/env bash
# Refresh GTFS data: download, BOM-strip, reload database
# Portable across macOS (BSD coreutils) and Linux (GNU coreutils)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FEED_URL="https://gtfs.mot.gov.il/gtfsfiles/israel-public-transportation.zip"
DATA_DIR="${SCRIPT_DIR}/data"
LOG="${SCRIPT_DIR}/refresh.log"

log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }

# File size in bytes — GNU stat uses -c, BSD stat uses -f
file_size() {
  stat -c%s "$1" 2>/dev/null || stat -f%z "$1"
}

# In-place edit — GNU sed accepts -i alone, BSD sed needs -i with a backup ext
sed_inplace() {
  if sed --version >/dev/null 2>&1; then
    sed -i "$@"
  else
    sed -i '' "$@"
  fi
}

log "=== Refresh start ==="
mkdir -p "$DATA_DIR"
cd "$DATA_DIR"

# Download to .new first so a failed download doesn't corrupt the existing zip
log "Downloading feed..."
curl -fsSL -o israel-public-transportation.zip.new "$FEED_URL"

SIZE=$(file_size israel-public-transportation.zip.new)
if [ "$SIZE" -lt 50000000 ]; then
  log "ERROR: download is suspiciously small ($SIZE bytes), aborting"
  rm -f israel-public-transportation.zip.new
  exit 1
fi
log "Downloaded $SIZE bytes"

mv -f israel-public-transportation.zip.new israel-public-transportation.zip
unzip -o israel-public-transportation.zip > /dev/null
log "Extracted"

for f in *.txt; do
  sed_inplace '1s/^\xEF\xBB\xBF//' "$f"
done
log "BOM stripped"

cd "$SCRIPT_DIR"
docker cp data/. nativ-pg:/tmp/gtfs/
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < schema.sql > /dev/null
log "Schema reset"
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < import.sql > /dev/null
log "Data imported"
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < post_import.sql > /dev/null
log "Indexes built"

# Sanity check: today's date should be within the calendar window
ACTIVE=$(docker exec -i nativ-pg psql -U nativ -d nativ -tAc \
  "SELECT CURRENT_DATE BETWEEN MIN(start_date) AND MAX(end_date) FROM calendar;")
if [ "$ACTIVE" != "t" ]; then
  log "WARNING: today's date is outside the calendar window — feed may be stale"
fi

# Build the route_headway materialized view (and its dependency
# route_rep_stop). Used by the routing pipeline's risk_premium(headway)
# and missed-cycle buffer. CREATE IF NOT EXISTS handles first run;
# REFRESH CONCURRENTLY handles subsequent runs (unique indexes satisfy
# CONCURRENTLY's requirement). Refresh order: rep_stop first, headway
# second (headway selects from rep_stop).
log "Building route_headway materialized view..."
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < headway.sql > /dev/null
docker exec -i nativ-pg psql -U nativ -d nativ -q \
  -c "REFRESH MATERIALIZED VIEW CONCURRENTLY route_rep_stop;" \
  -c "REFRESH MATERIALIZED VIEW CONCURRENTLY route_headway;" > /dev/null
log "route_headway refreshed"

# Synthesize parent_station + transfers.txt so MOTIS treats clustered
# bus poles as one logical station (eliminates spurious double-transfer
# itineraries like "66 → walk → 7 → walk → 347" where 13721 and 13722
# are physically adjacent poles). The MoT feed never populates these.
log "Enriching GTFS zip with synthetic parent_station + transfers.txt..."
"${SCRIPT_DIR}/../gtfs-enrich/run.sh" "${DATA_DIR}/israel-public-transportation.zip" \
  >> "$LOG" 2>&1

log "=== Refresh complete ==="

# Chain the TLV Busofash (weekend Shabbat-service) feed refresh into the
# isolated `tlv` schema. Same nightly sequence so both feeds stay fresh
# together, but NON-FATAL: a TLV download/import failure must never
# block the national feed (already done above) or the MOTIS rebuild
# (below). The TLV feed is independent of MOTIS for now — routing over
# it is part of the deferred RT integration step.
TLV_REFRESH="${SCRIPT_DIR}/tlv-refresh.sh"
if [ -x "$TLV_REFRESH" ]; then
  log "Chaining TLV feed refresh..."
  if "$TLV_REFRESH"; then
    log "TLV feed refresh complete"
  else
    log "WARNING: TLV feed refresh failed — national feed + MOTIS continue unaffected"
  fi
else
  log "WARNING: $TLV_REFRESH not executable; skipping TLV refresh"
fi

# Chain MOTIS refresh: the routing index must be rebuilt from the same
# GTFS feed we just imported, otherwise MOTIS emits trip_ids that
# don't exist in our trips table and enrichLegsWithHeadway silently
# returns null (every leg's headway becomes null → risk_premium=0 →
# scoring degrades to "missed-cycle is free"). Failure here is
# non-fatal to Postgres but routing will be in degraded state until
# MOTIS is rebuilt; the sync sentinel in plan.ts will surface that
# via degraded_routing=true on responses.
MOTIS_REFRESH="${SCRIPT_DIR}/../motis/refresh.sh"
if [ -x "$MOTIS_REFRESH" ]; then
  log "Chaining MOTIS refresh..."
  if "$MOTIS_REFRESH"; then
    log "MOTIS refresh complete"
  else
    log "ERROR: MOTIS refresh failed — routing will run in degraded state"
    exit 2
  fi
else
  log "WARNING: $MOTIS_REFRESH not executable; skipping chain"
fi
