#!/usr/bin/env bash
# Refresh GTFS data: download, BOM-strip, reload database
# Portable across macOS (BSD coreutils) and Linux (GNU coreutils)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FEED_URL="${MOT_GTFS_URL:-https://gtfs.mot.gov.il/gtfsfiles/israel-public-transportation.zip}"
DATA_DIR="${SCRIPT_DIR}/data"
LOG="${SCRIPT_DIR}/refresh.log"

log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }

# File size in bytes — GNU stat uses -c, BSD stat uses -f
file_size() {
  stat -c%s "$1" 2>/dev/null || stat -f%z "$1"
}

# In-place edit — GNU sed accepts -i alone, BSD sed needs -i with a backup ext
sed_inplace() {
  if sed --version >/dev/null 2>&1; then
    sed -i "$@"
  else
    sed -i '' "$@"
  fi
}

log "=== Refresh start ==="
mkdir -p "$DATA_DIR"
cd "$DATA_DIR"

# Download to .new first so a failed download doesn't corrupt the existing zip
log "Downloading feed..."
curl -fsSL -o israel-public-transportation.zip.new "$FEED_URL"

SIZE=$(file_size israel-public-transportation.zip.new)
if [ "$SIZE" -lt 50000000 ]; then
  log "ERROR: download is suspiciously small ($SIZE bytes), aborting"
  rm -f israel-public-transportation.zip.new
  exit 1
fi
log "Downloaded $SIZE bytes"

mv -f israel-public-transportation.zip.new israel-public-transportation.zip
unzip -o israel-public-transportation.zip > /dev/null
log "Extracted"

for f in *.txt; do
  sed_inplace '1s/^\xEF\xBB\xBF//' "$f"
done
log "BOM stripped"

cd "$SCRIPT_DIR"
docker cp data/. nativ-pg:/tmp/gtfs/
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < schema.sql > /dev/null
log "Schema reset"
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < import.sql > /dev/null
log "Data imported"
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < post_import.sql > /dev/null
log "Indexes built"
# Build per-shape LineString geometry for the realtime ETA sidecar (CP1+).
# Non-fatal: if it fails, static + routing are unaffected; only the
# position-based ETA layer degrades.
if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
     -f - < shapes_post.sql > /dev/null 2>&1; then
  log "shape_geom built"
else
  log "WARNING: shapes_post.sql failed (realtime ETA shapes unavailable)"
fi

# Additive-ETA segment definitions + the Israel day-type/bucket helpers
# (research "Stage 0"). seg_def rebuilds from the current feed each refresh;
# eta_calendar (re)creates the day_type/bucket functions + il_holidays. Both
# non-fatal: a failure only degrades the observed-time ETA layer, never static
# or routing. The persistent seg_runtime rollup keys on stable national stop
# pairs, so rebuilding seg_def here does not disturb accrued history.
if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
     -f - < eta_calendar.sql > /dev/null 2>&1; then
  log "eta_calendar helpers built"
else
  log "WARNING: eta_calendar.sql failed (day-type/bucket helpers unavailable)"
fi
if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
     -f - < seg_def.sql > /dev/null 2>&1; then
  log "seg_def built"
else
  log "WARNING: seg_def.sql failed (additive ETA segment defs unavailable)"
fi
# Observed-time tables + rollup functions. seg_obs/seg_runtime live OUTSIDE
# schema.sql (like veh_obs), so this only (re)creates them if missing and
# refreshes the functions; accrued history is preserved. The nightly
# extraction itself runs later, after veh_obs maintenance.
if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
     -f - < seg_runtime.sql > /dev/null 2>&1; then
  log "seg_runtime tables/functions ready"
else
  log "WARNING: seg_runtime.sql failed (observed-time rollup unavailable)"
fi
# Position-ETA functions (rt_position_eta + rt_board_eta): the live board's
# snap-to-shape + canonical-trip + odometer ETA. Depends on shape_geom, seg_def,
# seg_runtime, and the eta_calendar helpers above, so it must run AFTER them.
# (Previously applied only by hand — wiring it here keeps the box in sync.)
if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
     -f - < rt_eta.sql > /dev/null 2>&1; then
  log "rt_eta position-ETA functions ready"
else
  log "WARNING: rt_eta.sql failed (position-based ETA unavailable)"
fi
# ETA accuracy benchmark functions (read-only; run on demand via
# SELECT * FROM eta_benchmark(<day>)). Created here only so the box's
# functions stay in sync with the repo.
if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
     -f - < eta_benchmark.sql > /dev/null 2>&1; then
  log "eta_benchmark functions ready"
else
  log "WARNING: eta_benchmark.sql failed (accuracy benchmark unavailable)"
