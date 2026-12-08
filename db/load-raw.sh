#!/usr/bin/env bash
# Load MoT's current GTFS feed into the database, as is.
#
#   db/load-raw.sh                    download the feed, then load it
#   SKIP_DOWNLOAD=1 db/load-raw.sh    load the zip already in data/mot/current
#
# The feed is israel-public-transportation.zip, which MoT republishes every
# night. MoT says it is the only feed to use for anything riders see
# (db/FEED.md). The future feed, in MoT's new format, is in db/beta.
#
# Every file becomes one table in the "raw" schema, named after the file
# (stops.txt becomes raw.stops), with the file's header line as columns.
# Every column is text: nothing is typed, filtered or fixed. At the end,
# each table's row count is checked against its file.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
URL="https://gtfs.mot.gov.il/gtfsfiles/israel-public-transportation.zip"
DIR="$REPO/data/mot/current"
ZIP="$DIR/israel-public-transportation.zip"
FEED="$DIR/feed"

psql() { docker exec -i nativ-db psql -U nativ -d nativ -v ON_ERROR_STOP=1 -qAt "$@"; }

mkdir -p "$DIR"
if [ -z "${SKIP_DOWNLOAD:-}" ]; then
  # -R keeps MoT's publish time as the file's date.
  curl -fsSL -R --retry 3 -o "$ZIP.part" "$URL"
  mv "$ZIP.part" "$ZIP"
fi
echo "israel-public-transportation.zip: $(du -h "$ZIP" | cut -f1), published $(date -r "$ZIP" '+%Y-%m-%d %H:%M')"
rm -rf "$FEED"
unzip -q -o "$ZIP" -d "$FEED"

psql -c "SET client_min_messages = warning" \
     -c "DROP SCHEMA IF EXISTS raw CASCADE" -c "CREATE SCHEMA raw"

for file in "$FEED"/*.txt; do
  table=$(basename "$file" .txt)
  start=$SECONDS

  # The header line, turned into a column list:
  #   stop_id,stop_name  ->  "stop_id" text, "stop_name" text
  # MoT's files start with a byte-order mark and lines end in CRLF; both are
  # removed from the header.
  header=$(head -n 1 "$file" | LC_ALL=C sed $'s/^\xEF\xBB\xBF//; s/\r$//')
  columns=$(echo "$header" | sed 's/^/"/; s/,/" text, "/g; s/$/" text/')

  # MoT never quotes fields: no field contains a comma, and a quote mark is
  # part of the text (ראשל"צ). So quotes must not be treated as CSV quoting.
  # QUOTE is set to a byte that never appears in the feed.
  psql -c "CREATE TABLE raw.$table ($columns)"
  psql -c "COPY raw.$table FROM STDIN WITH (FORMAT csv, HEADER true, QUOTE E'\\x01')" < "$file"

  rows=$(psql -c "SELECT count(*) FROM raw.$table")
  lines=$(( $(wc -l < "$file") - 1 ))
  check=""
  [ "$rows" -eq "$lines" ] || check="  MISMATCH: the file has $lines rows"
  printf '%-22s %10s rows %5ss%s\n' "raw.$table" "$rows" "$((SECONDS - start))" "$check"
done

psql -c "SELECT 'service dates ' || min(start_date) || ' to ' || max(end_date) FROM raw.calendar"
