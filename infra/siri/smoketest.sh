#!/usr/bin/env bash
# Live SIRI-SM StopMonitoring smoke test.
#
# MUST run from the host whose static IP MoT has allowlisted (the SIRI
# endpoint is IP-locked). Reads MOT_SIRI_BASE_URL / MOT_SIRI_KEY from the
# environment, so run it under a secret injector if you keep those in a
# secret manager:  ./infra/secrets-run.sh ./infra/siri/smoketest.sh ...
# Prints the HTTP status and a snippet of the response with the base URL
# and Key SCRUBBED; curl stderr is suppressed so a DNS/TLS error can't
# leak the host either.
#
# MonitoringRef is a GTFS stop_code (default below is a Tel Aviv hub).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REF="${1:-32902}"
FMT="${2:-xml}"
: "${MOT_SIRI_BASE_URL:?missing MOT_SIRI_BASE_URL}"
: "${MOT_SIRI_KEY:?missing MOT_SIRI_KEY}"

base="${MOT_SIRI_BASE_URL%/}"
url="${base}/2.8/${FMT}?Key=${MOT_SIRI_KEY}&MonitoringRef=${REF}"

# The MoT endpoint omits its intermediate cert (GeoTrust TLS RSA CA G1),
# so curl can't build the chain to the DigiCert root. Supply the
# vendored intermediate by appending it to the system CA bundle. (For
# the Bun client we'll set NODE_EXTRA_CA_CERTS to the same file.)
CA_ARGS=()
CA_EXTRA="${SCRIPT_DIR}/certs/GeoTrustTLSRSACAG1.pem"
if [ -f "$CA_EXTRA" ]; then
  sysca="/etc/ssl/certs/ca-certificates.crt"
  bundle="$(mktemp)"; trap 'rm -f "$bundle"' EXIT
  { [ -f "$sysca" ] && cat "$sysca"; cat "$CA_EXTRA"; } > "$bundle"
  CA_ARGS=(--cacert "$bundle")
fi

resp="$(curl -s "${CA_ARGS[@]}" --max-time 25 -w $'\n__HTTP__%{http_code}' "$url" 2>/dev/null)"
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
