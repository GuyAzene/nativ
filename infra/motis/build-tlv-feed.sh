#!/usr/bin/env bash
# Build a standalone GTFS zip for the TLV Busofash feed that MOTIS can
# load as a SECOND dataset alongside the national feed.
#
# Stop ids in this feed are the CANONICAL ids produced by the Postgres
# reconciliation (tlv.stop_map): joint stops carry the national stop_id,
# the 41 new stops carry their (collision-safe) id. Emitting canonical
# ids keeps MOTIS-returned stop ids consistent with public.stops, so the
# API's stop lookups (clean names, metadata, intermediate stops) resolve
# for TLV legs exactly as they do for national legs.
#
# MOTIS joins the two datasets at shared physical stations via
# merge_dupes_inter_src (geometry-based), so a rider can transfer
# between a national line and a Busofash line at the same stop.
#
# Prereqs: tlv-merge.sql has run (tlv.stop_map exists, public has the
# merged data). Reads the canonical stops from public, the rest from
# the tlv schema with stop ids remapped.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="${SCRIPT_DIR}/data/tlv-busofash"
ZIP_PATH="${SCRIPT_DIR}/data/tlv-busofash.zip"
TLV_SHAPES="${SCRIPT_DIR}/../postgres/data-tlv/shapes.txt"
LOG="${SCRIPT_DIR}/refresh.log"

log() { echo "[$(date '+%F %T')] [tlv-feed] $*" | tee -a "$LOG"; }

PSQL() { docker exec -i nativ-pg psql -U nativ -d nativ -tA "$@"; }
DUMP() { # DUMP "<select>" "<outfile>"  -> CSV with header
  docker exec -i nativ-pg psql -U nativ -d nativ \
    -c "COPY ($1) TO STDOUT WITH (FORMAT csv, HEADER true)" > "$2"
}

# Guard: the reconciliation map must exist (tlv-merge.sql ran).
HAS_MAP=$(PSQL -c "SELECT to_regclass('tlv.stop_map') IS NOT NULL;")
if [ "$HAS_MAP" != "t" ]; then
  log "ERROR: tlv.stop_map missing — run tlv-merge.sql first; skipping TLV MOTIS feed"
  exit 1
fi

log "Building TLV MOTIS feed..."
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

# agency / routes / trips / calendar / calendar_dates come straight from
# the tlv schema (ids are TLV-native and collision-free with national).
DUMP "SELECT agency_id, agency_name, agency_url, agency_timezone, agency_lang, agency_phone, agency_fare_url FROM tlv.agency" \
     "${OUT_DIR}/agency.txt"
DUMP "SELECT route_id, agency_id, route_short_name, route_long_name, route_desc, route_type, route_color FROM tlv.routes" \
     "${OUT_DIR}/routes.txt"
DUMP "SELECT route_id, service_id, trip_id, trip_headsign, direction_id, shape_id, wheelchair_accessible FROM tlv.trips" \
     "${OUT_DIR}/trips.txt"
DUMP "SELECT service_id, sunday, monday, tuesday, wednesday, thursday, friday, saturday, to_char(start_date,'YYYYMMDD') AS start_date, to_char(end_date,'YYYYMMDD') AS end_date FROM tlv.calendar" \
     "${OUT_DIR}/calendar.txt"
DUMP "SELECT service_id, to_char(date,'YYYYMMDD') AS date, exception_type FROM tlv.calendar_dates" \
     "${OUT_DIR}/calendar_dates.txt"

# stops.txt: the CANONICAL stop rows from public, one per distinct
# pub_stop_id the feed touches (national row for joint stops, the added
# row for new stops).
DUMP "SELECT DISTINCT s.stop_id, s.stop_code, s.stop_name, s.stop_lat, s.stop_lon,
             coalesce(s.location_type,0) AS location_type, s.parent_station
      FROM public.stops s
      JOIN tlv.stop_map m ON m.pub_stop_id = s.stop_id" \
     "${OUT_DIR}/stops.txt"

# stop_times.txt: TLV stop_times with stop_id remapped to canonical.
DUMP "SELECT st.trip_id, st.arrival_time, st.departure_time, m.pub_stop_id AS stop_id,
             st.stop_sequence, st.pickup_type, st.drop_off_type, st.shape_dist_traveled
      FROM tlv.stop_times st
      JOIN tlv.stop_map m ON m.tlv_stop_id = st.stop_id" \
     "${OUT_DIR}/stop_times.txt"

# shapes.txt: copy from the TLV download (shape_ids are TLV-local and
# referenced by trips.shape_id). Optional for routing; kept for railviz.
if [ -f "$TLV_SHAPES" ]; then
  cp "$TLV_SHAPES" "${OUT_DIR}/shapes.txt"
fi

# Zip at the root (GTFS requires the .txt files at the archive root).
# Prefer `zip`; fall back to python3's zipfile so the script works on
# hosts without the zip CLI (e.g. guy-cloud).
rm -f "$ZIP_PATH"
if command -v zip >/dev/null 2>&1; then
  ( cd "$OUT_DIR" && zip -q -r "$ZIP_PATH" ./*.txt )
elif command -v python3 >/dev/null 2>&1; then
  ( cd "$OUT_DIR" && python3 -m zipfile -c "$ZIP_PATH" ./*.txt )
else
  log "ERROR: neither zip nor python3 available to build the feed archive"
  exit 1
fi
log "Wrote $ZIP_PATH ($(wc -c < "$ZIP_PATH") bytes, $(ls "$OUT_DIR"/*.txt | wc -l | tr -d ' ') files)"
