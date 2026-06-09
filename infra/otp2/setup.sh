#!/usr/bin/env bash
# Idempotent OTP2 setup. Brings the OTP2 engine up from any state: download the
# pinned jar, prepare the data dir (OSM + sanitized national GTFS + configs),
# BUILD the graph, then SERVE it via docker compose.
#
#   ./setup.sh            # full setup / rebuild
#
# The graph build runs in a one-off container with a large heap. The OTP2 serve
# container is stopped only for the build and ALWAYS restarted (trap), so a failed
# build can never leave routing down. On macOS dev boxes where Docker memory is
# capped below the build heap, build natively instead (java -Xmx12g -jar
# otp-*-shaded.jar --build --save data) and just `docker compose up -d` here.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The local graph build serves via the repo-root compose (so compose.override.yml's otp2
# bind-mounts — ./infra/otp2/data + the jar — and the loopback port apply). The Dokploy
# path never reaches here (OTP_PREP_ONLY exits earlier; rebuild-otp.sh builds in-volume).
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
DATA="${SCRIPT_DIR}/data"
OTP_VERSION="2.6.0"
JAR="${SCRIPT_DIR}/otp-${OTP_VERSION}-shaded.jar"
JAR_URL="${OTP_JAR_URL:-https://repo1.maven.org/maven2/org/opentripplanner/otp/${OTP_VERSION}/otp-${OTP_VERSION}-shaded.jar}"
OSM="israel-and-palestine-latest.osm.pbf"
OSM_URL="${OSM_URL:-https://download.geofabrik.de/asia/israel-and-palestine-latest.osm.pbf}"
FEED_URL="${MOT_GTFS_URL:-https://gtfs.mot.gov.il/gtfsfiles/israel-public-transportation.zip}"
GTFS="israel-public-transportation.zip"

log() { echo "[otp2-setup] $*"; }

mkdir -p "$DATA"

# Per-machine .env (UID/GID so the container can write the bind-mounted data/).
if [ ! -f "${SCRIPT_DIR}/.env" ]; then
  log "writing .env (UID/GID + heaps)"
  cat > "${SCRIPT_DIR}/.env" <<EOF
OTP2_UID=$(id -u)
OTP2_GID=$(id -g)
OTP2_SERVE_XMX=8g
OTP2_BUILD_XMX=12g
EOF
fi
# shellcheck disable=SC1091
set -a; . "${SCRIPT_DIR}/.env"; set +a

# 1. OTP2 jar
if [ ! -f "$JAR" ]; then
  log "downloading OTP ${OTP_VERSION} shaded jar (~187 MB)"
  curl -fsSL -o "$JAR" "$JAR_URL"
fi

# 2. OSM extract — download from Geofabrik if not already present.
if [ ! -f "${DATA}/${OSM}" ]; then
  log "downloading OSM extract from Geofabrik"
  curl -fsSL -o "${DATA}/${OSM}" "$OSM_URL"
fi

# 3. National GTFS — RAW from MoT (OTP2 builds its own OSM walk-transfers, so it
#    uses the raw feed; OTP2 builds its own OSM walk-transfers). Then sanitize
#    for OTP2's strict GTFS parser:
#      - backfill empty agency_url   (required field)
#      - drop old-format translations.txt + fare files (unparseable / unneeded)
#      - remap route_type 8 -> 3     (sherut; 8 is not a valid GTFS type)
#      - flatten location_type to 0  (MoT marks stations location_type=1 yet
#                                      references them in stop_times — invalid)
log "downloading raw national GTFS"
curl -fsSL -o "${DATA}/${GTFS}" "$FEED_URL"
log "sanitizing GTFS for OTP2"
python3 - "${DATA}/${GTFS}" <<'PY'
import sys, zipfile, csv, io, os
src = sys.argv[1]; dst = src + ".tmp"
drop = {"translations.txt", "fare_attributes.txt", "fare_rules.txt"}
zin = zipfile.ZipFile(src); zout = zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED)
stats = {"agency_url": 0, "route_type8": 0, "location_type": 0}
for it in zin.infolist():
    name = it.filename
    if name in drop:
        continue
    data = zin.read(name)
    if name == "agency.txt":
        rows = list(csv.reader(io.StringIO(data.decode("utf-8-sig"))))
        ui = rows[0].index("agency_url")
        for r in rows[1:]:
            if len(r) > ui and r[ui].strip() == "":
                r[ui] = "https://www.gov.il"; stats["agency_url"] += 1
        o = io.StringIO(); csv.writer(o).writerows(rows); data = o.getvalue().encode()
    elif name == "routes.txt":
        rows = list(csv.reader(io.StringIO(data.decode("utf-8-sig"))))
        ti = rows[0].index("route_type")
        for r in rows[1:]:
            if len(r) > ti and r[ti] == "8":
                r[ti] = "3"; stats["route_type8"] += 1
        o = io.StringIO(); csv.writer(o).writerows(rows); data = o.getvalue().encode()
    elif name == "stops.txt":
        rows = list(csv.reader(io.StringIO(data.decode("utf-8-sig"))))
        h = rows[0]; lt = h.index("location_type"); ps = h.index("parent_station")
        for r in rows[1:]:
            if len(r) > lt and r[lt] not in ("", "0"):
                r[lt] = "0"; stats["location_type"] += 1
            if len(r) > ps:
                r[ps] = ""
        o = io.StringIO(); csv.writer(o).writerows(rows); data = o.getvalue().encode()
    zout.writestr(name, data)
