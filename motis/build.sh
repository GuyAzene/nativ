#!/usr/bin/env bash
# Build MOTIS's data from MoT's feed, check it, swap it in for the old data
# and restart the server on it. If any step fails before the swap, the old
# data stays and the server keeps using it.
#
#   motis/build.sh      after db/load-raw.sh has fetched the feed, and
#                       motis/download-osm.sh the street map
#
# MOTIS runs in Docker (compose.yml at the root): the motis-build service
# builds the data, the motis service serves it.
#
# Two checks before the new data goes live:
#   - MOTIS loaded at least 99% of the feed's runs (the same 1% limit as the
#     clean layer's too_much_dropped rule);
#   - the timetable reaches at least a week ahead.
# The previous data is kept in motis/data/old, to go back by hand.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"

NEW=motis/data/new
LIVE=motis/data/current
OLD=motis/data/old
ZIP=db/data/current/israel-public-transportation.zip
OSM=motis/data/osm/israel-and-palestine-latest.osm.pbf

[ -f "$ZIP" ] || { echo "no feed: run db/load-raw.sh" >&2; exit 1; }
[ -f "$OSM" ] || { echo "no street map: run motis/download-osm.sh" >&2; exit 1; }

mkdir -p motis/data
rm -rf "$NEW"
start=$SECONDS
docker compose --progress quiet run --rm --no-TTY motis-build > motis/data/import.log
echo "MOTIS data built in $((SECONDS - start)) s"

feed_runs=$(( $(unzip -p "$ZIP" trips.txt | wc -l) - 1 ))
python3 -I - "$NEW/timetable_metrics.json" "$feed_runs" <<'EOF'
import datetime, json, sys
m = json.load(open(sys.argv[1]))["feeds"][0]
feed_runs = int(sys.argv[2])
week = (datetime.date.today() + datetime.timedelta(days=7)).isoformat()
print(f"MOTIS loaded {m['noTrips']} of {feed_runs} runs and {m['noLocations']} stops, "
      f"days {m['firstDay']} to {m['lastDay']}")
if m["noTrips"] < 0.99 * feed_runs:
    sys.exit(f"stopped: MOTIS dropped more than 1% of the feed's runs")
if m["lastDay"] < week:
    sys.exit(f"stopped: the timetable ends {m['lastDay']}, less than a week ahead")
EOF

rm -rf "$OLD"
if [ -d "$LIVE" ]; then mv "$LIVE" "$OLD"; fi
mv "$NEW" "$LIVE"
echo "new MOTIS data is in $LIVE"

# The server reads its data once, when it starts. Recreating the container
# restarts it on the new data, and starts it if it wasn't running.
docker compose --progress quiet up -d --force-recreate motis
for _ in $(seq 60); do
  if curl -sf -o /dev/null http://127.0.0.1:8090/api/v1/health; then
    echo "MOTIS server is up on the new data"
    exit 0
  fi
  sleep 1
done
echo "MOTIS server didn't come up within a minute: docker compose logs motis" >&2
exit 1
