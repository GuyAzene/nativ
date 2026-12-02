#!/usr/bin/env bash
# The allowed operations on the production host, in one place:
#
#   infra/dokploy/nativ-ops.sh <op>
#
# Run by the nightly (nightly.sh) and by hand. Also usable as the forced
# command of a restricted SSH key (the op is then read from
# $SSH_ORIGINAL_COMMAND), which is why anything not listed is refused.
#
#   backup       pg_dump to $BACKUP_DIR (default ~/nativ-backups), keep 14 days
#   load-feed    download + load the transit feeds (infra/postgres/load-feed.sh)
#   build-graph  rebuild the OTP graph from that feed (infra/otp2/build-graph.sh)
#   warmup       fire a few real trips so the first rider query is fast
#   health       /health and one real /plan through the API
#   memory       print each container's memory use (to spot slow growth)
#   api-deploy   rebuild and restart the API container (local stack)
set -Eeuo pipefail
REPO="${NATIV_REPO_PATH:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
cd "$REPO"
. infra/lib.sh

op="${SSH_ORIGINAL_COMMAND:-${1:-}}"
API="${API_URL:-http://nativ-api:3000}"

backup() {
  local dir="${BACKUP_DIR:-$HOME/nativ-backups}" out size
  mkdir -p "$dir"
  out="$dir/nativ_$(date +%Y%m%d_%H%M%S).sql.gz"
  docker exec "$PG_CONTAINER" pg_dump -U "$PG_USER" "$PG_DB" | gzip >"$out"
  size=$(file_size "$out")
  echo "wrote $out ($size bytes)"
  [ "$size" -gt 1000000 ] || { echo "backup is under 1 MB, the dump failed"; return 1; }
  find "$dir" -name 'nativ_*.sql.gz' -mtime +14 -delete
}

health() {
  curl -fsS --max-time 10 "$API/health" >/dev/null
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 -X POST "$API/plan" \
    -H 'content-type: application/json' \
    -d '{"from":{"lat":32.0853,"lon":34.7818},"to":{"lat":31.78,"lon":35.21}}')
  echo "POST /plan answered HTTP $code"
  [ "$code" = 200 ]
}

case "$op" in
  load-feed) exec infra/postgres/load-feed.sh ;;
  build-graph) exec infra/otp2/build-graph.sh ;;
  backup | health | warmup | memory) ;;
  api-deploy)
    ./infra/secrets-run.sh docker compose up -d --build api
    exec bash infra/api/warmup.sh
    ;;
  *)
    echo "nativ-ops: refused '$op' (allowed: backup load-feed build-graph warmup health memory api-deploy)" >&2
    exit 2
    ;;
esac

log_init "ops:$op"
case "$op" in
  backup) step "pg_dump backup" backup ;;
  warmup) step "warm API, OTP and Postgres caches" bash infra/api/warmup.sh "$API" ;;
  health) step "API health and a real /plan" health ;;
  memory) docker stats --no-stream --format '{{.Name}}: {{.MemUsage}}' | { grep -E 'nativ-|dokploy' || true; } | while read -r l; do log "$l"; done ;;
esac
finish
