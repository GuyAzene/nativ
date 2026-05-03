#!/usr/bin/env bash
# Enrich the Israeli MoT GTFS zip with synthesized parent_station rows
# + transfers.txt so MOTIS treats clustered stop poles as one logical
# station. Idempotent — re-running rewrites the zip from scratch using
# the current Postgres data.
#
# Prerequisites:
#   - postgres/refresh.sh has loaded the current GTFS into nativ-pg
#   - python3 in PATH
#
# Output: rewrites the GTFS zip in place (writes to .new, then mv).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GTFS_ZIP="${1:-${SCRIPT_DIR}/../postgres/data/israel-public-transportation.zip}"

if [ ! -f "$GTFS_ZIP" ]; then
  echo "ERROR: GTFS zip not found at $GTFS_ZIP" >&2
  exit 1
fi

TMP_CSV=$(mktemp -d)
trap 'rm -rf "$TMP_CSV"' EXIT

echo "[enrich] computing clusters via Postgres..."
docker exec -i nativ-pg psql -U nativ -d nativ -q < "${SCRIPT_DIR}/cluster.sql"

# psql wrote the CSVs inside the container's /tmp; copy them out.
for f in stations members transfers; do
  docker cp "nativ-pg:/tmp/${f}.csv" "${TMP_CSV}/${f}.csv"
done

echo "[enrich] rewriting GTFS zip..."
python3 "${SCRIPT_DIR}/enrich.py" \
  --in "$GTFS_ZIP" \
  --out "${GTFS_ZIP}.new" \
  --csv-dir "$TMP_CSV"

mv -f "${GTFS_ZIP}.new" "$GTFS_ZIP"
echo "[enrich] done — $GTFS_ZIP enriched in place"
