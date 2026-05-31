#!/usr/bin/env bash
# Redacted validation that the SIRI secrets resolved into the
# environment. Prints presence + length ONLY — never the value. Meant
# to be run under infisical-run.sh:
#
#   ./infra/siri/infisical-run.sh ./infra/siri/check-secrets.sh
set -euo pipefail
ok=1
for v in MOT_SIRI_BASE_URL MOT_SIRI_KEY; do
  val="${!v:-}"
  if [ -n "$val" ]; then
    echo "$v: present (len ${#val})"
  else
    echo "$v: MISSING"
    ok=0
  fi
done
[ "$ok" = "1" ] && echo "OK: all SIRI secrets resolved" || { echo "FAIL: secret(s) missing"; exit 1; }
