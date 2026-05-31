#!/usr/bin/env bash
# Live SIRI-SM StopMonitoring smoke test.
#
# MUST run under infisical-run.sh, ON guy-cloud (its static IP is the
# only address authorized by MoT). Prints the HTTP status and a snippet
# of the response with the base URL and Key SCRUBBED. curl stderr is
# suppressed so a DNS/TLS error can't leak the host either.
#
#   ./infra/siri/infisical-run.sh ./infra/siri/smoketest.sh [MonitoringRef] [xml|json]
#
# MonitoringRef is a GTFS stop_code (default below is a Tel Aviv hub).
set -uo pipefail

REF="${1:-32902}"
FMT="${2:-xml}"
: "${MOT_SIRI_BASE_URL:?missing MOT_SIRI_BASE_URL}"
: "${MOT_SIRI_KEY:?missing MOT_SIRI_KEY}"

base="${MOT_SIRI_BASE_URL%/}"
url="${base}/2.8/${FMT}?Key=${MOT_SIRI_KEY}&MonitoringRef=${REF}"

resp="$(curl -s --max-time 25 -w $'\n__HTTP__%{http_code}' "$url" 2>/dev/null)"
rc=$?
if [ "$rc" -ne 0 ]; then
  echo "curl failed (exit $rc) — network/TLS error (URL withheld)"
  exit 1
fi

code="${resp##*__HTTP__}"
body="${resp%__HTTP__*}"
# Scrub secrets in case the response echoes them back.
body="$(printf '%s' "$body" | sed -e "s#${base}#<BASE>#g" -e "s#${MOT_SIRI_KEY}#<KEY>#g")"

echo "HTTP ${code}  (MonitoringRef=${REF}, fmt=${FMT})"
echo "----- response (first 2000 chars, secrets redacted) -----"
printf '%s' "$body" | head -c 2000
echo