fi
# Real-schedule bundle trip construction (OTP path, research6 Stage 1): builds
# the actual next journey (real stops/times/headsigns/walk legs) for recovered
# bundle cards. Function only; called per-request by the API.
if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
     -f - < bundle_trip.sql > /dev/null 2>&1; then
  log "build_bundle_trip function ready"
else
  log "WARNING: bundle_trip.sql failed (bundle cards fall back to synth timing)"
fi

# Destination-leg parallel-line enrichment (OTP path): groups parallel dest lines
# (e.g. 34/39) that land near the destination even via sibling poles.
if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
     -f - < dest_lines.sql > /dev/null 2>&1; then
  log "find_dest_lines function ready"
else
  log "WARNING: dest_lines.sql failed (dest-leg line enrichment unavailable)"
fi

# Per-line reliability (headway CV) table. Schema only here; rows are populated
# by infra/reliability/stride-cv.ts (Open Bus Stride backfill) and later by our
# own veh_obs rollup. Empty table is safe — the API falls back to a constant CV.
if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
     -f - < line_reliability.sql > /dev/null 2>&1; then
  log "line_reliability table ready"
else
  log "WARNING: line_reliability.sql failed (reliability CV falls back to constant)"
fi

# Sanity check: today's date should be within the calendar window
ACTIVE=$(docker exec -i nativ-pg psql -U nativ -d nativ -tAc \
  "SELECT CURRENT_DATE BETWEEN MIN(start_date) AND MAX(end_date) FROM calendar;")
if [ "$ACTIVE" != "t" ]; then
  log "WARNING: today's date is outside the calendar window — feed may be stale"
fi

# Load + merge the TLV Busofash (weekend Shabbat-service) feed. This
# runs BEFORE the headway matview and gtfs-enrich so the merged TLV
# routes get headway stats and ride the same feed as national.
# Two phases:
#   1. tlv-refresh.sh — download + load the tlv schema (isolated).
#   2. tlv-merge.sql  — reconcile TLV stops onto national stop_ids and
#      append TLV routes/trips/stop_times into public so it routes and
#      enriches exactly like the national feed.
# NON-FATAL throughout: a TLV failure must never block the national
# feed (already imported above) or the OTP2 graph rebuild. TLV_OK gates the
# merge on a successful load.
TLV_OK=0
TLV_REFRESH="${SCRIPT_DIR}/tlv-refresh.sh"
if [ -x "$TLV_REFRESH" ]; then
  log "Loading TLV feed into tlv schema..."
  if "$TLV_REFRESH"; then
    TLV_OK=1
  else
    log "WARNING: TLV feed load failed — continuing; national feed unaffected"
  fi
else
  log "WARNING: $TLV_REFRESH not executable; skipping TLV feed"
fi

if [ "$TLV_OK" = "1" ]; then
  log "Merging TLV feed into public (stop reconciliation + append)..."
  if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
       -f - < tlv-merge.sql > /dev/null; then
    log "TLV merge into public complete"
  else
    log "WARNING: TLV merge failed — national feed unaffected, TLV absent from public this cycle"
  fi
fi

# Build the route_headway materialized view (and its dependency
# route_rep_stop). Used by the routing pipeline's risk_premium(headway)
# and missed-cycle buffer. CREATE IF NOT EXISTS handles first run;
# REFRESH CONCURRENTLY handles subsequent runs (unique indexes satisfy
# CONCURRENTLY's requirement). Refresh order: rep_stop first, headway
# second (headway selects from rep_stop).
log "Building route_headway materialized view..."
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < headway.sql > /dev/null
docker exec -i nativ-pg psql -U nativ -d nativ -q \
  -c "REFRESH MATERIALIZED VIEW CONCURRENTLY route_rep_stop;" \
  -c "REFRESH MATERIALIZED VIEW CONCURRENTLY route_headway;" > /dev/null
log "route_headway refreshed"

# Corridor-bundle recovery (OTP path): reconstructs frequent parallel-line
# bundles the router Pareto-prunes (the rider's real daily route). Function
# only; called per-request by the API.
# MUST run AFTER route_headway is built: corridor_bundles.sql's function body
# references route_headway, and with check_function_bodies=on (the default)
# CREATE FUNCTION validates that reference at creation time. schema.sql drops
# trips/stop_times CASCADE earlier in this script, which cascade-drops the
# route_headway matview, so creating the function before the matview is rebuilt
# fails and leaves recover_corridor_bundles absent (silent no-op on /plan).
if docker exec -i nativ-pg psql -U nativ -d nativ -q -v ON_ERROR_STOP=1 \
     -f - < corridor_bundles.sql > /dev/null 2>&1; then
  log "corridor_bundles function ready"
else
  log "WARNING: corridor_bundles.sql failed (OTP bundle recovery unavailable)"
fi

