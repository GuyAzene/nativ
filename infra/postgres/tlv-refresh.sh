#!/usr/bin/env bash
# Refresh the Tel Aviv Busofash (weekend Shabbat-service) GTFS feed into
# the isolated `tlv` Postgres schema. Download, BOM-strip, reload.
# Portable across macOS (BSD) and Linux (GNU), same as refresh.sh.
#
# This is a SEPARATE feed from a separate publisher (HopOn Mobility for
# the Tel Aviv municipality), with its own validity windows and its own
# GTFS-RT source. It lives in its own schema so its numeric IDs can't
# collide with the national MoT feed. See tlv-schema.sql for the full
# rationale.
#
# Chained from refresh.sh after the national Postgres refresh so the
# nightly cron pulls both feeds in one sequence. Designed to be
# non-fatal to the caller: a TLV failure must not block the national
# feed or the OTP2 graph rebuild.
#
# Static feed only. The GTFS-RT interface
# (api.busnear.by/external/gtfsrt/export) is deferred to the routing/RT
# integration step and is intentionally not touched here.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FEED_URL="${TLV_GTFS_URL:-https://opendatasource.tel-aviv.gov.il/opendata_ducaments/gtfs.zip}"
DATA_DIR="${SCRIPT_DIR}/data-tlv"
LOG="${SCRIPT_DIR}/refresh.log"

# Minimum plausible download size. The feed is ~1 MB; a truncated or
# error-page response would be far smaller. Floor at 100 KB.
MIN_SIZE=100000

log() { echo "[$(date '+%F %T')] [tlv] $*" | tee -a "$LOG"; }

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

log "=== TLV refresh start ==="
mkdir -p "$DATA_DIR"
cd "$DATA_DIR"

log "Downloading TLV feed..."
curl -fsSL -o gtfs.zip.new "$FEED_URL"

SIZE=$(file_size gtfs.zip.new)
if [ "$SIZE" -lt "$MIN_SIZE" ]; then
  log "ERROR: download is suspiciously small ($SIZE bytes), aborting"
  rm -f gtfs.zip.new
  exit 1
fi
log "Downloaded $SIZE bytes"

mv -f gtfs.zip.new gtfs.zip
# Extract only the files the Postgres import consumes. shapes.txt and
# feed_info.txt stay in the zip (shapes is for route geometry when the
# routing integration lands; feed_info is metadata) but aren't needed
# in Postgres, matching the national feed's "import only what a consumer
# needs" stance.
unzip -o gtfs.zip > /dev/null
log "Extracted"

for f in *.txt; do
  sed_inplace '1s/^\xEF\xBB\xBF//' "$f"
done
log "BOM stripped"

cd "$SCRIPT_DIR"
# Separate container staging dir so the national /tmp/gtfs/ import and
# this one can never read each other's files.
docker exec -i nativ-pg sh -c 'rm -rf /tmp/gtfs-tlv && mkdir -p /tmp/gtfs-tlv'
docker cp data-tlv/. nativ-pg:/tmp/gtfs-tlv/
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < tlv-schema.sql > /dev/null
log "Schema reset (tlv)"
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < tlv-import.sql > /dev/null
log "Data imported (tlv)"
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < tlv-post-import.sql > /dev/null
log "Indexes built (tlv)"

# Sanity check: report row counts and whether today falls in the
# calendar window. Unlike the national feed this is NOT a hard warning
# trigger for being out of window — the Busofash feed only runs
# Fri/Sat + holidays, and its validity window is short by design, so an
# off-window CURRENT_DATE is normal on weekdays.
COUNTS=$(docker exec -i nativ-pg psql -U nativ -d nativ -tAc \
  "SELECT 'routes=' || (SELECT count(*) FROM tlv.routes)
       || ' stops=' || (SELECT count(*) FROM tlv.stops)
       || ' trips=' || (SELECT count(*) FROM tlv.trips)
       || ' stop_times=' || (SELECT count(*) FROM tlv.stop_times);")
log "Loaded: $COUNTS"

WINDOW=$(docker exec -i nativ-pg psql -U nativ -d nativ -tAc \
  "SELECT CURRENT_DATE BETWEEN MIN(start_date) AND MAX(end_date) FROM tlv.calendar;")
if [ "$WINDOW" != "t" ]; then
  log "NOTE: today is outside the tlv calendar window (expected on a stale feed; the MoT-style 10-day staleness does not apply the same way to this short-window weekend feed)"
fi

log "=== TLV refresh complete ==="
