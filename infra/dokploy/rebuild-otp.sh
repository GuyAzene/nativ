#!/bin/sh
# Dokploy-native OTP2 graph rebuild.
#
# setup.sh builds the graph correctly (a one-off `docker compose run --rm` that
# writes infra/otp2/data/graph.obj), but its SERVE management (`docker compose
# up -d` on container_name nativ-otp2) collides with Dokploy's nativ-otp2. So here
# we drive the lifecycle ourselves:
#   1. stop Dokploy's serve (frees the 8g heap so the 12g build fits),
#   2. run setup.sh to build a FRESH graph from the current feed into
#      infra/otp2/data (its serve-start step errors on the name clash -> ignored),
#   3. verify graph.obj actually got newer,
#   4. sync the fresh graph + sanitized GTFS into the Dokploy otp2 volume,
#   5. restart Dokploy's serve so it loads the new graph.
# If the build fails, the OLD graph stays in the volume and the serve restarts on
# it (graceful: stale but serving), and we exit non-zero so the nightly shows red.
set -eu
REPO="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
OTP="$REPO/infra/otp2"
GRAPH="$OTP/data/graph.obj"
VOL="$(docker volume ls -q | grep -E '_otp2-data$' | head -1)"
log() { echo "[rebuild-otp $(date '+%H:%M:%S')] $*"; }
[ -n "$VOL" ] || { log "ERROR: Dokploy otp2 volume not found"; exit 1; }

PREV=$(stat -c %Y "$GRAPH" 2>/dev/null || echo 0)

log "stopping Dokploy OTP serve (frees RAM for the build)"
docker stop nativ-otp2 >/dev/null 2>&1 || true

log "building fresh graph via setup.sh (the serve-start name clash is expected, ignored)"
bash "$OTP/setup.sh" || true

NEW=$(stat -c %Y "$GRAPH" 2>/dev/null || echo 0)
if [ "$NEW" -le "$PREV" ]; then
  log "ERROR: graph.obj not rebuilt (mtime unchanged) — restarting old serve, aborting"
  docker start nativ-otp2 >/dev/null 2>&1 || true
  exit 1
fi

log "graph rebuilt; syncing graph.obj + GTFS into the Dokploy volume"
docker run --rm -v "$VOL":/v -v "$OTP/data":/d:ro alpine sh -c \
  'cp -a /d/graph.obj /v/graph.obj && cp -a /d/israel-public-transportation.zip /v/ 2>/dev/null; cp -a /d/*config.json /v/ 2>/dev/null; true'

log "restarting Dokploy OTP serve with the fresh graph"
docker start nativ-otp2 >/dev/null 2>&1
log "done"
