#!/usr/bin/env bash
# The nightly refresh: a Dokploy Scheduled Task at 23:30 Asia/Jerusalem, or
# by hand through the ops container launcher (docs/OPERATIONS.md).
#
#   backup -> load the new feed (stops here if the feed fails validation)
#   -> build the routing graph from the same feed -> warm caches -> health check
#
# Any failed step stops the run with a non-zero exit, so the task shows red,
# and the previous routing graph keeps serving. The last lines list every
# warning of the night, from every step, so a degraded run never looks clean.
set -Eeuo pipefail
OPS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/nativ-ops.sh"

export NATIV_RUN_WARNINGS
NATIV_RUN_WARNINGS=$(mktemp)
summary() {
  local code=$?
  if [ -s "$NATIV_RUN_WARNINGS" ]; then
    echo "nightly: $(wc -l <"$NATIV_RUN_WARNINGS" | tr -d ' ') warning(s):"
    sed 's/^/  - /' "$NATIV_RUN_WARNINGS"
  fi
  if [ "$code" = 0 ]; then echo "nightly: done"; else echo "nightly: FAILED (exit $code)"; fi
  rm -f "$NATIV_RUN_WARNINGS"
}
trap summary EXIT

"$OPS" backup
"$OPS" load-feed
"$OPS" build-graph
"$OPS" warmup
"$OPS" health
"$OPS" memory