zin.close(); zout.close(); os.replace(dst, src)
print(f"[otp2-setup]   sanitized: agency_url+{stats['agency_url']} "
      f"route_type8->3={stats['route_type8']} flattened_stations={stats['location_type']} "
      f"dropped={sorted(drop)}")
PY

# 4. configs into the build dir
cp -f "${SCRIPT_DIR}/config/"*.json "${DATA}/"

# Prep-only mode (Dokploy nightly): the OSM + sanitized GTFS + configs are now
# staged in DATA. infra/dokploy/rebuild-otp.sh takes over the build (directly into
# the Dokploy-managed volume), because this script's compose-based build both
# collides with Dokploy's nativ-otp2 container and can't resolve relative bind
# paths when invoked from inside the ops container. Stop here.
if [ -n "${OTP_PREP_ONLY:-}" ]; then
  log "prep-only: OSM + sanitized GTFS + configs staged in ${DATA}; skipping build"
  exit 0
fi

# 5. build the graph with the OTP2 serve container stopped to free RAM; ALWAYS
#    restart it after. The 2026-06-03 host freeze was an OOM livelock on a swapless
#    box, with the build heap overlapping the serve heap. Guard against a repeat:
#    skip the build (non-fatal) when RAM+swap can't hold it.
restart_engines() {
  ( cd "$REPO_ROOT" && docker compose up -d otp2 ) >/dev/null 2>&1 || true
}

# Memory precheck (Linux). Need ~build heap + 2g overhead. If RAM+swap is below
# that, leave the existing graph serving rather than risk wedging the whole host.
build_mb=$(printf '%s' "${OTP2_BUILD_XMX:-12g}" | awk 'BEGIN{IGNORECASE=1} /g$/{print int($0)*1024; next} /m$/{print int($0); next} {print int($0/1048576)}')
need_mb=$(( build_mb + 2048 ))
if [ -r /proc/meminfo ]; then
  avail_mb=$(awk '/^MemAvailable:/{a=$2} /^SwapFree:/{s=$2} END{print int((a+s)/1024)}' /proc/meminfo)
  if [ "${avail_mb:-0}" -lt "$need_mb" ]; then
    log "WARNING: only ${avail_mb}MB RAM+swap free; OTP2 build needs ~${need_mb}MB — SKIPPING build (existing graph keeps serving). Add swap or free memory."
    exit 0
  fi
  log "memory ok: ${avail_mb}MB RAM+swap free, build needs ~${need_mb}MB"
fi

log "stopping OTP2 serve for the OTP2 graph build"
( cd "$REPO_ROOT" && docker compose stop otp2 ) >/dev/null 2>&1 || true
trap restart_engines EXIT
log "building OTP2 graph (heap ${OTP2_BUILD_XMX:-12g})"
( cd "$REPO_ROOT" && docker compose run --rm \
    -e JAVA_TOOL_OPTIONS="-Xmx${OTP2_BUILD_XMX:-12g} -XX:+UseG1GC" \
    otp2 java -jar /var/opentripplanner/otp.jar --build --save /var/opentripplanner )
trap - EXIT
restart_engines
log "OTP2 restarted"

# 6. serve
log "starting OTP2 server"
( cd "$REPO_ROOT" && docker compose up -d otp2 )

# 7. health check (GraphQL plan, in-window weekday)
log "health check..."
for i in $(seq 1 40); do
  if curl -s --max-time 3 "http://localhost:8082/otp" >/dev/null 2>&1; then
    log "OTP2 serving on :8082 (GraphQL at /otp/routers/default/index/graphql)"
    exit 0
  fi
  sleep 3
done
log "WARNING: OTP2 did not become healthy within ~2 min; check 'docker compose logs'"
exit 1
