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

log "stopping OTP serve (frees RAM); sizing the build heap to fit (no swap)"
docker stop nativ-otp2 >/dev/null 2>&1 || true
# ALWAYS bring serve back. On success we restart explicitly below; on ANY failure / cancel /
# kill this trap restarts otp2 on the OLD graph so routing is never left down (the 2026-06-09
# cancel left the build mid-flight; without this otp2 would have stayed stopped).
trap 'docker rm -f nativ-otp-build >/dev/null 2>&1 || true; docker start nativ-otp2 >/dev/null 2>&1 || true' EXIT INT TERM
sleep 3  # let the freed memory settle before measuring

# Adaptive heap: the build must fit in RAM, not swap — a 12g build swapping against pg + api +
# Dokploy's own stack on the 23GB box made it crawl ~1h+ and get cancelled. Use
# min(requested, free - 3g headroom); skip (keep the old graph) if critically low.
req=$(printf '%s' "${OTP2_BUILD_XMX:-12g}" | tr -dc '0-9'); [ -n "$req" ] || req=12
avail=$(awk '/^MemAvailable:/{print int($2/1048576)}' /proc/meminfo 2>/dev/null || echo 0)
heap=$(( avail - 3 )); [ "$heap" -gt "$req" ] && heap="$req"
if [ "$heap" -lt 6 ]; then
  log "WARNING: only ${avail}GB free after stopping otp2 — too low to build safely; keeping the existing graph"
  exit 1
fi
log "building graph IN the volume (heap ${heap}g, ${avail}GB free)"
docker rm -f nativ-otp-build >/dev/null 2>&1 || true
if docker run --rm --name nativ-otp-build -v "$VOL":/var/opentripplanner \
     -e JAVA_TOOL_OPTIONS="-Xmx${heap}g -XX:+UseG1GC" \
     eclipse-temurin:21-jre \
     java -jar /var/opentripplanner/otp.jar --build --save /var/opentripplanner; then
  trap - EXIT INT TERM   # success — restart + wait explicitly (don't double-start via the trap)
  log "graph built; restarting serve with the fresh graph"
  docker start nativ-otp2 >/dev/null 2>&1
  # Wait for OTP to LOAD the graph + start serving before returning. Loading a ~12GB graph
  # takes ~30-60s; without this the nightly's next step (health, a real /plan) races a
  # not-yet-ready engine and false-fails the whole run. Non-fatal timeout (the health step
  # is the real gate). Reachable from the ops container on dokploy-network.
  log "waiting for OTP to load the graph + serve (so health doesn't race it)..."
  ready=0
  for _ in $(seq 1 50); do
    if curl -fsS --max-time 3 "${OTP2_HEALTH_URL:-http://nativ-otp2:8080/otp}" >/dev/null 2>&1; then ready=1; break; fi
    sleep 6
  done
  [ "$ready" = 1 ] && log "OTP serving" || log "WARNING: OTP readiness not confirmed in ~5min (continuing)"
  log "done"
else
  log "ERROR: OTP build failed — the trap restarts serve on the OLD graph (graceful)"
  exit 1
fi
