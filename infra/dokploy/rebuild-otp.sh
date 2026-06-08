#!/bin/sh
# Dokploy-native OTP2 graph rebuild.
#
# Runs from the ops container (Dokploy nightly) OR directly on the host. The build
# is done DIRECTLY in the Dokploy-managed otp2 volume:
#   1. setup.sh (OTP_PREP_ONLY) downloads + sanitizes the fresh feed into
#      infra/otp2/data (no build),
#   2. sync the fresh OSM + GTFS + configs INTO the otp2 volume,
#   3. stop Dokploy's serve (frees the 8g heap so the 12g build fits),
#   4. build the graph IN the volume with the volume's own jar — a single
#      `docker run` with only the named volume (host-managed, so no bind-path
#      resolution problem when launched from inside the ops container, and the
#      jar is the valid one already seeded in the volume),
#   5. restart the serve so it loads the fresh graph.
# A failed build leaves the OLD graph.obj in the volume untouched, so the serve
# restarts on it (graceful) and we exit non-zero (the nightly shows red).
#
# HOST_REPO: the host's repo path used for `docker -v` SOURCE paths (the host
# daemon resolves them). The Dokploy launcher passes /home/guy/nativ; on the host
# it defaults to the repo root.
set -eu
REPO="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
HOST_REPO="${HOST_REPO:-$REPO}"
OTP="$REPO/infra/otp2"
VOL="$(docker volume ls -q | grep -E '_otp2-data$' | head -1)"
log() { echo "[rebuild-otp $(date '+%H:%M:%S')] $*"; }
[ -n "$VOL" ] || { log "ERROR: Dokploy otp2 volume not found"; exit 1; }

log "prep: download + sanitize the fresh feed (no build)"
OTP_PREP_ONLY=1 bash "$OTP/setup.sh"   # setup.sh is bash (BASH_SOURCE-based dir + bashisms)

log "syncing fresh build inputs (GTFS + OSM + configs) into the volume ($VOL)"
docker rm -f nativ-otp-sync >/dev/null 2>&1 || true
docker run --rm --name nativ-otp-sync -v "$VOL":/v -v "$HOST_REPO/infra/otp2/data":/d:ro alpine sh -c \
  'cp -a /d/israel-public-transportation.zip /v/ && cp -a /d/israel-and-palestine-latest.osm.pbf /v/ && cp -a /d/*config.json /v/ && echo synced'

log "stopping OTP serve (frees RAM), building graph IN the volume (heap ${OTP2_BUILD_XMX:-12g})"
docker stop nativ-otp2 >/dev/null 2>&1 || true
docker rm -f nativ-otp-build >/dev/null 2>&1 || true
if docker run --rm --name nativ-otp-build -v "$VOL":/var/opentripplanner \
     -e JAVA_TOOL_OPTIONS="-Xmx${OTP2_BUILD_XMX:-12g} -XX:+UseG1GC" \
     eclipse-temurin:21-jre \
     java -jar /var/opentripplanner/otp.jar --build --save /var/opentripplanner; then
  log "graph built; restarting serve with the fresh graph"
  docker start nativ-otp2 >/dev/null 2>&1
  log "done"
else
  log "ERROR: OTP build failed — restarting serve on the OLD graph (graceful)"
  docker start nativ-otp2 >/dev/null 2>&1 || true
  exit 1
fi
