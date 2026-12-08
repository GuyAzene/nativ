#!/usr/bin/env bash
# BETA. Load MoT's future feed (new format) into the database nativ_beta, as is.
# Never the real database: MoT says this feed is for development and testing
# only (db/beta/README.md).
#
#   db/beta/load-raw.sh                    download the feed, then load it
#   SKIP_DOWNLOAD=1 db/beta/load-raw.sh    load the zips already in data/mot/beta
#
# It loads two of the packages MoT publishes (db/beta/FEED.md explains them):
#   Gtfs_10_days.zip                 the GTFS feed in MoT's new format, 13 files
#   RouteNetworksByDate_10_Days.zip  which line, direction and alternative
#                                    each route_id is, and its network
#
# Every file becomes one table in the "raw" schema, named after the file
# (stops.txt becomes raw.stops). Columns come from the file's header line.
# Names are written in snake_case: GTFS names already are, and
# RouteNetworksByDate.txt becomes raw.route_networks_by_date, with
# OfficeLineId becoming office_line_id. Every column is text: nothing is
# typed, filtered or fixed. At the end, each table's row count is checked
# against its file.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
BASE="https://gtfs.mot.gov.il/gtfsfiles"
ZIPS="Gtfs_10_days.zip RouteNetworksByDate_10_Days.zip"
DIR="$REPO/data/mot/beta"
FEED="$DIR/feed"

psql() { docker exec -i nativ-db psql -U nativ -d nativ_beta -v ON_ERROR_STOP=1 -qAt "$@"; }
snake_case() { sed -E 's/([a-z0-9])([A-Z])/\1_\2/g' | tr '[:upper:]' '[:lower:]'; }

mkdir -p "$DIR"
# The beta has its own database in the same Postgres, so it never touches nativ.
docker exec nativ-db psql -U nativ -d nativ -qAtc "select 1 from pg_database where datname = 'nativ_beta'" | grep -q 1 \
  || docker exec nativ-db createdb -U nativ nativ_beta
rm -rf "$FEED"
mkdir -p "$FEED"
for zip in $ZIPS; do
  if [ -z "${SKIP_DOWNLOAD:-}" ]; then
    # -R keeps MoT's publish time as the file's date.
    curl -fsSL -R --retry 3 -o "$DIR/$zip.part" "$BASE/$zip"
    mv "$DIR/$zip.part" "$DIR/$zip"
  fi
  echo "$zip: $(du -h "$DIR/$zip" | cut -f1), published $(date -r "$DIR/$zip" '+%Y-%m-%d %H:%M')"
  unzip -q -o "$DIR/$zip" -d "$FEED"
done

psql -c "SET client_min_messages = warning" \
     -c "DROP SCHEMA IF EXISTS raw CASCADE" -c "CREATE SCHEMA raw"

for file in "$FEED"/*.txt; do
  table=$(basename "$file" .txt | snake_case)
  start=$SECONDS

  # The header line, turned into a column list:
  #   stop_id,stop_name  ->  "stop_id" text, "stop_name" text
  # MoT's document says files start with a byte-order mark and lines end
  # in CRLF; both are removed from the header if present.
  header=$(head -n 1 "$file" | LC_ALL=C sed $'s/^\xEF\xBB\xBF//; s/\r$//' | snake_case)
  columns=$(echo "$header" | sed 's/^/"/; s/,/" text, "/g; s/$/" text/')

  # MoT never quotes fields: no field contains a comma, and a quote mark is
  # part of the text (ראשל"צ, "Yes Planet"). So quotes must not be treated
  # as CSV quoting. QUOTE is set to a byte that never appears in the feed.
  psql -c "CREATE TABLE raw.$table ($columns)"
  psql -c "COPY raw.$table FROM STDIN WITH (FORMAT csv, HEADER true, QUOTE E'\\x01')" < "$file"

  rows=$(psql -c "SELECT count(*) FROM raw.$table")
  lines=$(( $(wc -l < "$file") - 1 ))
  check=""
  [ "$rows" -eq "$lines" ] || check="  MISMATCH: the file has $lines rows"
  printf '%-28s %10s rows %5ss%s\n' "raw.$table" "$rows" "$((SECONDS - start))" "$check"
done

psql -c "SELECT 'feed valid ' || feed_start_date || ' to ' || feed_end_date FROM raw.feed_info"
