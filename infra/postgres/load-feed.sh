#!/usr/bin/env bash
# Load the current transit feeds into Postgres.
#
#   infra/postgres/load-feed.sh
#
# 1. download the national MoT feed and the Tel Aviv weekend feed
# 2. recreate the GTFS tables and load the national feed (columns by name)
# 3. load + merge the Tel Aviv feed (optional: a failure is a warning)
# 4. rebuild everything derived from the feed (stations, shapes, headways,
#    bundle lookups, realtime ETA functions)
# 5. validate the result (fails the run if the feed looks broken)
#
# Every step is logged with timing; any failure stops the script non-zero.
# The OTP routing graph is built separately (infra/otp2/build-graph.sh) from
# the zip this script downloads; infra/refresh.sh runs both in order.
#
# Environment (all optional):
#   NATIV_DATA_DIR   where downloads live (default: <repo>/data)
#   PG_CONTAINER     the Postgres container (default: nativ-pg)
#   MOT_GTFS_URL     national feed URL
#   TLV_GTFS_URL     Tel Aviv weekend feed URL ("" to skip it)
#   SKIP_DOWNLOAD=1  reuse the zips already in $NATIV_DATA_DIR/downloads

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
. "$REPO/infra/lib.sh"

DATA_DIR="${NATIV_DATA_DIR:-$REPO/data}"
NATIONAL_URL="${MOT_GTFS_URL:-https://gtfs.mot.gov.il/gtfsfiles/israel-public-transportation.zip}"
TLV_URL="${TLV_GTFS_URL-https://opendatasource.tel-aviv.gov.il/opendata_ducaments/gtfs.zip}"
NATIONAL_ZIP="$DATA_DIR/downloads/israel-public-transportation.zip"
TLV_ZIP="$DATA_DIR/downloads/tlv-gtfs.zip"
SQL="$HERE/sql"

log_init load-feed "$DATA_DIR/logs/load-feed.log"
require_cmd curl unzip docker

# download <url> <dest> <min-bytes>: fetch to a temp name, check the size,
# then move into place, so a failed download never replaces a good file.
download() {
  local url=$1 dest=$2 min=$3
  mkdir -p "$(dirname "$dest")"
  curl -fsSL --retry 3 --retry-delay 10 --max-time 900 -o "$dest.part" "$url"
  local size
  size=$(file_size "$dest.part")
  if [ "$size" -lt "$min" ]; then
    rm -f "$dest.part"
    echo "download is only $size bytes (expected at least $min); keeping the previous file"
    return 1
  fi
  mv -f "$dest.part" "$dest"
  echo "downloaded $size bytes from $url"
}

# unpack <zip> <dir>: a clean extract (no stale files from an older feed).
unpack() {
  rm -rf "$2"
  mkdir -p "$2"
  unzip -q -o "$1" -d "$2"
  ls -l "$2"
}

# copy_into_db <host-dir> <container-dir>
copy_into_db() {
  docker exec "$PG_CONTAINER" sh -c "rm -rf '$2' && mkdir -p '$2'"
  docker cp "$1/." "$PG_CONTAINER:$2/"
}

have_tlv=0
if [ "${SKIP_DOWNLOAD:-0}" = "1" ]; then
  log "SKIP_DOWNLOAD=1: reusing the zips in $DATA_DIR/downloads"
  [ -f "$NATIONAL_ZIP" ] || die "no national feed at $NATIONAL_ZIP"
  [ -n "$TLV_URL" ] && [ -f "$TLV_ZIP" ] && have_tlv=1
else
  step "download national feed" download "$NATIONAL_URL" "$NATIONAL_ZIP" 50000000
  if [ -n "$TLV_URL" ]; then
    optional_step "download Tel Aviv weekend feed (optional)" download "$TLV_URL" "$TLV_ZIP" 100000
  fi
  [ -n "$TLV_URL" ] && [ -f "$TLV_ZIP" ] && have_tlv=1
fi

step "unpack national feed" unpack "$NATIONAL_ZIP" "$DATA_DIR/gtfs/national"
if [ "$have_tlv" = 1 ]; then
  optional_step "unpack Tel Aviv weekend feed (optional)" unpack "$TLV_ZIP" "$DATA_DIR/gtfs/tlv" || true
fi

step "database is reachable ($PG_CONTAINER)" psql_value "SELECT version()"
step "copy feed files into the database container" copy_into_db "$DATA_DIR/gtfs/national" /tmp/gtfs/national
step "create the gtfs_load() loader" psql_file "$SQL/gtfs_load.sql"
step "recreate the GTFS tables" psql_file "$SQL/schema.sql"
step "load the national feed" psql_file "$SQL/load_national.sql"
step "build indexes" psql_file "$SQL/indexes.sql"

if [ "$have_tlv" = 1 ]; then
  optional_step "copy Tel Aviv feed into the database container (optional)" \
    copy_into_db "$DATA_DIR/gtfs/tlv" /tmp/gtfs/tlv
  optional_step "load the Tel Aviv weekend feed (optional)" psql_file "$SQL/tlv_load.sql"
  if [ "$(psql_value "SELECT count(*) FROM tlv.stop_times" 2>/dev/null || echo 0)" -gt 0 ]; then
    optional_step "merge the Tel Aviv weekend feed into the national tables (optional)" \
      psql_file "$SQL/tlv_merge.sql"
  else
    warn "Tel Aviv weekend feed not loaded; weekend Busofash lines are missing until the next run"
  fi
else
  warn "no Tel Aviv weekend feed this run; weekend Busofash lines are missing until the next run"
fi

step "group street poles into stations" psql_file "$SQL/stop_clusters.sql"
step "build route shapes" psql_file "$SQL/shapes.sql"
step "compute headways" psql_file "$SQL/headway.sql"
step "build bundle lookups" psql_file "$SQL/bundles.sql"
step "line reliability table" psql_file "$SQL/line_reliability.sql"
step "realtime: day types" psql_file "$SQL/realtime/calendar.sql"
step "realtime: stop-to-stop segments" psql_file "$SQL/realtime/seg_def.sql"
step "realtime: observed segment times" psql_file "$SQL/realtime/seg_runtime.sql"
step "realtime: position ETA functions" psql_file "$SQL/realtime/rt_eta.sql"
step "realtime: vehicle position archive" psql_file "$SQL/realtime/archive.sql"
step "realtime: ETA benchmark functions" psql_file "$SQL/realtime/benchmark.sql"
optional_step "realtime: archive upkeep + segment-time rollup (optional)" \
  psql_file "$SQL/realtime/archive_maintain.sql"
step "validate the loaded feed" psql_file "$SQL/validate.sql"
step "remove feed copies from the database container" \
  docker exec "$PG_CONTAINER" rm -rf /tmp/gtfs

finish
