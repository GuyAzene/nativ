#!/usr/bin/env bash
# The refresh: take MoT's new feed and rebuild everything made from it.
# Each step runs only if the one before it worked, so a bad feed leaves
# yesterday's data in place.
#
#   scripts/refresh.sh
#
#   1. db/load-raw.sh     download the feed and load it as is
#   2. db/build-clean.sh  build and check the clean layer; fails if more
#                         than 1% of runs would be dropped
#   3. motis/build.sh     rebuild MOTIS's data, check it, restart MOTIS
#
# Run by hand for now. MoT publishes a new feed every night, around 19:40.
# Needs Docker running (the database, see compose.yml).
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"

# One refresh at a time. A lock left by a refresh that died is taken over.
LOCK=data/refresh.lock
mkdir -p data
if ! mkdir "$LOCK" 2> /dev/null; then
  if kill -0 "$(cat "$LOCK/pid" 2> /dev/null)" 2> /dev/null; then
    echo "another refresh is running (pid $(cat "$LOCK/pid"))" >&2
    exit 1
  fi
  rm -rf "$LOCK" && mkdir "$LOCK"
fi
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT

echo "== refresh started $(date '+%Y-%m-%d %H:%M')"
db/load-raw.sh
db/build-clean.sh
motis/build.sh
echo "== refresh done in $SECONDS s"
