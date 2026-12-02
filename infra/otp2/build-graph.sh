#!/usr/bin/env bash
# Build the OTP routing graph and restart OTP on it.
#
#   infra/otp2/build-graph.sh
#
# Uses the feed zips that infra/postgres/load-feed.sh downloaded, so the
# graph and the database always come from the same feed.
#
# 1. fetch the pinned OTP jar (checksum-verified) and the OSM street map
# 2. stage the inputs: sanitized national + Tel Aviv feeds, OSM, configs, jar
# 3. build the graph in a one-off container whose memory limit is the heap
#    plus overhead (an inherited small limit used to kill the build silently);
#    an out-of-memory failure is reported as such
# 4. copy graph + jar into OTP's volume, restart OTP, wait until it answers
#
# A failed build leaves the previous graph serving. If OTP has to be stopped
# to free memory for the build, it is always started again.
#
# Environment (all optional):
#   NATIV_DATA_DIR      downloads and staging (default <repo>/data)
#   OTP_BUILD_HEAP      Java heap for the build, in GB (default 8: measured peak 9.0 GB
#                       resident, 100 s; 5 runs out of memory)
#   OTP_BUILD_NATIVE=1  build with the host's java, not Docker (Macs whose Docker VM is small)
#   OTP_VOLUME          volume OTP serves from (default: the one volume named *otp2-data);
#                       "none" = build only, install nothing
#   OTP_CONTAINER       the OTP server container (default nativ-otp2)
#   OTP_URL             where to check that OTP is back (default: tries
#                       http://<container>:8080, then http://localhost:8082)
#   OSM_MAX_AGE_DAYS    download a fresh OSM extract when ours is older (default 30)

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
. "$REPO/infra/lib.sh"

OTP_VERSION="2.6.0"
OTP_JAR_URL="https://repo1.maven.org/maven2/org/opentripplanner/otp/$OTP_VERSION/otp-$OTP_VERSION-shaded.jar"
OTP_JAR_SHA1="98364cac37e51b100764971553e649c5c04248a0"
JAVA_IMAGE="eclipse-temurin:21-jre"
OSM_URL="https://download.geofabrik.de/asia/israel-and-palestine-latest.osm.pbf"

DATA_DIR="${NATIV_DATA_DIR:-$REPO/data}"
DOWNLOADS="$DATA_DIR/downloads"
STAGE="$DATA_DIR/otp-build"
JAR="$DOWNLOADS/otp-$OTP_VERSION-shaded.jar"
OSM="$DOWNLOADS/israel-and-palestine-latest.osm.pbf"
HEAP_GB="${OTP_BUILD_HEAP:-8}"
HEAP_GB="${HEAP_GB%[gG]}"
OTP_CONTAINER="${OTP_CONTAINER:-nativ-otp2}"
BUILD_VOLUME="nativ-otp-build"

log_init build-graph "$DATA_DIR/logs/build-graph.log"
require_cmd curl python3 docker

fetch_jar() {
  if [ -f "$JAR" ] && [ "$(shasum "$JAR" 2>/dev/null | cut -d' ' -f1 || sha1sum "$JAR" | cut -d' ' -f1)" = "$OTP_JAR_SHA1" ]; then
    echo "have $JAR"
    return 0
  fi
  mkdir -p "$DOWNLOADS"
  curl -fsSL --retry 3 -o "$JAR.part" "$OTP_JAR_URL"
  local sum
  sum=$(shasum "$JAR.part" 2>/dev/null | cut -d' ' -f1 || sha1sum "$JAR.part" | cut -d' ' -f1)
  if [ "$sum" != "$OTP_JAR_SHA1" ]; then
    rm -f "$JAR.part"
    echo "checksum mismatch: got $sum, expected $OTP_JAR_SHA1"
    return 1
  fi
  mv "$JAR.part" "$JAR"
  echo "downloaded OTP $OTP_VERSION"
}

