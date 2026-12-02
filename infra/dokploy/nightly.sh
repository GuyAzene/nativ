#!/usr/bin/env bash
# The nightly refresh (Dokploy Scheduled Task, 23:30 Asia/Jerusalem).
# Also runnable by hand: infra/dokploy/nightly.sh
#
#   backup -> load the new feed (stops here if the feed fails validation)
#   -> build the routing graph from the same feed -> warm caches -> health check
#
# Any failed step stops the run with a non-zero exit, so the task shows red,
# and the previous routing graph keeps serving.
set -Eeuo pipefail
OPS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/nativ-ops.sh"

"$OPS" backup
"$OPS" load-feed
"$OPS" build-graph
"$OPS" warmup
"$OPS" health
"$OPS" memory
