#!/usr/bin/env bash
# Download the street map MOTIS walks on: OpenStreetMap's Israel and
# Palestine extract from Geofabrik, checked against Geofabrik's checksum.
#
#   motis/download-osm.sh     then motis/build.sh to use it
#
# Geofabrik rebuilds the file every night, but streets change slowly, so
# this is run by hand when we want a newer map, not with every refresh.
# The map is OpenStreetMap's (ODbL): anything we show that is drawn from it
# credits "© OpenStreetMap contributors".
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
URL="https://download.geofabrik.de/asia/israel-and-palestine/israel-and-palestine-latest.osm.pbf"
DIR="$REPO/motis/data/osm"
PBF="$DIR/israel-and-palestine-latest.osm.pbf"

mkdir -p "$DIR"
# -R keeps Geofabrik's date as the file's date.
curl -fsSL -R --retry 3 -o "$PBF.part" "$URL"
want=$(curl -fsSL --retry 3 "$URL.md5" | cut -d' ' -f1)
got=$(md5 -q "$PBF.part")
if [ "$want" != "$got" ]; then
  rm -f "$PBF.part"
  echo "stopped: the download doesn't match Geofabrik's checksum" >&2
  exit 1
fi
mv "$PBF.part" "$PBF"
echo "$(basename "$PBF"): $(du -h "$PBF" | cut -f1), from $(date -r "$PBF" '+%Y-%m-%d %H:%M')"