fetch_osm() {
  if [ -f "$OSM" ] && [ -z "$(find "$OSM" -mtime +"${OSM_MAX_AGE_DAYS:-30}")" ]; then
    echo "have a recent $OSM"
    return 0
  fi
  mkdir -p "$DOWNLOADS"
  curl -fsSL --retry 3 --max-time 1800 -o "$OSM.part" "$OSM_URL"
  [ "$(file_size "$OSM.part")" -gt 50000000 ] || { echo "OSM download too small"; rm -f "$OSM.part"; return 1; }
  mv "$OSM.part" "$OSM"
  echo "downloaded $(file_size "$OSM") bytes"
}

stage_inputs() {
  rm -rf "$STAGE"
  mkdir -p "$STAGE"
  python3 "$HERE/sanitize_gtfs.py" "$DOWNLOADS/israel-public-transportation.zip" "$STAGE/IL.gtfs.zip"
  if [ -f "$DOWNLOADS/tlv-gtfs.zip" ]; then
    python3 "$HERE/sanitize_gtfs.py" "$DOWNLOADS/tlv-gtfs.zip" "$STAGE/TLV.gtfs.zip"
  else
    echo "WARNING: no Tel Aviv weekend feed; the graph has national service only"
  fi
  cp "$OSM" "$STAGE/"
  cp "$HERE"/config/*.json "$STAGE/"
  # build-config lists the TLV feed; drop it when the zip is missing.
  if [ ! -f "$STAGE/TLV.gtfs.zip" ]; then
    python3 - "$STAGE/build-config.json" <<'PY'
import json, sys
p = sys.argv[1]; c = json.load(open(p))
c["transitFeeds"] = [f for f in c["transitFeeds"] if f["feedId"] != "TLV"]
json.dump(c, open(p, "w"), indent=2)
PY
  fi
  cp "$JAR" "$STAGE/otp.jar"
  ls -l "$STAGE"
}

# Memory available to a new process, in MB (Linux only; elsewhere unknown).
mem_available_mb() {
  awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null || true
}

# Steps run in subshells, so "we stopped OTP" is remembered in a file.
STOPPED_FLAG="$DATA_DIR/.otp-stopped-for-build"
restart_serve() {
  if [ -f "$STOPPED_FLAG" ]; then
    docker start "$OTP_CONTAINER" >/dev/null 2>&1 && log "restarted $OTP_CONTAINER" || warn "could not restart $OTP_CONTAINER"
    rm -f "$STOPPED_FLAG"
  fi
}

# Make sure the build fits in memory: the heap + 1 GB for the JVM itself
# (an 8 GB heap peaked at 9.0 GB resident). If not, stop the OTP server for
# the duration of the build.
make_room() {
  local need=$(( HEAP_GB * 1024 + 1024 )) avail
  avail=$(mem_available_mb)
  if [ -z "$avail" ]; then
    echo "cannot measure free memory here; the build needs about ${need} MB"
    return 0
  fi
  echo "free: ${avail} MB, build needs: ${need} MB"
  if [ "$avail" -ge "$need" ]; then return 0; fi
  if docker ps --format '{{.Names}}' | grep -qx "$OTP_CONTAINER"; then
    echo "stopping $OTP_CONTAINER for the build (routing is down until it is restarted)"
    touch "$STOPPED_FLAG"
    docker stop "$OTP_CONTAINER" >/dev/null
    sleep 3
    avail=$(mem_available_mb)
    echo "free after stopping OTP: ${avail} MB"
  fi
  if [ "$avail" -lt "$need" ]; then
    echo "not enough memory to build (${avail} MB free, ${need} MB needed); keeping the current graph"
    return 1
  fi
}

build_in_docker() {
  docker volume create "$BUILD_VOLUME" >/dev/null
  # Stream the staged inputs into the build volume. No host paths are mounted,
  # so this works the same on the host and from inside the nightly ops container.
  tar -C "$STAGE" -cf - . | docker run --rm -i -v "$BUILD_VOLUME":/var/otp "$JAVA_IMAGE" \
    sh -c 'rm -rf /var/otp/* && tar -C /var/otp -xf -'
  docker rm -f nativ-otp-build >/dev/null 2>&1 || true
  docker run --rm --name nativ-otp-build \
    --memory "$(( HEAP_GB * 1024 + 2048 ))m" \
    -v "$BUILD_VOLUME":/var/otp -w /var/otp \
    "$JAVA_IMAGE" java -Xmx"${HEAP_GB}g" -XX:+UseG1GC -jar otp.jar --build --save .
  # Bring the graph back to the staging dir so both build paths end the same way.
  docker run --rm -v "$BUILD_VOLUME":/var/otp "$JAVA_IMAGE" tar -C /var/otp -cf - graph.obj | tar -C "$STAGE" -xf -
}

build_native() {
  require_cmd java
  (cd "$STAGE" && java -Xmx"${HEAP_GB}g" -XX:+UseG1GC -jar otp.jar --build --save .)
}

find_volume() {
  if [ -n "${OTP_VOLUME:-}" ]; then echo "$OTP_VOLUME"; return; fi
  local found
  found=$(docker volume ls -q | grep -E 'otp2-data$' || true)
  [ "$(printf '%s\n' "$found" | grep -c .)" = 1 ] || {
    echo "set OTP_VOLUME: found $(printf '%s\n' "$found" | grep -c .) volumes named *otp2-data" >&2
    return 1
  }
  echo "$found"
}

install_graph() {
  local volume=$1
  # Copy next to the old graph, then rename, so OTP never sees a half-written file.
  tar -C "$STAGE" -cf - graph.obj otp.jar build-config.json router-config.json otp-config.json |
    docker run --rm -i -v "$volume":/var/opentripplanner "$JAVA_IMAGE" sh -c '
      mkdir -p /tmp/new && tar -C /tmp/new -xf - &&
      for f in otp.jar build-config.json router-config.json otp-config.json; do cp /tmp/new/$f /var/opentripplanner/$f; done &&
      cp /tmp/new/graph.obj /var/opentripplanner/graph.obj.new &&
      mv /var/opentripplanner/graph.obj.new /var/opentripplanner/graph.obj'
  docker restart "$OTP_CONTAINER" >/dev/null 2>&1 || docker start "$OTP_CONTAINER" >/dev/null
  rm -f "$STOPPED_FLAG"
}

wait_until_serving() {
  # Inside the nightly ops container OTP is reached by container name; on a
  # dev machine through the published port. Try both unless OTP_URL is set.
  local urls=${OTP_URL:-"http://$OTP_CONTAINER:8080 http://localhost:8082"} url
  for _ in $(seq 1 60); do
    for url in $urls; do
      if curl -fsS --max-time 5 -X POST "$url/otp/routers/default/index/graphql" \
           -H 'content-type: application/json' -d '{"query":"{ feeds { feedId } }"}' 2>/dev/null | grep -q feedId; then
        echo "OTP answers at $url"
        return 0
      fi
    done
    sleep 6
  done
  echo "OTP did not answer at $urls within 6 minutes"
  return 1
}

[ -f "$DOWNLOADS/israel-public-transportation.zip" ] || die "no feed in $DOWNLOADS; run infra/postgres/load-feed.sh first"

step "fetch OTP $OTP_VERSION" fetch_jar
step "fetch OSM street map" fetch_osm
step "stage build inputs" stage_inputs
if [ "${OTP_BUILD_NATIVE:-0}" = 1 ]; then
  step "build graph with host java (heap ${HEAP_GB} GB)" build_native
else
  trap restart_serve EXIT
  step "check memory for the build" make_room
  step "build graph in Docker (heap ${HEAP_GB} GB)" build_in_docker
fi
log "graph: $(file_size "$STAGE/graph.obj") bytes"

if [ "${OTP_VOLUME:-}" = none ]; then
  log "OTP_VOLUME=none: graph left in $STAGE, nothing installed"
else
  VOLUME=$(find_volume) || die "cannot tell which volume OTP serves from"
  step "install graph into $VOLUME and restart $OTP_CONTAINER" install_graph "$VOLUME"
  step "wait until OTP serves the new graph" wait_until_serving
fi
finish
