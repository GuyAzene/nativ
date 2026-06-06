#!/usr/bin/env bash
# Warm the API → OTP graph → Postgres buffer cache after a deploy or a nightly
# graph/feed rebuild. The FIRST query on a cold corridor pays the OTP graph load
# AND cold PG pages (the enrichment + recovery queries scan stop_times) — that can
# be 10-25s, which trips the app's request timeout. Firing a spread of real ODs
# (intercity in every direction + a couple urban) pulls the hot pages into cache so
# the rider's first real query is warm (~1-3s). Best-effort, never fails a deploy.
#
# Usage: warmup.sh [BASE_URL]   (default http://127.0.0.1:3000)
set -uo pipefail
BASE="${1:-http://127.0.0.1:3000}"

# Wait for the API to answer health before warming.
for _ in $(seq 1 40); do
  curl -fsS -m 3 "${BASE}/health" >/dev/null 2>&1 && break
  sleep 1
done

# from_lat,from_lon,to_lat,to_lon — heavy corridors first (they touch the most pages).
ODS=(
  "32.0853,34.7818,31.788,35.202"          # TLV -> Jerusalem (Navon)
  "32.088813,34.779313,31.788187,35.202562" # Jabotinsky -> Jerusalem
  "32.0853,34.7818,32.819,35.000"          # TLV -> Haifa
  "32.088813,34.779313,32.819187,35.000312" # Jabotinsky -> Haifa
  "32.0853,34.7818,31.243,34.791"          # TLV -> Beer Sheva
  "32.3215,34.8532,32.0853,34.7818"        # Netanya -> TLV
  "32.142688,34.836188,32.014688,34.774563" # Ramat Gan -> south TLV (urban)
  "32.0853,34.7818,32.1133,34.8044"        # TLV center -> north (urban)
)
for od in "${ODS[@]}"; do
  IFS=',' read -r fl fo tl to <<< "$od"
  curl -fsS -m 90 -X POST "${BASE}/plan" -H 'Content-Type: application/json' \
    -d "{\"from\":{\"lat\":${fl},\"lon\":${fo}},\"to\":{\"lat\":${tl},\"lon\":${to}}}" \
    >/dev/null 2>&1 || true
done
echo "warmup: fired ${#ODS[@]} ODs against ${BASE}"