# Synthesize parent_station + transfers.txt so OTP2 treats clustered
# bus poles as one logical station (eliminates spurious double-transfer
# itineraries like "66 → walk → 7 → walk → 347" where 13721 and 13722
# are physically adjacent poles). The MoT feed never populates these, so the
# OTP2 graph build reads this enriched zip.
log "Enriching GTFS zip with synthetic parent_station + transfers.txt..."
"${SCRIPT_DIR}/../gtfs-enrich/run.sh" "${DATA_DIR}/israel-public-transportation.zip" \
  >> "$LOG" 2>&1

log "=== Refresh complete ==="

# Vehicle-position archive (Stage 2 congestion model). Apply veh_obs.sql idempotently FIRST so the
# table + partition/retention functions ALWAYS exist — it lives OUTSIDE schema.sql (to survive the
# nightly schema reset) and was previously only created by a manual apply, so a fresh volume had no
# archive at all (the API's every-15s insert then failed silently). Then roll partitions forward and
# drop raw older than retention so the firehose can't fill disk OR balloon pg's memory.
log "Ensuring veh_obs archive table + partitions exist..."
docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < veh_obs.sql \
  >> "$LOG" 2>&1 || log "WARNING: veh_obs.sql apply failed (non-fatal)"
if docker exec -i nativ-pg psql -U nativ -d nativ -tAc \
     "SELECT to_regclass('public.veh_obs') IS NOT NULL" 2>/dev/null | grep -q t; then
  log "Maintaining veh_obs archive (partitions + retention)..."
  docker exec -i nativ-pg psql -U nativ -d nativ -q -f - < veh_obs_maintain.sql \
    >> "$LOG" 2>&1 || log "WARNING: veh_obs maintenance failed (non-fatal)"

  # Roll yesterday's raw positions up into segment observations, then rebuild
  # the seg_runtime percentiles over the retained seg_obs window. Yesterday is
  # the most recent FULLY-complete service day (refresh runs ~23:30), so each
  # day is extracted exactly once, the night after. Both non-fatal: a failure
  # only stalls the observed-time ETA layer; static + position ETA are intact.
  if docker exec -i nativ-pg psql -U nativ -d nativ -tAc \
       "SELECT to_regclass('public.seg_runtime') IS NOT NULL" 2>/dev/null | grep -q t; then
    log "Rolling up segment travel times (extract yesterday + rebuild)..."
    docker exec -i nativ-pg psql -U nativ -d nativ -q \
      -c "SELECT eta_extract_seg_obs((now() AT TIME ZONE 'Asia/Jerusalem')::date - 1);" \
      -c "SELECT eta_rebuild_seg_runtime(30);" >> "$LOG" 2>&1 \
      || log "WARNING: seg_runtime rollup failed (non-fatal)"
  fi
fi

# Chain the OTP2 graph rebuild. OTP2 is THE router (POST /plan), so its graph
# must be rebuilt from the same GTFS feed we just imported — otherwise it keeps
# serving the previous feed and, once that feed's ~10-day validity expires,
# returns empty itineraries. Gated on a built graph existing, so hosts without
# OTP2 are unaffected and the Postgres refresh itself is never failed by OTP2.
#
# SKIP_OTP_REBUILD=1 stops here after the DB + sidecars. Kestra's nightly flow
# sets this so it can VALIDATE the freshly-imported feed (the 12M->2M stop_times
# guard) BEFORE rebuilding OTP, then runs infra/otp2/refresh.sh as its own step.
# The OS cron leaves it unset, so the chained behaviour is unchanged there.
if [ "${SKIP_OTP_REBUILD:-0}" = "1" ]; then
  log "SKIP_OTP_REBUILD=1 — DB refresh done; OTP rebuild deferred to the orchestrator"
  exit 0
fi
OTP2_REFRESH="${SCRIPT_DIR}/../otp2/refresh.sh"
if [ -x "$OTP2_REFRESH" ] && [ -f "${SCRIPT_DIR}/../otp2/data/graph.obj" ]; then
  log "Chaining OTP2 graph rebuild..."
  if "$OTP2_REFRESH" >> "$LOG" 2>&1; then
    log "OTP2 rebuild complete"
    # Warm the freshly-rebuilt OTP graph + PG buffers so the FIRST real query of the
    # morning on any corridor isn't a 10-25s cold-start (graph load + cold stop_times
    # pages) that trips the app timeout. Fires a country-wide spread of ODs.
    if [ -x "${SCRIPT_DIR}/../api/warmup.sh" ]; then
      log "Warming API/OTP/PG cache post-rebuild..."
      "${SCRIPT_DIR}/../api/warmup.sh" >> "$LOG" 2>&1 || log "WARNING: warmup failed (non-fatal)"
      log "Cache warm"
    fi
  else
    log "ERROR: OTP2 rebuild failed — routing serves the previous graph until the next successful refresh"
  fi
else
  log "WARNING: OTP2 not deployed here (no graph.obj); skipping engine rebuild"
fi
